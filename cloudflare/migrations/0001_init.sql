-- Initial D1 schema for Plip Cloudflare Workers deployment.
-- Apply locally:  pnpm dlx wrangler d1 migrations apply plip-control-db --local --config cloudflare/wrangler.jsonc
-- Apply remotely: pnpm dlx wrangler d1 migrations apply plip-control-db --remote --config cloudflare/wrangler.jsonc

CREATE TABLE IF NOT EXISTS releases (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS identities (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_identities_provider ON identities(provider);

CREATE TABLE IF NOT EXISTS oauth_attempts (
  poll_token TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  state TEXT NOT NULL UNIQUE,
  nonce TEXT NOT NULL,
  verifier TEXT NOT NULL,
  result_json TEXT,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_attempts_expires ON oauth_attempts(expires_at);

CREATE TABLE IF NOT EXISTS model_accounts (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  sealed_b64 TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (kind, id)
);

CREATE INDEX IF NOT EXISTS idx_model_accounts_expires ON model_accounts(expires_at);

CREATE TABLE IF NOT EXISTS model_pending_signins (
  state TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_model_pending_expires ON model_pending_signins(expires_at);
