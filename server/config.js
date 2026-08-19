import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');

const num = (v, d) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);

export const config = {
  port: num(process.env.DASHBOARD_PORT, 3001),
  dbPath: process.env.DATABASE_PATH || path.join(ROOT, 'data', 'intent.db'),
  telegram: {
    token: process.env.TELEGRAM_BOT_TOKEN || '',
    allowedUserId: process.env.TELEGRAM_ALLOWED_USER_ID || '',
  },
  circuitBreaker: {
    threshold: num(process.env.CIRCUIT_BREAKER_THRESHOLD, 0.8),
    cooldown: num(process.env.CIRCUIT_BREAKER_COOLDOWN, 120),
    maxRetries: num(process.env.MAX_RETRIES, 3),
    backoffMultiplier: num(process.env.BACKOFF_MULTIPLIER, 2),
    backoffMax: num(process.env.BACKOFF_MAX, 1800),
  },
  queue: {
    concurrency: num(process.env.QUEUE_CONCURRENCY, 5),
    timeout: num(process.env.QUEUE_TIMEOUT, 120000),
  },
  logLevel: process.env.LOG_LEVEL || 'info',
  envKeys: {
    openai: process.env.OPENAI_API_KEY || '',
    anthropic: process.env.ANTHROPIC_API_KEY || '',
    qwen: process.env.QWEN_API_KEY || '',
    gemini: process.env.GOOGLE_API_KEY || '',
    grok: process.env.GROK_API_KEY || '',
    hermes: process.env.HERMES_GATEWAY_API_KEY || '',
    custom: '',
  },
};

export function log(level, ...args) {
  const order = { debug: 0, info: 1, warn: 2, error: 3 };
  if (order[level] >= (order[config.logLevel] ?? 1)) {
    console[level === 'debug' ? 'log' : level](`[${new Date().toISOString()}] [${level.toUpperCase()}]`, ...args);
  }
}
