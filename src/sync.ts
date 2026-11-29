import type {
  Env,
  ModelItem,
  SyncResult
} from "./types";

import {
  searchPublicModels,
  getPublicModelFiles
} from "./modelscope";

const PAGE_SIZE = 50;
const MAX_MODELS_PER_RUN = 5;
const MAX_API_RESULTS = 3000;
const MAX_API_PAGES = MAX_API_RESULTS / PAGE_SIZE;
const RETRY_DELAY = 5 * 60 * 1000;

interface SyncProgress {
  page_number: number;
  model_offset: number;
  completed: number;
  cycle_started_at: string | null;
}

interface PageAdvance {
  page: number;
  offset: number;
  completed: boolean;
  limitReached: boolean;
}

interface VerifiedProgress {
  page_number: number;
  model_offset: number;
  completed: number;
  updated_at: string;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function getProgress(env: Env): Promise<SyncProgress> {
  await env.DB.prepare(`
    INSERT OR IGNORE INTO sync_progress (
      id,
      page_number,
      model_offset,
      completed
    ) VALUES (1, 1, 0, 0)
  `).run();

  const result = await env.DB.prepare(`
    SELECT
      page_number,
      model_offset,
      completed,
      cycle_started_at
    FROM sync_progress
    WHERE id = 1
  `).first<SyncProgress>();

  if (!result) {
    throw new Error("无法读取模型同步进度");
  }

  return result;
}

/**
 * 更新同步进度，并立即从 D1 重新读取验证。
 */
async function updateProgress(
  env: Env,
  page: number,
  offset: number,
  completed: boolean,
  cycleStartedAt: string
): Promise<void> {
  const expectedCompleted = completed ? 1 : 0;

  const result = await env.DB.prepare(`
    UPDATE sync_progress
    SET
      page_number = ?,
      model_offset = ?,
      completed = ?,
      cycle_started_at = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = 1
  `).bind(
    page,
    offset,
    expectedCompleted,
    cycleStartedAt
  ).run();

  const progress = await env.DB.prepare(`
    SELECT
      page_number,
      model_offset,
      completed,
      updated_at
    FROM sync_progress
    WHERE id = 1
  `).first<VerifiedProgress>();

  if (!progress) {
    throw new Error(
      "同步进度更新失败：无法读取更新后的记录"
    );
  }

  const actualPage = Number(progress.page_number);
  const actualOffset = Number(progress.model_offset);
  const actualCompleted = Number(progress.completed);

  if (
    actualPage !== page ||
    actualOffset !== offset ||
    actualCompleted !== expectedCompleted
  ) {
    throw new Error(
      `同步进度校验失败：` +
      `期望 page=${page}, offset=${offset}, completed=${expectedCompleted}；` +
      `实际 page=${actualPage}, offset=${actualOffset}, completed=${actualCompleted}`
    );
  }

  console.log("同步进度已验证:", {
    page: actualPage,
    offset: actualOffset,
    completed: actualCompleted,
    updatedAt: progress.updated_at,
    changes: result.meta?.changes
  });
}

function advancePage(
  page: number,
  totalCount: number | null,
  returnedCount: number
): PageAdvance {
  if (totalCount !== null) {
    const totalPages = Math.ceil(totalCount / PAGE_SIZE);
    const reachablePages = Math.min(
      totalPages,
      MAX_API_PAGES
    );

    if (totalPages === 0 || page >= reachablePages) {
      return {
        page,
        offset: 0,
        completed: true,
        limitReached: totalPages > MAX_API_PAGES
      };
    }

    return {
      page: page + 1,
      offset: 0,
      completed: false,
      limitReached: false
    };
  }

  if (returnedCount < PAGE_SIZE) {
    return {
      page,
      offset: 0,
      completed: true,
      limitReached: false
    };
  }

  if (page >= MAX_API_PAGES) {
    return {
      page,
      offset: 0,
      completed: true,
      limitReached: true
    };
  }

  return {
    page: page + 1,
    offset: 0,
    completed: false,
    limitReached: false
  };
}

/**
 * 兼容线上实际 D1 表结构：
 *
 * models:
 * last_seen_at 为必填字段
 *
 * model_files:
 * id TEXT PRIMARY KEY
 * file_name
 * file_path
 * size_bytes
 * download_url
 */
async function saveModel(
  env: Env,
  model: ModelItem
): Promise<void> {
  const now = new Date().toISOString();

  const statements = [
    env.DB.prepare(`
      INSERT INTO models (
        id,
        name,
        owner,
        repo,
        description,
        downloads,
        likes,
        license,
        tags,
        model_url,
        has_gguf,
        updated_at,
        synced_at,
        last_seen_at,
        is_active
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 1)

      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        owner = excluded.owner,
        repo = excluded.repo,
        description = excluded.description,
        downloads = excluded.downloads,
        likes = excluded.likes,
        license = excluded.license,
        tags = excluded.tags,
        model_url = excluded.model_url,
        has_gguf = 1,
        updated_at = excluded.updated_at,
        synced_at = excluded.synced_at,
        last_seen_at = excluded.last_seen_at,
        is_active = 1
    `).bind(
      model.id,
      model.name,
      model.owner,
      model.repo,
      model.description || "",
      model.downloads || 0,
      model.likes || 0,
      model.license || "",
      JSON.stringify(model.tags || []),
      model.model_url,
      model.updated_at || null,
      now,
      now
    ),

    env.DB.prepare(`
      DELETE FROM model_files
      WHERE model_id = ?
    `).bind(model.id),

    env.DB.prepare(`
      INSERT INTO model_stats_daily (
        model_id,
        downloads,
        likes,
        stat_date
      )
      VALUES (?, ?, ?, ?)

      ON CONFLICT(model_id, stat_date) DO UPDATE SET
        downloads = excluded.downloads,
        likes = excluded.likes
    `).bind(
      model.id,
      model.downloads || 0,
      model.likes || 0,
      today()
    )
  ];

  for (const file of model.files || []) {
    const filePath = file.filename;
    const fileName = filePath.split("/").pop() || filePath;

    const fileId = `${model.id}:${filePath}`;

    statements.push(
      env.DB.prepare(`
        INSERT INTO model_files (
          id,
          model_id,
          file_name,
          file_path,
          size_bytes,
          download_url
        )
        VALUES (?, ?, ?, ?, ?, ?)
      `).bind(
        fileId,
        model.id,
        fileName,
        filePath,
        file.size || 0,
        file.download_url
      )
    );
  }

  await env.DB.batch(statements);
}

async function removeModel(
  env: Env,
  modelId: string
): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`
      DELETE FROM model_files
      WHERE model_id = ?
    `).bind(modelId),

    env.DB.prepare(`
      DELETE FROM weekly_hot
      WHERE model_id = ?
    `).bind(modelId),

    env.DB.prepare(`
      DELETE FROM models
      WHERE id = ?
    `).bind(modelId)
  ]);
}

