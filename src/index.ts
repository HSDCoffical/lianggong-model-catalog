import type { ModelFile, ModelItem } from "./types";

const DEFAULT_BASE_URL = "https://modelscope.cn";
const USER_AGENT = "LianggongModelCatalog/1.2.1";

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

function array(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function getFirstArray(candidates: unknown[]): any[] | null {
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }

  return null;
}

function getModelId(item: any): string {
  const direct = text(
    item?.id ||
    item?.Id ||
    item?.Path ||
    item?.path ||
    item?.model_id ||
    item?.modelId ||
    item?.model_path
  ).trim();

  if (direct.includes("/")) {
    return direct.replace(/^\/+|\/+$/g, "");
  }

  const owner = text(
    item?.owner ||
    item?.Owner ||
    item?.namespace ||
    item?.Namespace ||
    item?.author ||
    item?.Author
  ).trim();

  const repo = text(
    item?.repo_name ||
    item?.repoName ||
    item?.RepoName ||
    item?.name ||
    item?.Name ||
    item?.model_name ||
    item?.modelName ||
    item?.repo
  ).trim();

  return owner && repo ? `${owner}/${repo}` : "";
}

function normalizeModel(item: any): ModelItem | null {
  const id = getModelId(item);

  if (!id || !id.includes("/")) {
    return null;
  }

  const parts = id.split("/");
  const owner = parts.shift() || "";
  const repo = parts.join("/");

  if (!owner || !repo) {
    return null;
  }

  const tags = array(
    item?.tags ||
    item?.Tags
  )
    .map((tag: any) =>
      typeof tag === "string"
        ? tag
        : text(tag?.name || tag?.Name || tag?.label)
    )
    .filter(Boolean);

  return {
    id,

    name: text(
      item?.display_name ||
      item?.displayName ||
      item?.DisplayName ||
      item?.name ||
      item?.Name ||
      item?.model_name ||
      item?.modelName ||
      repo
    ) || repo,

    owner,
    repo,

    description: text(
      item?.description ||
      item?.Description ||
      item?.summary
    ),

    downloads: number(
      item?.downloads ??
      item?.Downloads ??
      item?.download_count ??
      item?.downloadCount
    ),

    likes: number(
      item?.likes ??
      item?.Likes ??
      item?.like_count ??
      item?.likeCount
    ),

    license: text(
      item?.license ||
      item?.License ||
      item?.license_name ||
      item?.licenseName
    ),

    tags,

    model_url: `https://www.modelscope.cn/models/${id}`,

    has_gguf: false,

    updated_at: text(
      item?.last_modified ??
      item?.lastModified ??
      item?.updated_at ??
      item?.UpdatedAt
    ),

    files: []
  };
}

function getTotalCount(json: any): number | null {
  const candidates = [
    json?.data?.total_count,
    json?.data?.totalCount,
    json?.Data?.TotalCount,
    json?.Data?.total_count,
    json?.total_count,
    json?.totalCount
  ];

  for (const value of candidates) {
    if (
      value === null ||
      value === undefined ||
      value === ""
    ) {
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

    if (
      response.status === 401 ||
      response.status === 403
    ) {
      throw new Error(
        `ModelScope 拒绝匿名访问，HTTP ${response.status}`
      );
    }

    if (!response.ok) {
      throw new Error(
        `ModelScope 请求失败，HTTP ${response.status}：${url}`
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
 * 获取魔搭公开模型目录的一页。
 */
export async function searchPublicModels(
  baseUrl: string,
  page: number
): Promise<ModelPage> {
  const base = (
    baseUrl || DEFAULT_BASE_URL
  ).replace(/\/+$/, "");

  const safePage = Math.max(
    1,
    Math.floor(page)
  );

  const url = new URL(
    `${base}/openapi/v1/models`
  );

  url.searchParams.set("page_size", "50");
  url.searchParams.set(
    "page_number",
    String(safePage)
  );
  url.searchParams.set("sort", "downloads");

  const json = await requestJson(
    url.toString()
  );

  const rawModels = getFirstArray([
    json?.data?.models,
    json?.data?.Models,
    json?.Data?.Models,
    json?.data?.items,
    json?.Data?.items,
    json?.models,
    json?.Models,
    json?.data,
    json?.Data
  ]);

  if (!rawModels) {
    throw new Error(
      "无法识别魔搭模型列表响应结构：" +
      JSON.stringify(json).slice(0, 1200)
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
 * 获取模型仓库文件。
 * 只保留 Type=blob 且以 .gguf 结尾的文件。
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

  url.searchParams.set(
    "Recursive",
    "true"
  );

  const json = await requestJson(
    url.toString()
  );

  const rawFiles = getFirstArray([
    json?.Data?.Files,
    json?.data?.Files,
    json?.data?.files,
    json?.data?.files?.Files,
    json?.Files,
    json?.files,
    json?.Data,
    json?.data
  ]);

  if (!rawFiles) {
    throw new Error(
      `无法识别仓库文件列表：${model.id}；响应：` +
      JSON.stringify(json).slice(0, 1200)
    );
  }

  const files: ModelFile[] = [];

  for (const file of rawFiles) {
    const type = text(
      file?.Type ||
      file?.type ||
      file?.EntryType ||
      file?.entry_type
    ).toLowerCase();

    const filename = text(
      file?.Path ||
      file?.path ||
      file?.Name ||
      file?.name ||
      file?.rfilename
    );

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

  return files;
}