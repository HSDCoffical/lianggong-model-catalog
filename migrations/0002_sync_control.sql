
CREATE TABLE IF NOT EXISTS sync_control (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    locked_until INTEGER NOT NULL DEFAULT 0,
    next_allowed_at INTEGER NOT NULL DEFAULT 0,
    last_triggered_at INTEGER,
    trigger_source TEXT DEFAULT ''
);

INSERT OR IGNORE INTO sync_control (
    id,
    locked_until,
    next_allowed_at,
    last_triggered_at,
    trigger_source
)
VALUES (1, 0, 0, NULL, '');
