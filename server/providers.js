import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { ROOT, config, log } from './config.js';
import { emit } from './events.js';
import { hermesProviderConfig, hermesGatewayApiKey, hermesLocalGatewayUrl } from './hermesConfig.js';

const registryFile = path.join(ROOT, 'agents', 'shared', 'providers.yaml');
export const PROVIDERS = YAML.parse(fs.readFileSync(registryFile, 'utf8')).providers;

/**
 * Register the local Hermes gateway as a first-class provider.
 *
 * Why this exists: the roster adopted from the company registry stores
 * provider = 'hermes' (company.js), and routes/runtime branch on
 * PROVIDERS[provider]?.keyless — but nothing ever created that entry. The
 * result was a provider id with no baseUrl (every registry agent unable to
 * call anything) and a keyless-live path that could never be reached.
 *
 * The gateway is local and normally needs no credential, so it is registered
 * keyless: `auto` mode can go live on a health check instead of silently
 * falling back to simulation. A key is still used when one is available.
 */
export function registerHermesProvider() {
  let cfg = { model: '', baseUrl: '', apiMode: 'chat_completions' };
  try { cfg = hermesProviderConfig(); } catch { /* hermes CLI absent — stay unregistered */ }
  const baseUrl = cfg.baseUrl || hermesLocalGatewayUrl() || process.env.HERMES_GATEWAY_URL || '';
  if (!baseUrl) return null;
  const apiKey = hermesGatewayApiKey() || cfg.apiKey || '';
  PROVIDERS.hermes = {
    label: 'Hermes local gateway',
    baseUrl,
    auth: 'bearer',
    keyless: true,
    envKey: 'HERMES_GATEWAY_API_KEY',
    apiKey,
    apiMode: cfg.apiMode || 'chat_completions',
    models: cfg.model ? [{ id: cfg.model, kind: 'llm' }] : [],
  };
  log('info', `Provider "hermes" registered → ${baseUrl} (key: ${apiKey ? 'yes' : 'none, keyless'})`);
  return PROVIDERS.hermes;
}

registerHermesProvider();

/** Providers that need no API key to be considered live (local gateways). */
export const isKeyless = (provider) => !!PROVIDERS[provider]?.keyless;

/** Effective API key for a provider: agent-level key > env key > provider config. */
export function resolveKey(provider, agentKey = '') {
  if (agentKey) return agentKey;
  if (provider === 'custom' || provider === 'hermes') {
    const p = PROVIDERS[provider];
    if (p?.apiKey) return p.apiKey;
    try { return hermesProviderConfig().apiKey || config.envKeys[provider] || ''; } catch { /* fall through */ }
  }
  // Check dynamically registered provider config (e.g., hermes gateway)
  const p = PROVIDERS[provider];
  if (p?.apiKey) return p.apiKey;
  return config.envKeys[provider] || '';
}

export function resolveBaseUrl(provider, agentBaseUrl = '') {
  if (agentBaseUrl) return agentBaseUrl;
  const registered = PROVIDERS[provider]?.baseUrl;
  if (registered) return registered;
  if (provider === 'custom' || provider === 'hermes') {
    try { return hermesProviderConfig().baseUrl || ''; } catch { return ''; }
  }
  return '';
}

