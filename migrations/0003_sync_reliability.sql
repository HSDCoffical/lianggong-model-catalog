
-- 同步进度表
CREATE TABLE IF NOT EXISTS sync_progress (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    page_number INTEGER NOT NULL DEFAULT 1,
    model_offset INTEGER NOT NULL DEFAULT 0,
    completed INTEGER NOT NULL DEFAULT 0,
    cycle_started_at TEXT,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

INSERT OR IGNORE INTO sync_progress (
    id,
    page_number,
    model_offset,
    completed
)
VALUES (1, 1, 0, 0);


-- 失败模型重试队列
CREATE TABLE IF NOT EXISTS sync_failures (
    model_id TEXT PRIMARY KEY,
    model_json TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 1,
    last_error TEXT DEFAULT '',
    next_retry_at INTEGER NOT NULL DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sync_failures_retry
ON sync_failures(next_retry_at);


-- 新版同步日志
-- 不修改原有 sync_logs，保留历史数据
CREATE TABLE IF NOT EXISTS sync_logs_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL,
    status TEXT NOT NULL,
    scanned INTEGER NOT NULL DEFAULT 0,
    imported INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    message TEXT DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_sync_logs_v2_created
ON sync_logs_v2(id DESC);
