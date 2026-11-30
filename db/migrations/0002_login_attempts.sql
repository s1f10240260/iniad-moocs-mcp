CREATE TABLE IF NOT EXISTS login_attempts (
    key       TEXT PRIMARY KEY,
    count     INTEGER NOT NULL,
    reset_at  INTEGER NOT NULL
);
