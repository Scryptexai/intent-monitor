import 'dotenv/config';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');

const num = (v, d) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);

/** Stable identity for this machine — used to claim hops and namespace agents. */
export const NODE_ID = process.env.NODE_ID || os.hostname() || 'local';

/**
 * Hermes config home(s). A single install exports one HERMES_HOME; a machine
 * hosting several config sets (or mounts of other nodes' homes) sets
 * HERMES_HOMES as a comma-separated list. Discovery reads every root, so the
 * monitor is not tied to one directory or one machine's layout.
 */
export const HERMES_HOME = process.env.HERMES_HOME || path.join(os.homedir() || process.env.HOME || '/home/dev', '.hermes');
export function hermesRoots() {
  const multi = String(process.env.HERMES_HOMES || '').split(',').map(s => s.trim()).filter(Boolean);
  return [...new Set(multi.length ? multi : [HERMES_HOME])];
}

/**
 * Stable, readable tag for a config root — used only to disambiguate agent IDs
 * when two roots contain a profile of the same name. Home-relative and
 * slugified so it stays short and filesystem-neutral.
 */
export function rootSlug(root) {
  const home = os.homedir() || process.env.HOME || '';
  const rel = home && root.startsWith(home) ? root.slice(home.length) : root;
  return rel.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'root';
}

/**
 * Hermes bakes the gateway host/port into the env var name it exports, e.g.
 * HERMES_CUSTOM_127_0_0_1_20128_API_KEY. Hardcoding that one name tied the
 * monitor to a single machine, so discover whichever variant is present and
 * let the generic HERMES_GATEWAY_API_KEY win when set.
 */
export function hermesGatewayEnvKey() {
  if (process.env.HERMES_GATEWAY_API_KEY) return process.env.HERMES_GATEWAY_API_KEY;
  const name = Object.keys(process.env).find(k => /^HERMES_CUSTOM_.+_API_KEY$/.test(k) && process.env[k]);
  return name ? process.env[name] : '';
}

export const config = {
  port: num(process.env.DASHBOARD_PORT, 3001),
  host: process.env.DASHBOARD_HOST || '0.0.0.0',
  nodeId: NODE_ID,
  dbPath: process.env.DATABASE_PATH || path.join(ROOT, 'data', 'intent.db'),
  telegram: {
    token: process.env.TELEGRAM_BOT_TOKEN || '',
    allowedUserId: process.env.TELEGRAM_ALLOWED_USER_ID || '',
  },
  circuitBreaker: {
    threshold: num(process.env.CIRCUIT_BREAKER_THRESHOLD, 0.8),
    failRatio: num(process.env.CIRCUIT_BREAKER_FAIL_RATIO, 0.5),
    window: num(process.env.CIRCUIT_BREAKER_WINDOW, 10),
    cooldown: num(process.env.CIRCUIT_BREAKER_COOLDOWN, 120),
    maxRetries: num(process.env.MAX_RETRIES, 3),
    backoffMultiplier: num(process.env.BACKOFF_MULTIPLIER, 2),
    backoffMax: num(process.env.BACKOFF_MAX, 1800),
  },
  queue: {
    concurrency: num(process.env.QUEUE_CONCURRENCY, 5),
    timeout: num(process.env.QUEUE_TIMEOUT, 120000),
    leaseTimeout: num(process.env.HOP_LEASE_TIMEOUT_MS, 300000),
  },
  logLevel: process.env.LOG_LEVEL || 'info',
  envKeys: {
    openai: process.env.OPENAI_API_KEY || '',
    anthropic: process.env.ANTHROPIC_API_KEY || '',
    qwen: process.env.QWEN_API_KEY || '',
    gemini: process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY || '',
    grok: process.env.GROK_API_KEY || process.env.XAI_API_KEY || '',
    hermes: hermesGatewayEnvKey(),
    custom: hermesGatewayEnvKey(),
  },
};

export function log(level, ...args) {
  const order = { debug: 0, info: 1, warn: 2, error: 3 };
  if (order[level] >= (order[config.logLevel] ?? 1)) {
    console[level === 'debug' ? 'log' : level](`[${new Date().toISOString()}] [${level.toUpperCase()}]`, ...args);
  }
}