export function authHeaders(provider, apiKey) {
  const auth = PROVIDERS[provider]?.auth || 'bearer';
  if (auth === 'anthropic') {
    return { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
  }
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

// ── Endpoint health (for keyless gateways like Hermes local) ───────────────
const healthCache = new Map(); // baseUrl → { ok, at }
export async function endpointHealthy(baseUrl) {
  if (!baseUrl) return false;
  const c = healthCache.get(baseUrl);
  if (c && Date.now() - c.at < 30000) return c.ok;
  let ok = false;
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/models`, { signal: AbortSignal.timeout(4000) });
    ok = res.status < 500;
  } catch { ok = false; }
  healthCache.set(baseUrl, { ok, at: Date.now() });
  return ok;
}

/** Sync peek at the last cached health result (null = never checked). */
export function healthPeek(baseUrl) {
  const c = healthCache.get(baseUrl);
  return c ? c.ok : null;
}

// ── Rate limit tracking (from response headers) ─────────────────────────────

/** provider → { limit, remaining, resetAt, updatedAt } */
export const rateLimits = {};

const HDR = {
  limit: ['x-ratelimit-limit-requests', 'x-ratelimit-limit', 'anthropic-ratelimit-requests-limit'],
  remaining: ['x-ratelimit-remaining-requests', 'x-ratelimit-remaining', 'anthropic-ratelimit-requests-remaining'],
  reset: ['x-ratelimit-reset-requests', 'x-ratelimit-reset', 'anthropic-ratelimit-requests-reset'],
};

const pick = (headers, names) => {
  for (const n of names) { const v = headers.get(n); if (v !== null) return v; }
  return null;
};

export function trackRateLimit(provider, headers, agentId = null) {
  const limit = Number(pick(headers, HDR.limit));
  const remaining = Number(pick(headers, HDR.remaining));
  if (!Number.isFinite(limit) || !Number.isFinite(remaining)) return;
  const resetRaw = pick(headers, HDR.reset);
  let resetAt = null;
  if (resetRaw) {
    const asNum = Number(resetRaw);
    if (Number.isFinite(asNum)) resetAt = new Date(asNum > 1e12 ? asNum : Date.now() + asNum * 1000).toISOString();
    else { const d = new Date(resetRaw); if (!Number.isNaN(d.getTime())) resetAt = d.toISOString(); }
  }
  setRateLimit(provider, { limit, remaining, resetAt }, agentId);
}

export function setRateLimit(provider, { limit, remaining, resetAt }, agentId = null) {
  rateLimits[provider] = { limit, remaining, resetAt, updatedAt: new Date().toISOString() };
  const usedRatio = limit > 0 ? (limit - remaining) / limit : 0;
  if (usedRatio >= config.circuitBreaker.threshold) {
    emit('api_limit_warning', {
      agentId, provider, remaining, limit,
      resetTime: resetAt,
      threshold: Math.round(limit * (1 - config.circuitBreaker.threshold)),
    });
  }
}

// ── Model discovery ──────────────────────────────────────────────────────────

/**
 * List models for a provider. Live fetch from /v1/models when a key exists,
 * fallback to the curated static catalog. Optional kind filter.
 */
export async function listModels(provider, { apiKey = '', baseUrl = '', kind = null } = {}) {
  const p = PROVIDERS[provider];
  if (!p) throw Object.assign(new Error(`Unknown provider: ${provider}`), { status: 404 });
  const key = resolveKey(provider, apiKey);
  const url = resolveBaseUrl(provider, baseUrl);
  let models = (p.models || []).map(m => ({ ...m, source: 'catalog' }));

  if ((key || p.keyless) && url) {
    try {
      const res = await fetch(`${url.replace(/\/$/, '')}/models`, {
        headers: authHeaders(provider, key),
        signal: AbortSignal.timeout(8000),
      });
      trackRateLimit(provider, res.headers);
      if (res.ok) {
        const body = await res.json();
        const list = Array.isArray(body.data) ? body.data : (Array.isArray(body.models) ? body.models : []);
        if (list.length) {
          models = list.map(m => ({ id: m.id || m.name, kind: guessKind(m.id || m.name || ''), source: 'live' }));
        }
      }
    } catch { /* network failure → keep catalog */ }
  }
  if (kind) models = models.filter(m => m.kind === kind);
  return models;
}

function guessKind(id) {
  const s = id.toLowerCase();
  if (/embed/.test(s)) return 'embedding';
  if (/tts|audio|speech/.test(s)) return 'tts';
  if (/dall-e|image|imagen|flux/.test(s)) return 'image';
  if (/whisper/.test(s)) return 'stt';
  if (/search/.test(s)) return 'web_search';
  return 'llm';
}

// ── Connection testing ───────────────────────────────────────────────────────

export async function testConnection({ provider, modelName, baseUrl, apiKey }) {
  const started = Date.now();
  const key = resolveKey(provider, apiKey);
  const url = resolveBaseUrl(provider, baseUrl);
  const result = {
    provider, model: modelName, baseUrl: url,
    checks: { baseUrlReachable: false, apiKeyValid: false, modelAvailable: false },
    sample: null, latencyMs: null, simulated: false, ok: false, message: '',
  };

  if (!url) { result.message = 'No Base URL configured.'; return result; }

  if (!key && !PROVIDERS[provider]?.keyless) {
    result.simulated = true;
    result.ok = true;
    result.checks = { baseUrlReachable: true, apiKeyValid: false, modelAvailable: true };
    result.message = 'No API key configured — agent runs in SIMULATION mode. Add a key to go live.';
    result.sample = '[simulated] pong';
    result.latencyMs = Date.now() - started;
    return result;
  }

  // 1) reachability + key validity via /models
  try {
    const res = await fetch(`${url.replace(/\/$/, '')}/models`, {
      headers: authHeaders(provider, key),
      signal: AbortSignal.timeout(10000),
    });
    trackRateLimit(provider, res.headers);
    result.checks.baseUrlReachable = true;
    if (res.status === 401 || res.status === 403) {
      result.message = `API key rejected (HTTP ${res.status}).`;
      return result;
    }
    result.checks.apiKeyValid = true;
    if (res.ok) {
      const body = await res.json().catch(() => ({}));
      const list = Array.isArray(body.data) ? body.data : [];
      result.checks.modelAvailable = list.some(m => m.id === modelName) || list.length === 0;
    } else {
      result.checks.modelAvailable = true; // endpoint may not support /models
    }
  } catch (e) {
    result.message = `Base URL unreachable: ${e.message}`;
    return result;
  }

  // 2) tiny completion round-trip
  try {
    const sample = await tinyCompletion({ provider, modelName, baseUrl: url, apiKey: key });
    result.sample = sample.text;
    result.checks.modelAvailable = true;
    result.ok = true;
    result.message = 'Connection OK — live response received.';
  } catch (e) {
    result.message = `Model call failed: ${e.message}`;
    result.ok = result.checks.apiKeyValid && result.checks.baseUrlReachable;
  }
  result.latencyMs = Date.now() - started;
  return result;
}

async function tinyCompletion({ provider, modelName, baseUrl, apiKey }) {
  const base = baseUrl.replace(/\/$/, '');
  if (PROVIDERS[provider]?.auth === 'anthropic') {
    const res = await fetch(`${base}/messages`, {
      method: 'POST',
      headers: { ...authHeaders(provider, apiKey), 'content-type': 'application/json' },
      body: JSON.stringify({ model: modelName, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with the single word: pong' }] }),
      signal: AbortSignal.timeout(15000),
    });
    trackRateLimit(provider, res.headers);
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const body = await res.json();
    return { text: body.content?.[0]?.text ?? '' };
  }
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { ...authHeaders(provider, apiKey), 'content-type': 'application/json' },
    body: JSON.stringify({ model: modelName, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with the single word: pong' }] }),
    signal: AbortSignal.timeout(15000),
  });
  trackRateLimit(provider, res.headers);
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  return { text: body.choices?.[0]?.message?.content ?? '' };
}