async function processModel(
  env: Env,
  model: ModelItem
): Promise<boolean> {
  const files = await getPublicModelFiles(
    env.MODELSCOPE_BASE_URL || "https://modelscope.cn",
    model
  );

  if (files.length === 0) {
    await removeModel(env, model.id);
    return false;
  }

  model.files = files;
  model.has_gguf = true;

  await saveModel(env, model);

  return true;
}

async function recordFailure(
  env: Env,
  model: ModelItem,
  error: string
): Promise<void> {
  const now = Date.now();

  await env.DB.prepare(`
    INSERT INTO sync_failures (
      model_id,
      model_json,
      attempts,
      last_error,
      next_retry_at,
      created_at,
      updated_at
    )
    VALUES (?, ?, 1, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)

    ON CONFLICT(model_id) DO UPDATE SET
      model_json = excluded.model_json,
      attempts = sync_failures.attempts + 1,
      last_error = excluded.last_error,
      next_retry_at = excluded.next_retry_at,
      updated_at = CURRENT_TIMESTAMP
  `).bind(
    model.id,
    JSON.stringify(model),
    error,
    now + RETRY_DELAY
  ).run();
}

async function clearFailure(
  env: Env,
  modelId: string
): Promise<void> {
  await env.DB.prepare(`
    DELETE FROM sync_failures
    WHERE model_id = ?
  `).bind(modelId).run();
}

