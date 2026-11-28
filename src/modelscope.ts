import type { ModelFile, ModelItem } from "./types";

const USER_AGENT = "LianggongModelCatalog/1.0 (public metadata crawler)";

function toNumber(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function toText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function toArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function getModelId(item: any): string {
  return toText(item?.id || item?.model_id || item?.Path);
}

function normalizeModel(item: any): ModelItem | null {
  const id = getModelId(item);

  if (!id || !id.includes("/")) {
    return null;
  }

  const [owner, ...repoParts] = id.split("/");
  const repo = repoParts.join("/");

  if (!owner || !repo) {
    return null;
  }

  const tags = toArray(item.tags)
    .map((tag) => {
      if (typeof tag === "string") return tag;
      return toText((tag as any)?.name);
    })
    .filter(Boolean);

  return {
    id,
    name: toText(item.name || item.model_name || repo),
    owner,
    repo,
    description: toText(item.description || item.readme || ""),
    downloads: toNumber(item.downloads ?? item.download_count),
    likes: toNumber(item.likes ?? item.like_count),
    license: toText(item.license),
    tags,
    model_url: `https://www.modelscope.cn/models/${id}`,
    has_gguf: false,
    updated_at: toText(item.updated_at || item.last_modified || ""),
    files: []
  };
}

async function publicFetch(
  url: string,
  timeoutMs = 15000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      method: "GET",
      headers: {
        "Accept": "application/json",
        "User-Agent": USER_AGENT
      },
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function searchPublicModels(
  baseUrl: string,
  page: number
): Promise<ModelItem[]> {
  const url = new URL("/openapi/v1/models", baseUrl);

  url.searchParams.set("search", "GGUF");
  url.searchParams.set("sort", "downloads");
  url.searchParams.set("page_size", "50");
  url.searchParams.set("page_number", String(page));

  // 匿名访客请求：不添加 Authorization，不携带用户 Cookie。
  const response = await publicFetch(url.toString());

  if (response.status === 401 || response.status === 403) {
    throw new Error(
      `ModelScope 匿名搜索接口拒绝访问：HTTP ${response.status}。未使用账号 Token。`
    );
  }

  if (!response.ok) {
    throw new Error(`ModelScope 搜索失败：HTTP ${response.status}`);
  }

  const json: any = await response.json();

  if (json?.success === false) {
    throw new Error(
      toText(json.message) || "ModelScope 返回了失败状态"
    );
  }

  const rawModels = toArray(json?.data?.models);

  return rawModels
    .map(normalizeModel)
    .filter((item): item is ModelItem => item !== null);
}

/**
 * 尝试读取公开仓库的文件列表。
 *
 * 说明：
 * 该路径属于公开仓库文件浏览接口的尝试性适配。
 * 魔搭接口返回结构或权限策略变化时，会抛出错误并由同步层记录。
 * 不会在失败时使用用户身份补发请求。
 */
export async function getPublicModelFiles(
  baseUrl: string,
  model: ModelItem
): Promise<ModelFile[]> {
  const url = new URL(
    `/api/v1/models/${encodeURIComponent(model.owner)}/${encodeURIComponent(model.repo)}/repo/files`,
    baseUrl
  );

  url.searchParams.set("Revision", "master");
  url.searchParams.set("Recursive", "true");

  const response = await publicFetch(url.toString());

  if (response.status === 401 || response.status === 403) {
    throw new Error(`文件列表匿名访问被拒绝：HTTP ${response.status}`);
  }

  if (!response.ok) {
    throw new Error(`读取文件列表失败：HTTP ${response.status}`);
  }

  const json: any = await response.json();

  const candidates = [
    json?.Data,
    json?.data?.Files,
    json?.data?.files,
    json?.data?.files?.Files,
    json?.files,
    json?.Files
  ];

  const rawFiles = candidates.find(Array.isArray) || [];

  return rawFiles
    .map((file: any) => {
      const filename = toText(
        file?.Name ||
        file?.name ||
        file?.Path ||
        file?.path ||
        file?.rfilename
      );

      if (!filename.toLowerCase().endsWith(".gguf")) {
        return null;
      }

      return {
        filename,
        size: toNumber(file?.Size ?? file?.size),
        download_url: `https://www.modelscope.cn/models/${model.id}/resolve/master/${filename}`
      };
    })
    .filter((file: ModelFile | null): file is ModelFile => file !== null);
}