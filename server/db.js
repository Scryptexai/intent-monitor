import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

export const db = new DatabaseSync(config.dbPath);

db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    emoji TEXT DEFAULT '🤖',
    parent_id TEXT,
    sub_agents TEXT DEFAULT '[]',
    provider TEXT DEFAULT 'openai',
    model_name TEXT DEFAULT 'gpt-4o',
    base_url TEXT DEFAULT '',
    api_key TEXT DEFAULT '',
    temperature REAL DEFAULT 0.7,
    max_tokens INTEGER DEFAULT 4096,
    system_prompt TEXT DEFAULT '',
    status TEXT DEFAULT 'idle',
    current_task TEXT,
    paused INTEGER DEFAULT 0,
    inject_error INTEGER DEFAULT 0,
    tokens_used INTEGER DEFAULT 0,
    api_calls INTEGER DEFAULT 0,
    errors INTEGER DEFAULT 0,
    last_active TEXT
  );

  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    title TEXT,
    source TEXT DEFAULT 'dashboard',
    chat_id TEXT,
    status TEXT DEFAULT 'running',
    final_reply TEXT,
    created_at TEXT,
    updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS hops (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    parent_hop_id TEXT,
    seq INTEGER,
    from_agent TEXT,
    to_agent TEXT,
    original_message TEXT,
    reconstructed_message TEXT,
    response TEXT,
    context TEXT DEFAULT '{}',
    status TEXT DEFAULT 'queued',
    error TEXT,
    stack TEXT,
    recoverable INTEGER DEFAULT 0,
    attempts INTEGER DEFAULT 0,
    tokens INTEGER DEFAULT 0,
    tool_calls TEXT DEFAULT '[]',
    created_at TEXT,
    started_at TEXT,
    finished_at TEXT
  );

  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event TEXT NOT NULL,
    data TEXT NOT NULL,
    ts TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_hops_thread ON hops(thread_id, seq);
  CREATE INDEX IF NOT EXISTS idx_hops_agent ON hops(to_agent);
  CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
`);

// Lightweight migrations (idempotent)
for (const sql of [
  "ALTER TABLE agents ADD COLUMN model_alias TEXT DEFAULT ''",
  "ALTER TABLE hops ADD COLUMN engine TEXT DEFAULT ''",
  "ALTER TABLE agents ADD COLUMN context_json TEXT DEFAULT '{}'",
  "ALTER TABLE agents ADD COLUMN source TEXT DEFAULT 'local'",
  "ALTER TABLE agents ADD COLUMN dashboard_override INTEGER DEFAULT 0",
  "ALTER TABLE agents ADD COLUMN operational INTEGER DEFAULT 1",
  "ALTER TABLE agents ADD COLUMN validation_json TEXT DEFAULT '{}'",
  // Durable queue: the hops table is the source of truth for "what runs next",
  // so a restart can rebuild the in-memory queues instead of stranding work.
  "ALTER TABLE hops ADD COLUMN phase TEXT DEFAULT ''",
  "ALTER TABLE hops ADD COLUMN claimed_by TEXT DEFAULT ''",
  "ALTER TABLE hops ADD COLUMN lease_at TEXT",
  // Multi-machine: which node owns/executes this agent ('' = this node).
  "ALTER TABLE agents ADD COLUMN node_id TEXT DEFAULT ''",
]) {
  try { db.exec(sql); } catch { /* column exists */ }
}

db.exec(`CREATE INDEX IF NOT EXISTS idx_hops_recovery ON hops(status, to_agent)`);

export const getSetting = (key, fallback = null) => {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
};

export const setSetting = (key, value) => {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
};

// RUNTIME_MODE is documented in .env.example but every reader takes the mode
// from the settings table, so the variable had no effect. Seed it once so a
// fresh install honours the env; later dashboard changes still win and persist.
if (['auto', 'live', 'sim'].includes(process.env.RUNTIME_MODE) && getSetting('runtime_mode') === null) {
  setSetting('runtime_mode', process.env.RUNTIME_MODE);
}