async function saveSyncLog(
  env: Env,
  startedAt: string,
  status: string,
  scanned: number,
  saved: number,
  failed: number,
  message: string
): Promise<void> {
  await env.DB.prepare(`
    INSERT INTO sync_logs_v2 (
      started_at,
      finished_at,
      status,
      scanned,
      imported,
      failed,
      message
    )
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).bind(
    startedAt,
    new Date().toISOString(),
    status,
    scanned,
    saved,
    failed,
    message
  ).run();
}

async function getDueFailures(
  env: Env,
  limit: number
): Promise<any[]> {
  const result = await env.DB.prepare(`
    SELECT
      model_id,
      model_json,
      attempts,
      last_error
    FROM sync_failures
    WHERE next_retry_at <= ?
    ORDER BY next_retry_at ASC
    LIMIT ?
  `).bind(
    Date.now(),
    limit
  ).all<any>();

  return result.results || [];
}

async function retryFailures(
  env: Env,
  limit: number
): Promise<{
  scanned: number;
  saved: number;
  failed: number;
}> {
  const failures = await getDueFailures(env, limit);

  let scanned = 0;
  let saved = 0;
  let failed = 0;

  for (const item of failures) {
    let model: ModelItem;

    try {
      model = JSON.parse(item.model_json);
    } catch {
      await clearFailure(env, item.model_id);
      continue;
    }

    try {
      const result = await processModel(env, model);

      if (result) {
        saved++;
      }

      await clearFailure(env, model.id);

    } catch (error) {
      failed++;

      await recordFailure(
        env,
        model,
        errorMessage(error)
      );

      console.error(
        "失败模型重试仍然失败:",
        model.id,
        errorMessage(error)
      );
    }

    scanned++;
  }

  return {
    scanned,
    saved,
    failed
  };
}

export async function syncCatalog(
  env: Env
): Promise<SyncResult> {
  let scanned = 0;
  let saved = 0;
  let failed = 0;
  let limitReached = false;

  const startedAt = new Date().toISOString();

  const baseUrl =
    env.MODELSCOPE_BASE_URL || "https://modelscope.cn";

  try {
    const retryResult = await retryFailures(
      env,
      MAX_MODELS_PER_RUN
    );

    scanned += retryResult.scanned;
    saved += retryResult.saved;
    failed += retryResult.failed;

    let processed = retryResult.scanned;

    const progress = await getProgress(env);

    let page = Number(progress.page_number) || 1;
    let offset = Number(progress.model_offset) || 0;
    let completed = Number(progress.completed) === 1;

    let cycleStartedAt =
      progress.cycle_started_at || startedAt;

    console.log("读取同步进度:", {
      page,
      offset,
      completed,
      cycleStartedAt
    });

    if (completed) {
      page = 1;
      offset = 0;
      completed = false;
      cycleStartedAt = startedAt;

      await updateProgress(
        env,
        page,
        offset,
        false,
        cycleStartedAt
      );
    }

    let cachedPage = 0;
    let cachedModels: ModelItem[] = [];
    let cachedTotalCount: number | null = null;
    let cachedReturnedCount = 0;

    while (
      processed < MAX_MODELS_PER_RUN &&
      !completed
    ) {
      if (page > MAX_API_PAGES) {
        completed = true;
        limitReached = true;

        await updateProgress(
          env,
          page,
          offset,
          true,
          cycleStartedAt
        );

        break;
      }

      if (cachedPage !== page) {
        console.log(`获取 ModelScope 第 ${page} 页`);

        const result = await searchPublicModels(
          baseUrl,
          page
        );

        cachedPage = page;
        cachedModels = result.models;
        cachedTotalCount = result.totalCount;
        cachedReturnedCount = result.returnedCount;

        console.log(
          `第 ${page} 页：原始 ${cachedReturnedCount}，有效 ${cachedModels.length}`
        );
      }

      if (cachedReturnedCount === 0) {
        completed = true;

        await updateProgress(
          env,
          page,
          offset,
          true,
          cycleStartedAt
        );

        break;
      }

      if (offset >= cachedModels.length) {
        const next = advancePage(
          page,
          cachedTotalCount,
          cachedReturnedCount
        );

        page = next.page;
        offset = next.offset;
        completed = next.completed;

        limitReached =
          limitReached || next.limitReached;

        await updateProgress(
          env,
          page,
          offset,
          completed,
          cycleStartedAt
        );

        continue;
      }

      const model = cachedModels[offset];

      try {
        const result = await processModel(
          env,
          model
        );

        await clearFailure(
          env,
          model.id
        );

        if (result) {
          saved++;
        }

      } catch (error) {
        failed++;

        const message = errorMessage(error);

        console.error(
          "模型检查失败:",
          model.id,
          message
        );

        try {
          await recordFailure(
            env,
            model,
            message
          );

        } catch (queueError) {
          console.error(
            "失败模型加入重试队列失败:",
            model.id,
            errorMessage(queueError)
          );

          // 失败队列写入失败时，不推进进度。
          break;
        }
      }

      scanned++;
      processed++;
      offset++;

      if (offset >= cachedModels.length) {
        const next = advancePage(
          page,
          cachedTotalCount,
          cachedReturnedCount
        );

        page = next.page;
        offset = next.offset;
        completed = next.completed;

        limitReached =
          limitReached || next.limitReached;
      }

      await updateProgress(
        env,
        page,
        offset,
        completed,
        cycleStartedAt
      );
    }

    const status = failed === 0
      ? "success"
      : saved > 0
        ? "partial"
        : "failed";

    let endingMessage: string;

    if (limitReached) {
      endingMessage =
        `已达到分页边界，本轮最多扫描 ${MAX_API_RESULTS} 条模型记录。`;

    } else if (completed) {
      endingMessage =
        "本轮公开模型目录已遍历完成。";

    } else {
      endingMessage =
        `下次将从第 ${page} 页继续扫描。`;
    }

    const message =
      `本次检查 ${scanned} 个模型，收录 ${saved} 个，失败 ${failed} 个。` +
      endingMessage;

    await saveSyncLog(
      env,
      startedAt,
      status,
      scanned,
      saved,
      failed,
      message
    );

    console.log(message);

    return {
      scanned,
      saved,
      failed,
      message
    };

  } catch (error) {
    const message = errorMessage(error);

    console.error(
      "同步任务失败:",
      message
    );

    try {
      await saveSyncLog(
        env,
        startedAt,
        "failed",
        scanned,
        saved,
        failed + 1,
        message
      );

    } catch (logError) {
      console.error(
        "写入同步日志失败:",
        logError
      );
    }

    return {
      scanned,
      saved,
      failed: failed + 1,
      message
    };
  }
}