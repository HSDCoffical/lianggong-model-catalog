import type { Env, ModelItem, SyncResult } from "./types";

import {
  searchPublicModels,
  getPublicModelFiles
} from "./modelscope";

// 使用 UTC 日期，和当前统计表的日期格式保持一致。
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
    model.has_gguf ? 1 : 0,
    model.updated_at || null,
    now
  ).run();

  await env.DB.prepare(`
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
  ).run();
}

async function saveFiles(
  env: Env,
  modelId: string,
  files: ModelItem["files"]
): Promise<void> {
  await env.DB.prepare(`
    DELETE FROM model_files
    WHERE model_id = ?
  `).bind(modelId).run();

  for (const file of files) {
    await env.DB.prepare(`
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
      file.size || 0,
      file.download_url
    ).run();
  }
}

// 写入同步日志，使用 D1 原始字段。
async function saveSyncLog(
  env: Env,
  startedAt: string,
  status: string,
  scanned: number,
  saved: number,
  message: string
): Promise<void> {
  const finishedAt = new Date().toISOString();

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
    finishedAt,
    status,
    scanned,
    saved,
    message
  ).run();
}

export async function syncCatalog(
  env: Env
): Promise<SyncResult> {
  let scanned = 0;
  let saved = 0;
  let failed = 0;

  const startedAt = new Date().toISOString();

  const baseUrl =
    env.MODELSCOPE_BASE_URL ||
    "https://www.modelscope.cn/models";

  try {
    // 第一阶段：最多采集前三页，每页最多 50 个模型。
    for (let page = 1; page <= 3; page++) {
      const models = await searchPublicModels(
        baseUrl,
        page
      );

      if (!models || models.length === 0) {
        break;
      }

      for (const model of models) {
        scanned++;

        try {
          // 匿名获取公开模型文件列表。
          const files = await getPublicModelFiles(
            baseUrl,
            model
          );

          // 仅收录确认包含 GGUF 文件的公开仓库。
          if (!files || files.length === 0) {
            continue;
          }

          model.files = files;
          model.has_gguf = true;

          // 保存模型基本信息。
          await saveModel(env, model);

          // 保存 GGUF 文件信息。
          await saveFiles(env, model.id, files);

          saved++;
        } catch (error) {
          failed++;

          console.error(
            "模型采集失败:",
            model.id,
            error instanceof Error
              ? error.message
              : String(error)
          );
        }
      }

      // 当前页不足 50 条时停止翻页。
      if (models.length < 50) {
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
      `匿名公开目录同步结束，扫描 ${scanned} 个，` +
      `导入 ${saved} 个，失败 ${failed} 个`;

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

    console.error("模型目录同步失败:", message);

    // 即使采集过程异常，也尝试记录同步日志。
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
        "同步日志写入失败:",
        logError instanceof Error
          ? logError.message
          : String(logError)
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