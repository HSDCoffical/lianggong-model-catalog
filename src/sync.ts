import type { Env, ModelItem, SyncResult } from "./types";

import {
  searchPublicModels,
  getPublicModelFiles
} from "./modelscope";

// 魔搭每页获取 50 个模型
const PAGE_SIZE = 50;

// 每次 Worker 最多检查 15 个模型。
// 给重定向和其他外部请求留出余量。
const MAX_MODELS_PER_RUN = 15;

interface SyncProgress {
  page_number: number;
  model_offset: number;
  completed: number;
  cycle_started_at: string | null;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

// 初始化并读取扫描进度
async function getProgress(env: Env): Promise<SyncProgress> {
  await env.DB.prepare(`
    INSERT OR IGNORE INTO sync_progress (
      id,
      page_number,
      model_offset,
      completed
    )
    VALUES (1, 1, 0, 0)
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

// 保存扫描进度
async function updateProgress(
  env: Env,
  page: number,
  offset: number,
  completed: boolean,
  cycleStartedAt: string
): Promise<void> {
  await env.DB.prepare(`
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
    completed ? 1 : 0,
    cycleStartedAt
  ).run();
}

// 保存模型信息
async function saveModel(
  env: Env,
  model: ModelItem
): Promise<void> {
  const now = new Date().toISOString();

  const modelStatement = env.DB.prepare(`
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
      synced_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)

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
      has_gguf = excluded.has_gguf,
      updated_at = excluded.updated_at,
      synced_at = excluded.synced_at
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
    1,
    model.updated_at || null,
    now
  );

  const statsStatement = env.DB.prepare(`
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
  );

  await env.DB.batch([
    modelStatement,
    statsStatement
  ]);
}

// 保存 GGUF 文件
async function saveFiles(
  env: Env,
  modelId: string,
  files: ModelItem["files"]
): Promise<void> {
  const statements = [
    env.DB.prepare(`
      DELETE FROM model_files
      WHERE model_id = ?
    `).bind(modelId)
  ];

  for (const file of files) {
    statements.push(
      env.DB.prepare(`
        INSERT OR REPLACE INTO model_files (
          model_id,
          filename,
          size,
          download_url
        )
        VALUES (?, ?, ?, ?)
      `).bind(
        modelId,
        file.filename,
        file.size,
        file.download_url
      )
    );
  }

  await env.DB.batch(statements);
}

// 写入同步日志
async function saveSyncLog(
  env: Env,
  startedAt: string,
  status: string,
  scanned: number,
  saved: number,
  message: string
): Promise<void> {
  await env.DB.prepare(`
    INSERT INTO sync_logs (
      started_at,
      finished_at,
      status,
      scanned,
      imported,
      message
    )
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(
    startedAt,
    new Date().toISOString(),
    status,
    scanned,
    saved,
    message
  ).run();
}

// 检查单个模型
async function processModel(
  env: Env,
  model: ModelItem
): Promise<boolean> {
  const files = await getPublicModelFiles(
    env.MODELSCOPE_BASE_URL || "https://modelscope.cn",
    model
  );

  // 只收录真正包含 GGUF 文件的模型
  if (files.length === 0) {
    return false;
  }

  model.files = files;
  model.has_gguf = true;

  await saveModel(env, model);
  await saveFiles(env, model.id, files);

  return true;
}

// 分批、可续扫的同步入口
export async function syncCatalog(
  env: Env
): Promise<SyncResult> {
  let scanned = 0;
  let saved = 0;
  let failed = 0;

  const startedAt = new Date().toISOString();
  const baseUrl =
    env.MODELSCOPE_BASE_URL || "https://modelscope.cn";

  try {
    const progress = await getProgress(env);

    let page = Number(progress.page_number) || 1;
    let offset = Number(progress.model_offset) || 0;
    let completed = Number(progress.completed) === 1;

    // 上一轮已经结束，本次开启新一轮
    let cycleStartedAt =
      progress.cycle_started_at || startedAt;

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

    let processed = 0;

    while (
      processed < MAX_MODELS_PER_RUN &&
      !completed
    ) {
      console.log(
        `获取魔搭目录：第 ${page} 页，位置 ${offset}`
      );

      const models = await searchPublicModels(
        baseUrl,
        page
      );

      console.log(
        `第 ${page} 页获取到 ${models.length} 个模型`
      );

      // 当前页没有模型，说明目录已经遍历结束
      if (models.length === 0) {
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

      // 当前页已经检查完毕
      if (offset >= models.length) {
        if (models.length < PAGE_SIZE) {
          completed = true;
        } else {
          page++;
          offset = 0;
        }

        await updateProgress(
          env,
          page,
          offset,
          completed,
          cycleStartedAt
        );

        continue;
      }

      const model = models[offset];

      try {
        const result = await processModel(env, model);

        if (result) {
          saved++;
        }
      } catch (error) {
        failed++;

        console.error(
          "模型检查失败:",
          model.id,
          error instanceof Error
            ? error.message
            : String(error)
        );
      }

      scanned++;
      processed++;

      // 当前模型处理完毕，推进游标
      offset++;

      if (offset >= models.length) {
        if (models.length < PAGE_SIZE) {
          completed = true;
        } else {
          page++;
          offset = 0;
        }
      }

      // 每处理完一个模型就保存一次进度
      await updateProgress(
        env,
        page,
        offset,
        completed,
        cycleStartedAt
      );
    }

    const status =
      failed === 0
        ? "success"
        : saved > 0
          ? "partial"
          : "failed";

    const message =
      `本次扫描 ${scanned} 个模型，` +
      `收录 ${saved} 个，失败 ${failed} 个。` +
      (
        completed
          ? "本轮公开模型目录已遍历完成。"
          : `下次将从第 ${page} 页继续扫描。`
      );

    await saveSyncLog(
      env,
      startedAt,
      status,
      scanned,
      saved,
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
    const message =
      error instanceof Error
        ? error.message
        : String(error);

    console.error("同步任务失败:", message);

    try {
      await saveSyncLog(
        env,
        startedAt,
        "failed",
        scanned,
        saved,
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