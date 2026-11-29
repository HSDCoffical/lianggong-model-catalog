import type { Env, ModelItem, SyncResult } from "./types";

import {
  searchPublicModels,
  getPublicModelFiles
} from "./modelscope";

const PAGE_SIZE = 50;

// 初次测试先扫描 3 页。
// 确认接口正常后，可以改成更大的值。
const MAX_PAGES = 3;

// 同时检查几个仓库，避免请求过于密集。
const CONCURRENCY = 4;

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

async function saveModel(
  env: Env,
  model: ModelItem
): Promise<void> {
  const now = new Date().toISOString();

  await env.DB.prepare(`
    INSERT INTO models (
      id, name, owner, repo, description,
      downloads, likes, license, tags,
      model_url, has_gguf, updated_at, synced_at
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
  ).run();

  await env.DB.prepare(`
    INSERT INTO model_stats_daily (
      model_id, downloads, likes, stat_date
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
  ).run();
}

async function saveFiles(
  env: Env,
  modelId: string,
  files: ModelItem["files"]
): Promise<void> {
  await env.DB.prepare(`
    DELETE FROM model_files WHERE model_id = ?
  `).bind(modelId).run();

  for (const file of files) {
    await env.DB.prepare(`
      INSERT OR REPLACE INTO model_files (
        model_id, filename, size, download_url
      )
      VALUES (?, ?, ?, ?)
    `).bind(
      modelId,
      file.filename,
      file.size,
      file.download_url
    ).run();
  }
}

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

async function processModel(
  env: Env,
  model: ModelItem
): Promise<boolean> {
  const files = await getPublicModelFiles(
    env.MODELSCOPE_BASE_URL || "https://modelscope.cn",
    model
  );

  // 没有 GGUF 文件的模型不收录。
  if (files.length === 0) {
    return false;
  }

  model.files = files;
  model.has_gguf = true;

  await saveModel(env, model);
  await saveFiles(env, model.id, files);

  return true;
}

async function processBatch(
  env: Env,
  models: ModelItem[]
): Promise<{
  saved: number;
  failed: number;
}> {
  let saved = 0;
  let failed = 0;
  let index = 0;

  async function worker(): Promise<void> {
    while (true) {
      const current = index++;

      if (current >= models.length) return;

      const model = models[current];

      try {
        const result = await processModel(env, model);
        if (result) saved++;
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
    }
  }

  const workers = Array.from(
    { length: Math.min(CONCURRENCY, models.length) },
    () => worker()
  );

  await Promise.all(workers);

  return { saved, failed };
}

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
    for (let page = 1; page <= MAX_PAGES; page++) {
      console.log(`开始获取魔搭模型目录，第 ${page} 页`);

      const models = await searchPublicModels(
        baseUrl,
        page
      );

      console.log(
        `第 ${page} 页获取到 ${models.length} 个模型`
      );

      if (models.length === 0) {
        break;
      }

      scanned += models.length;

      const result = await processBatch(env, models);

      saved += result.saved;
      failed += result.failed;

      if (models.length < PAGE_SIZE) {
        break;
      }
    }

    const status =
      failed === 0
        ? "success"
        : saved > 0
          ? "partial"
          : "failed";

    const message =
      `魔搭 GGUF 同步结束：扫描 ${scanned} 个，` +
      `收录 ${saved} 个，失败 ${failed} 个。`;

    await saveSyncLog(
      env,
      startedAt,
      status,
      scanned,
      saved,
      message
    );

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
      console.error("写入同步日志失败:", logError);
    }

    return {
      scanned,
      saved,
      failed: failed + 1,
      message
    };
  }
}import type { Env, ModelItem, SyncResult } from "./types";

import {
  searchPublicModels,
  getPublicModelFiles
} from "./modelscope";

const PAGE_SIZE = 50;

// 初次测试先扫描 3 页。
// 确认接口正常后，可以改成更大的值。
const MAX_PAGES = 3;

// 同时检查几个仓库，避免请求过于密集。
const CONCURRENCY = 4;

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

async function saveModel(
  env: Env,
  model: ModelItem
): Promise<void> {
  const now = new Date().toISOString();

  await env.DB.prepare(`
    INSERT INTO models (
      id, name, owner, repo, description,
      downloads, likes, license, tags,
      model_url, has_gguf, updated_at, synced_at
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
  ).run();

  await env.DB.prepare(`
    INSERT INTO model_stats_daily (
      model_id, downloads, likes, stat_date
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
  ).run();
}

async function saveFiles(
  env: Env,
  modelId: string,
  files: ModelItem["files"]
): Promise<void> {
  await env.DB.prepare(`
    DELETE FROM model_files WHERE model_id = ?
  `).bind(modelId).run();

  for (const file of files) {
    await env.DB.prepare(`
      INSERT OR REPLACE INTO model_files (
        model_id, filename, size, download_url
      )
      VALUES (?, ?, ?, ?)
    `).bind(
      modelId,
      file.filename,
      file.size,
      file.download_url
    ).run();
  }
}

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

async function processModel(
  env: Env,
  model: ModelItem
): Promise<boolean> {
  const files = await getPublicModelFiles(
    env.MODELSCOPE_BASE_URL || "https://modelscope.cn",
    model
  );

  // 没有 GGUF 文件的模型不收录。
  if (files.length === 0) {
    return false;
  }

  model.files = files;
  model.has_gguf = true;

  await saveModel(env, model);
  await saveFiles(env, model.id, files);

  return true;
}

async function processBatch(
  env: Env,
  models: ModelItem[]
): Promise<{
  saved: number;
  failed: number;
}> {
  let saved = 0;
  let failed = 0;
  let index = 0;

  async function worker(): Promise<void> {
    while (true) {
      const current = index++;

      if (current >= models.length) return;

      const model = models[current];

      try {
        const result = await processModel(env, model);
        if (result) saved++;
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
    }
  }

  const workers = Array.from(
    { length: Math.min(CONCURRENCY, models.length) },
    () => worker()
  );

  await Promise.all(workers);

  return { saved, failed };
}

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
    for (let page = 1; page <= MAX_PAGES; page++) {
      console.log(`开始获取魔搭模型目录，第 ${page} 页`);

      const models = await searchPublicModels(
        baseUrl,
        page
      );

      console.log(
        `第 ${page} 页获取到 ${models.length} 个模型`
      );

      if (models.length === 0) {
        break;
      }

      scanned += models.length;

      const result = await processBatch(env, models);

      saved += result.saved;
      failed += result.failed;

      if (models.length < PAGE_SIZE) {
        break;
      }
    }

    const status =
      failed === 0
        ? "success"
        : saved > 0
          ? "partial"
          : "failed";

    const message =
      `魔搭 GGUF 同步结束：扫描 ${scanned} 个，` +
      `收录 ${saved} 个，失败 ${failed} 个。`;

    await saveSyncLog(
      env,
      startedAt,
      status,
      scanned,
      saved,
      message
    );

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
      console.error("写入同步日志失败:", logError);
    }

    return {
      scanned,
      saved,
      failed: failed + 1,
      message
    };
  }
}