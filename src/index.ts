import type { Env } from "./types";
import { syncCatalog } from "./sync";

// 手动同步冷却时间：10 分钟
const MANUAL_COOLDOWN_MS = 10 * 60 * 1000;

// 同步锁有效期：5 分钟
const SYNC_LOCK_MS = 5 * 60 * 1000;

function json(
  data: unknown,
  status = 200,
  origin = "*"
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cache-Control": "no-store"
    }
  });
}

function parseJson(
  value: unknown,
  fallback: unknown = []
) {
  if (typeof value !== "string") return fallback;

  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function getMonday(date: Date): string {
  const d = new Date(date);
  const day = d.getUTCDay() || 7;

  d.setUTCDate(d.getUTCDate() - day + 1);
  d.setUTCHours(0, 0, 0, 0);

  return d.toISOString().slice(0, 10);
}

// 获取最近一次同步记录
async function getLastSync(env: Env) {
  return env.DB.prepare(`
    SELECT
      id,
      status,
      message,
      scanned,
      imported AS saved,
      failed,
      started_at AS created_at,
      finished_at
    FROM sync_logs_v2
    ORDER BY id DESC
    LIMIT 1
  `).first();
}

// ==============================
// ModelScope 单模型诊断接口
// ==============================

async function debugModelCheck(
  env: Env,
  url: URL,
  origin: string
): Promise<Response> {
  const id = (
    url.searchParams.get("id") || ""
  ).trim();

  if (!id) {
    return json({
      success: false,
      stage: "parameter",
      error: "Missing model id"
    }, 400, origin);
  }

  if (!/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(id)) {
    return json({
      success: false,
      stage: "parameter",
      error: "Invalid model id format",
      modelId: id
    }, 400, origin);
  }

  const baseUrl = (
    env.MODELSCOPE_BASE_URL ||
    "https://modelscope.cn"
  ).replace(/\/+$/, "");

  const encodedId = id
    .split("/")
    .map(encodeURIComponent)
    .join("/");

  const apiUrl =
    `${baseUrl}/api/v1/models/${encodedId}/repo/files?Recursive=true`;

  try {
    console.log("开始诊断 ModelScope 模型:", id);
    console.log("请求地址:", apiUrl);

    const response = await fetch(apiUrl, {
      method: "GET",
      headers: {
        "Accept": "application/json",
        "User-Agent": "LianggongModelCatalog-Debug/1.0"
      },
      signal: AbortSignal.timeout(20000)
    });

    const raw = await response.text();

    let data: any;

    try {
      data = JSON.parse(raw);
    } catch {
      return json({
        success: false,
        stage: "json_parse",
        modelId: id,
        httpStatus: response.status,
        responsePreview: raw.slice(0, 3000)
      }, 200, origin);
    }

    const files =
      data?.Data?.Files ??
      data?.data?.Files ??
      data?.data?.files ??
      data?.Files ??
      data?.files ??
      [];

    if (!response.ok) {
      return json({
        success: false,
        stage: "http_error",
        modelId: id,
        httpStatus: response.status,
        apiCode: data?.Code ?? data?.code ?? null,
        apiMessage: data?.Message ?? data?.message ?? null,
        response: data
      }, 200, origin);
    }

    if (!Array.isArray(files)) {
      return json({
        success: false,
        stage: "files_parse",
        modelId: id,
        httpStatus: response.status,
        apiCode: data?.Code ?? data?.code ?? null,
        apiMessage: data?.Message ?? data?.message ?? null,
        rawKeys: Object.keys(data || {}),
        filesType: typeof files,
        responsePreview: JSON.stringify(data).slice(0, 3000)
      }, 200, origin);
    }

    const ggufFiles = files.filter((file: any) => {
      const type = String(
        file?.Type ?? file?.type ?? ""
      ).toLowerCase();

      const path = String(
        file?.Path ??
        file?.path ??
        file?.Name ??
        file?.name ??
        ""
      );

      return (
        type === "blob" &&
        path.toLowerCase().endsWith(".gguf")
      );
    });

    const resultFiles = ggufFiles.map((file: any) => {
      const path = String(
        file.Path ??
        file.path ??
        file.Name ??
        file.name ??
        ""
      );

      const encodedPath = path
        .split("/")
        .map((part: string) => encodeURIComponent(part))
        .join("/");

      return {
        name:
          file.Name ??
          file.name ??
          path.split("/").pop(),
        path,
        type: file.Type ?? file.type ?? null,
        size:
          file.Size ??
          file.size ??
          file.SizeBytes ??
          file.size_bytes ??
          0,
        downloadUrl:
          `${baseUrl}/models/${encodedId}/resolve/master/${encodedPath}`
      };
    });

    console.log(
      `模型诊断完成：${id}，文件 ${files.length} 个，GGUF ${resultFiles.length} 个`
    );

    return json({
      success: true,
      stage: "completed",
      modelId: id,
      httpStatus: response.status,
      apiCode: data?.Code ?? data?.code ?? null,
      apiMessage: data?.Message ?? data?.message ?? null,
      filesIsArray: true,
      totalFiles: files.length,
      ggufCount: resultFiles.length,
      ggufFiles: resultFiles,
      rawKeys: Object.keys(data || {}),
      fileSample: files.slice(0, 5)
    }, 200, origin);

  } catch (error) {
    const message = error instanceof Error
      ? error.message
      : String(error);

    console.error("模型诊断请求失败:", id, message);

    return json({
      success: false,
      stage: "request_failed",
      modelId: id,
      error: message
    }, 200, origin);
  }
}

// ==============================
// 模型列表
// ==============================

async function getModels(
  env: Env,
  url: URL
) {
  const keyword = (
    url.searchParams.get("q") || ""
  ).trim();

  const sort =
    url.searchParams.get("sort") || "downloads";

  const tag = (
    url.searchParams.get("tag") || ""
  ).trim();

  const page = Math.max(
    1,
    Number(url.searchParams.get("page") || 1)
  );

  const limit = Math.min(
    50,
    Math.max(
      1,
      Number(url.searchParams.get("limit") || 20)
    )
  );

  const offset = (page - 1) * limit;

  const conditions: string[] = [
    "has_gguf = 1",
    "is_active = 1"
  ];

  const values: (string | number)[] = [];

  if (keyword) {
    conditions.push(
      "(name LIKE ? OR description LIKE ? OR id LIKE ?)"
    );

    const q = `%${keyword}%`;

    values.push(q, q, q);
  }

  if (tag) {
    conditions.push("tags LIKE ?");
    values.push(`%${tag}%`);
  }

  const where = conditions.join(" AND ");

  const orderBy =
    sort === "likes"
      ? "likes DESC"
      : sort === "newest"
        ? "synced_at DESC"
        : "downloads DESC";

  const count = await env.DB.prepare(`
    SELECT COUNT(*) AS total
    FROM models
    WHERE ${where}
  `).bind(...values)
    .first<{ total: number }>();

  const result = await env.DB.prepare(`
    SELECT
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
    FROM models
    WHERE ${where}
    ORDER BY ${orderBy}
    LIMIT ? OFFSET ?
  `).bind(
    ...values,
    limit,
    offset
  ).all<any>();

  return {
    models: result.results.map((item: any) => ({
      ...item,
      tags: parseJson(item.tags),
      has_gguf: Boolean(item.has_gguf),
      opinions: []
    })),

    pagination: {
      page,
      limit,
      total: count?.total || 0,
      totalPages: Math.ceil(
        (count?.total || 0) / limit
      )
    }
  };
}

// ==============================
// 模型详情
// ==============================

async function getModelDetail(
  env: Env,
  id: string
) {
  const model = await env.DB.prepare(`
    SELECT *
    FROM models
    WHERE id = ?
      AND has_gguf = 1
      AND is_active = 1
  `).bind(id).first<any>();

  if (!model) {
    return null;
  }

  // 线上实际字段：
  // file_name、file_path、size_bytes
  // 使用别名兼容原来的 API 返回格式。
  const files = await env.DB.prepare(`
    SELECT
      file_name AS filename,
      file_path,
      size_bytes AS size,
      download_url
    FROM model_files
    WHERE model_id = ?
    ORDER BY file_path ASC
  `).bind(id).all<any>();

  return {
    ...model,
    tags: parseJson(model.tags),
    has_gguf: Boolean(model.has_gguf),
    files: files.results,
    opinions: []
  };
}

// ==============================
// 每周热门
// ==============================

async function getWeeklyHot(env: Env) {
  const weekStart = getMonday(new Date());

  const result = await env.DB.prepare(`
    SELECT
      w.model_id,
      w.week_start,
      w.weekly_downloads,
      w.weekly_likes,
      w.score,
      w.rank,
      w.reason,
      w.created_at,
      m.name,
      m.owner,
      m.repo,
      m.description,
      m.license,
      m.tags,
      m.model_url
    FROM weekly_hot w
    INNER JOIN models m
      ON m.id = w.model_id
    WHERE w.week_start = ?
      AND m.is_active = 1
    ORDER BY w.rank ASC
    LIMIT 10
  `).bind(weekStart).all<any>();

  return {
    week: weekStart,
    updatedAt:
      result.results[0]?.created_at || null,

    models: result.results.map((item: any) => ({
      ...item,
      tags: parseJson(item.tags)
    }))
  };
}

// 计算每周热门
async function calculateWeeklyHot(env: Env) {
  const weekStart = getMonday(new Date());
  const now = new Date().toISOString();

  const rows = await env.DB.prepare(`
    SELECT
      model_id,
      MAX(downloads) - MIN(downloads)
        AS weekly_downloads,
      MAX(likes) - MIN(likes)
        AS weekly_likes,
      COUNT(*) AS sample_days
    FROM model_stats_daily
    WHERE stat_date >= ?
    GROUP BY model_id
    HAVING sample_days >= 2
  `).bind(weekStart).all<any>();

  await env.DB.prepare(`
    DELETE FROM weekly_hot
    WHERE week_start = ?
  `).bind(weekStart).run();

  const sorted = rows.results
    .map((row: any) => {
      const downloads = Math.max(
        0,
        Number(row.weekly_downloads || 0)
      );

      const likes = Math.max(
        0,
        Number(row.weekly_likes || 0)
      );

      return {
        model_id: row.model_id,
        downloads,
        likes,
        score: downloads + likes * 3,
        sample_days: Number(row.sample_days || 0)
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 10);

  for (let i = 0; i < sorted.length; i++) {
    const item = sorted[i];

    const reason = item.sample_days < 7
      ? "本周数据尚未满 7 天，排名为阶段性统计"
      : `本周新增下载 ${item.downloads} 次，新增点赞 ${item.likes} 次`;

    // 线上 weekly_hot 使用 week_start + model_id 联合主键，
    // created_at 是 NOT NULL 字段，没有默认值。
    await env.DB.prepare(`
      INSERT INTO weekly_hot (
        model_id,
        week_start,
        weekly_downloads,
        weekly_likes,
        score,
        rank,
        reason,
        created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      item.model_id,
      weekStart,
      item.downloads,
      item.likes,
      item.score,
      i + 1,
      reason,
      now
    ).run();
  }

  return {
    week: weekStart,
    count: sorted.length
  };
}

// ==============================
// 同步进度
// ==============================

async function getSyncProgress(env: Env) {
  try {
    return await env.DB.prepare(`
      SELECT
        page_number,
        model_offset,
        completed,
        cycle_started_at,
        updated_at
      FROM sync_progress
      WHERE id = 1
    `).first<any>();
  } catch (error) {
    console.error("读取同步进度失败:", error);
    return null;
  }
}

// ==============================
// 同步锁
// ==============================

async function acquireSyncLock(
  env: Env,
  source: string,
  applyCooldown: boolean
): Promise<{
  acquired: boolean;
  status?: string;
  retryAfter?: number;
}> {
  const now = Date.now();

  const lockUntil = now + SYNC_LOCK_MS;

  const nextAllowedAt = applyCooldown
    ? now + MANUAL_COOLDOWN_MS
    : now;

  const result = await env.DB.prepare(`
    UPDATE sync_control
    SET
      locked_until = ?,
      next_allowed_at = CASE
        WHEN ? = 1 THEN ?
        ELSE next_allowed_at
      END,
      last_triggered_at = ?,
      trigger_source = ?
    WHERE
      id = 1
      AND locked_until <= ?
      AND (
        ? = 0
        OR next_allowed_at <= ?
      )
  `).bind(
    lockUntil,
    applyCooldown ? 1 : 0,
    nextAllowedAt,
    now,
    source,
    now,
    applyCooldown ? 1 : 0,
    now
  ).run();

  if (Number(result.meta.changes || 0) > 0) {
    return {
      acquired: true
    };
  }

  const control = await env.DB.prepare(`
    SELECT
      locked_until,
      next_allowed_at
    FROM sync_control
    WHERE id = 1
  `).first<any>();

  const lockedUntil = Number(
    control?.locked_until || 0
  );

  const nextAllowed = Number(
    control?.next_allowed_at || 0
  );

  const locked = lockedUntil > now;

  return {
    acquired: false,

    status: locked
      ? "running"
      : "cooldown",

    retryAfter: Math.max(
      0,
      Math.ceil(
        (
          locked
            ? lockedUntil
            : nextAllowed
        ) / 1000
      ) - Math.floor(now / 1000)
    )
  };
}

// 释放自己持有的同步锁
async function releaseSyncLock(
  env: Env,
  source: string
): Promise<void> {
  await env.DB.prepare(`
    UPDATE sync_control
    SET locked_until = 0
    WHERE id = 1
      AND trigger_source = ?
  `).bind(source).run();
}

// ==============================
// 匿名手动同步
// ==============================

async function handleManualSync(
  env: Env,
  origin: string
): Promise<Response> {
  const triggerSource =
    `manual:${crypto.randomUUID()}`;

  const lock = await acquireSyncLock(
    env,
    triggerSource,
    true
  );

  if (!lock.acquired) {
    return json({
      success: false,
      status: lock.status,

      message: lock.status === "running"
        ? "已有同步任务正在执行，请稍后再试。"
        : "同步请求过于频繁，请稍后再试。",

      retryAfter: lock.retryAfter
    }, 409, origin);
  }

  try {
    console.log(
      "收到匿名手动同步请求:",
      triggerSource
    );

    const result = await syncCatalog(env);

    const status = result.failed === 0
      ? "success"
      : result.saved > 0
        ? "partial"
        : "failed";

    return json({
      success: result.failed === 0,
      status,
      trigger: "anonymous",
      scanned: result.scanned,
      saved: result.saved,
      failed: result.failed,
      message: result.message
    }, 200, origin);

  } catch (error) {
    console.error("手动同步异常:", error);

    return json({
      success: false,
      status: "failed",

      message: error instanceof Error
        ? error.message
        : "同步任务发生未知错误"
    }, 500, origin);

  } finally {
    try {
      await releaseSyncLock(
        env,
        triggerSource
      );
    } catch (error) {
      console.error(
        "释放同步锁失败:",
        error
      );
    }
  }
}

// ==============================
// HTTP 请求处理
// ==============================

async function handleRequest(
  request: Request,
  env: Env
): Promise<Response> {
  const url = new URL(request.url);

  const origin = env.CORS_ORIGIN || "*";

  const path =
    url.pathname.replace(/\/+$/, "") || "/";

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods":
          "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers":
          "Content-Type",
        "Cache-Control": "no-store"
      }
    });
  }

  try {
    // 手动同步路由
    if (
      request.method === "POST" &&
      path === "/api/models/sync"
    ) {
      return await handleManualSync(
        env,
        origin
      );
    }

    if (request.method !== "GET") {
      return json(
        { error: "Method not allowed" },
        405,
        origin
      );
    }

    // 模型诊断路由
    if (path === "/api/debug/model-check") {
      return await debugModelCheck(
        env,
        url,
        origin
      );
    }

    // API 首页
    if (path === "/") {
      return json({
        name: "凉宫数据模型目录 API",
        version: "1.4.0",
        anonymousCollection: true,
        manualSync: true,
        modelDebug: true,

        routes: [
          "/api/models",
          "/api/models/weekly-hot",
          "/api/models/sync-status",
          "/api/models/sync (POST)",
          "/api/models/:id",
          "/api/debug/model-check"
        ]
      }, 200, origin);
    }

    // 模型列表
    if (path === "/api/models") {
      const data = await getModels(env, url);

      const lastSyncedAt =
        await env.DB.prepare(`
          SELECT MAX(synced_at) AS lastSyncedAt
          FROM models
          WHERE has_gguf = 1
            AND is_active = 1
        `).first<any>();

      return json({
        ...data,

        lastSyncedAt:
          lastSyncedAt?.lastSyncedAt || null
      }, 200, origin);
    }

    // 每周热门
    if (path === "/api/models/weekly-hot") {
      return json(
        await getWeeklyHot(env),
        200,
        origin
      );
    }

    // 同步状态
    if (path === "/api/models/sync-status") {
      const control = await env.DB.prepare(`
        SELECT
          locked_until,
          next_allowed_at,
          last_triggered_at,
          trigger_source
        FROM sync_control
        WHERE id = 1
      `).first<any>();

      const progress =
        await getSyncProgress(env);

      const lastSync =
        await getLastSync(env);

      const now = Date.now();
      const lockedUntil =
        Number(control?.locked_until || 0);

      return json({
        lastSync,

        anonymous: true,
        tokenUsed: false,

        syncRunning: lockedUntil > now,

        lockedUntil:
          lockedUntil > 0 ? lockedUntil : null,

        nextAllowedAt:
          control?.next_allowed_at || null,

        lastTriggeredAt:
          control?.last_triggered_at || null,

        progress: progress
          ? {
              page: progress.page_number,
              offset: progress.model_offset,
              completed: Boolean(progress.completed),
              cycleStartedAt:
                progress.cycle_started_at,
              updatedAt:
                progress.updated_at
            }
          : null
      }, 200, origin);
    }

    // 模型详情
    if (path.startsWith("/api/models/")) {
      const id = decodeURIComponent(
        path.slice("/api/models/".length)
      );

      const model =
        await getModelDetail(env, id);

      if (!model) {
        return json(
          { error: "Model not found" },
          404,
          origin
        );
      }

      return json(
        { model },
        200,
        origin
      );
    }

    return json(
      { error: "Not found" },
      404,
      origin
    );

  } catch (error) {
    console.error("API error:", error);

    return json({
      error: error instanceof Error
        ? error.message
        : "Internal server error"
    }, 500, origin);
  }
}

// ==============================
// Cloudflare Worker 入口
// ==============================

export default {
  fetch(
    request: Request,
    env: Env
  ): Promise<Response> {
    return handleRequest(request, env);
  },

  async scheduled(
    controller: ScheduledController,
    env: Env
  ): Promise<void> {
    console.log("Cron:", controller.cron);

    const isBatch =
      controller.cron === "*/10 * * * *";

    const isWeekly =
      controller.cron === "0 20 * * SUN";

    if (!isBatch && !isWeekly) {
      return;
    }

    const triggerSource =
      `cron:${controller.cron}:${crypto.randomUUID()}`;

    // 定时任务和手动任务共用同一把锁
    const lock = await acquireSyncLock(
      env,
      triggerSource,
      false
    );

    if (!lock.acquired) {
      console.log(
        "定时同步跳过:",
        lock.status
      );

      return;
    }

    try {
      const syncResult =
        await syncCatalog(env);

      console.log(
        "定时同步结果:",
        JSON.stringify(syncResult)
      );

      if (isWeekly) {
        const hotResult =
          await calculateWeeklyHot(env);

        console.log(
          "每周热门计算结果:",
          JSON.stringify(hotResult)
        );
      }

    } catch (error) {
      console.error(
        "定时任务执行失败:",
        error
      );

    } finally {
      try {
        await releaseSyncLock(
          env,
          triggerSource
        );
      } catch (error) {
        console.error(
          "定时任务释放锁失败:",
          error
        );
      }
    }
  }
};