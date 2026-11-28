import type { Env, ModelItem, SyncResult } from "./types";
import {
  searchPublicModels,
  getPublicModelFiles
} from "./modelscope";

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
    model.description,
    model.downloads,
    model.likes,
    model.license,
    JSON.stringify(model.tags),
    model.model_url,
    model.has_gguf ? 1 : 0,
    model.updated_at,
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
    model.downloads,
    model.likes,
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

export async function syncCatalog(env: Env): Promise<SyncResult> {
  let scanned = 0;
  let saved = 0;
  let failed = 0;

  const baseUrl = env.MODELSCOPE_BASE_URL || "https://www.modelscope.cn";

  try {
    // 初版先抓取前 3 页，每页最多 50 条。
    // 后续可根据 total_count 和覆盖率扩展分页。
    for (let page = 1; page <= 3; page++) {
      const models = await searchPublicModels(baseUrl, page);

      if (models.length === 0) {
        break;
      }

      for (const model of models) {
        scanned++;

        try {
          const files = await getPublicModelFiles(baseUrl, model);

          // 只有确认仓库中存在 GGUF 文件才进入目录。
          if (files.length === 0) {
            continue;
          }

          model.files = files;
          model.has_gguf = true;

          await saveModel(env, model);
          await saveFiles(env, model.id, files);

          saved++;
        } catch (error) {
          failed++;
          console.error(
            `模型采集失败：${model.id}`,
            error instanceof Error ? error.message : String(error)
          );
        }
      }

      // 避免短时间内对魔搭发起过多请求。
      if (models.length < 50) {
        break;
      }
    }

    const result: SyncResult = {
      scanned,
      saved,
      failed,
      message: "匿名公开目录同步完成"
    };

    await env.DB.prepare(`
      INSERT INTO sync_logs (
        status, message, scanned, saved, failed
      )
      VALUES (?, ?, ?, ?, ?)
    `).bind(
      failed > 0 ? "partial" : "success",
      result.message,
      scanned,
      saved,
      failed
    ).run();

    return result;
  } catch (error) {
    const message = error instanceof Error
      ? error.message
      : String(error);

    await env.DB.prepare(`
      INSERT INTO sync_logs (
        status, message, scanned, saved, failed
      )
      VALUES (?, ?, ?, ?, ?)
    `).bind(
      "failed",
      message,
      scanned,
      saved,
      failed + 1
    ).run();

    return {
      scanned,
      saved,
      failed: failed + 1,
      message
    };
  }
}