CREATE TABLE IF NOT EXISTS toge_admin_sessions (
  signature_hash char(64) PRIMARY KEY,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS toge_admin_sessions_expiry ON toge_admin_sessions (expires_at);
