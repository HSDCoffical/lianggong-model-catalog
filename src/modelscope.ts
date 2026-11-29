import type { ModelFile, ModelItem } from "./types";

const DEFAULT_BASE_URL = "https://modelscope.cn";
const USER_AGENT = "LianggongModelCatalog-Debug/1.0";

export interface ModelPage {
  models: ModelItem[];
  totalCount: number | null;
  returnedCount: number;
}

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return "";
}

function number(value: unknown): number {
  const result = Number(value ?? 0);
  return Number.isFinite(result) ? result : 0;
}

function firstArray(values: unknown[]): any[] | null {
  for (const value of values) {
    if (Array.isArray(value)) return value;
  }
  return null;
}

function normalizeModel(item: any): ModelItem | null {
  const id = text(item?.id).trim();

  if (!id || !id.includes("/")) {
    return null;
  }

  const parts = id.split("/");
  const owner = parts.shift() || "";
  const repo = parts.join("/");

  if (!owner || !repo) {
    return null;
  }

  const tags = Array.isArray(item?.tags)
    ? item.tags
        .map((tag: any) =>
          typeof tag === "string"
            ? tag
            : text(tag?.name || tag?.label)
        )
        .filter(Boolean)
    : [];

  return {
    id,

    name: text(item?.display_name) || repo,

    owner,
    repo,

    description: text(item?.description),

    downloads: number(item?.downloads),

    likes: number(item?.likes),

    license: text(item?.license),

    tags,

    model_url:
      `https://modelscope.cn/models/${id}`,

    has_gguf: false,

    updated_at: text(item?.last_modified),

    files: []
  };
}

function getTotalCount(json: any): number | null {
  const candidates = [
    json?.data?.total_count,
    json?.data?.totalCount,
    json?.data?.total,
    json?.data?.pagination?.total,
    json?.pagination?.total,
    json?.total_count,
    json?.totalCount,
    json?.total
  ];

  for (const value of candidates) {
    if (value === null || value === undefined) {
      continue;
    }

    const result = Number(value);

    if (
      Number.isFinite(result) &&
      result >= 0
    ) {
      return result;
    }
  }

  return null;
}

async function requestJson(url: string): Promise<any> {
  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    20000
  );

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": USER_AGENT
      },
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error(
        `ModelScope HTTP ${response.status}: ${url}`
      );
    }

    const json: any = await response.json();

    if (
      json?.success === false ||
      json?.Success === false
    ) {
      throw new Error(
        text(json?.message || json?.Message) ||
        "ModelScope 返回失败状态"
      );
    }

    return json;

  } catch (error) {
    if (
      error instanceof Error &&
      error.name === "AbortError"
    ) {
      throw new Error(
        "ModelScope 请求超时（20 秒）"
      );
    }

    throw error;

  } finally {
    clearTimeout(timeout);
  }
}

/**
 * 获取 ModelScope 公开模型目录
 */
export async function searchPublicModels(
  baseUrl: string,
  page: number
): Promise<ModelPage> {
  const base = (
    baseUrl || DEFAULT_BASE_URL
  ).replace(/\/+$/, "");

  const url = new URL(
    `${base}/openapi/v1/models`
  );

  url.searchParams.set("page_size", "50");
  url.searchParams.set(
    "page_number",
    String(Math.max(1, Math.floor(page)))
  );
  url.searchParams.set("sort", "downloads");

  const json = await requestJson(url.toString());

  // 真实接口结构：data.models
  const rawModels = firstArray([
    json?.data?.models,
    json?.data?.Models,
    json?.Data?.Models,
    json?.data?.items,
    json?.models
  ]);

  if (!rawModels) {
    throw new Error(
      "无法识别 ModelScope 模型列表结构：" +
      JSON.stringify(json).slice(0, 1000)
    );
  }

  const models = rawModels
    .map(normalizeModel)
    .filter(
      (item: ModelItem | null): item is ModelItem =>
        item !== null
    );

  return {
    models,
    totalCount: getTotalCount(json),
    returnedCount: rawModels.length
  };
}

/**
 * 获取模型仓库文件
 *
 * 只收录：
 * Type === blob
 * 文件名以 .gguf 结尾
 */
export async function getPublicModelFiles(
  baseUrl: string,
  model: ModelItem
): Promise<ModelFile[]> {
  const base = (
    baseUrl || DEFAULT_BASE_URL
  ).replace(/\/+$/, "");

  const encodedId = model.id
    .split("/")
    .map(encodeURIComponent)
    .join("/");

  const url = new URL(
    `${base}/api/v1/models/${encodedId}/repo/files`
  );

  url.searchParams.set("Recursive", "true");

  const json = await requestJson(url.toString());

  const rawFiles = firstArray([
    json?.Data?.Files,
    json?.data?.Files,
    json?.data?.files,
    json?.data?.files?.Files,
    json?.Files,
    json?.files
  ]);

  if (!rawFiles) {
    throw new Error(
      `无法识别仓库文件列表：${model.id}；响应：` +
      JSON.stringify(json).slice(0, 1000)
    );
  }

  const files: ModelFile[] = [];

  for (const file of rawFiles) {
    const type = text(
      file?.Type || file?.type
    ).toLowerCase();

    const filename = text(
      file?.Path ||
      file?.path ||
      file?.Name ||
      file?.name ||
      file?.rfilename
    ).trim();

    if (type !== "blob") {
      continue;
    }

    if (
      !filename.toLowerCase().endsWith(".gguf")
    ) {
      continue;
    }

    const encodedPath = filename
      .split("/")
      .map(encodeURIComponent)
      .join("/");

    files.push({
      filename,

      size: number(
        file?.Size ??
        file?.size ??
        file?.SizeBytes ??
        file?.size_bytes
      ),

      download_url:
        `https://modelscope.cn/models/${encodedId}` +
        `/resolve/master/${encodedPath}`
    });
  }

  // 防止重复文件记录
  const unique = new Map<string, ModelFile>();

  for (const file of files) {
    unique.set(file.filename, file);
  }

  return Array.from(unique.values());
}