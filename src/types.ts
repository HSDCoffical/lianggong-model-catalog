export interface Env {
  DB: D1Database;
  CORS_ORIGIN: string;
  MODELSCOPE_BASE_URL: string;
}

export interface ModelItem {
  id: string;
  name: string;
  owner: string;
  repo: string;
  description: string;
  downloads: number;
  likes: number;
  license: string;
  tags: string[];
  model_url: string;
  has_gguf: boolean;
  updated_at: string;
  files: ModelFile[];
}

export interface ModelFile {
  filename: string;
  size: number;
  download_url: string;
}

export interface SyncResult {
  scanned: number;
  saved: number;
  failed: number;
  message: string;
}