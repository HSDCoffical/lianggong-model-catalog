CREATE TABLE IF NOT EXISTS models (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    owner TEXT NOT NULL,
    repo TEXT NOT NULL,
    description TEXT DEFAULT '',
    downloads INTEGER DEFAULT 0,
    likes INTEGER DEFAULT 0,
    license TEXT DEFAULT '',
    tags TEXT DEFAULT '[]',
    model_url TEXT NOT NULL,
    has_gguf INTEGER DEFAULT 0,
    updated_at TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    synced_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS model_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    model_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    size INTEGER DEFAULT 0,
    download_url TEXT DEFAULT '',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(model_id, filename)
);

CREATE INDEX IF NOT EXISTS idx_model_files_model
ON model_files(model_id);

CREATE TABLE IF NOT EXISTS model_stats_daily (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    model_id TEXT NOT NULL,
    downloads INTEGER DEFAULT 0,
    likes INTEGER DEFAULT 0,
    stat_date TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(model_id, stat_date)
);

CREATE INDEX IF NOT EXISTS idx_stats_date
ON model_stats_daily(stat_date);

CREATE TABLE IF NOT EXISTS weekly_hot (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    model_id TEXT NOT NULL,
    week_start TEXT NOT NULL,
    weekly_downloads INTEGER DEFAULT 0,
    weekly_likes INTEGER DEFAULT 0,
    score REAL DEFAULT 0,
    rank INTEGER DEFAULT 0,
    reason TEXT DEFAULT '',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(model_id, week_start)
);

CREATE INDEX IF NOT EXISTS idx_weekly_rank
ON weekly_hot(week_start, rank);

CREATE TABLE IF NOT EXISTS sync_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    status TEXT NOT NULL,
    message TEXT DEFAULT '',
    scanned INTEGER DEFAULT 0,
    saved INTEGER DEFAULT 0,
    failed INTEGER DEFAULT 0,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
);