import { config } from './config.js';
import { emit } from './events.js';
import { rateLimits } from './providers.js';

/**
 * Circuit breaker per provider — traffic-light system.
 *   CLOSED    → normal traffic
 *   OPEN      → provider blocked (failures or quota exhaustion), cooldown running
 *   HALF_OPEN → one probe request allowed after cooldown
 */
const breakers = {}; // provider → { state, failures, successes, openedAt, lastError }

// Configurable (were hardcoded, which silently ignored CIRCUIT_BREAKER_* settings).
const WINDOW = config.circuitBreaker.window;        // rolling sample size
const FAIL_RATIO = config.circuitBreaker.failRatio; // open when this share of recent calls fail

function get(provider) {
  if (!breakers[provider]) {
    breakers[provider] = { state: 'closed', recent: [], openedAt: null, lastError: null };
  }
  return breakers[provider];
}

function transition(provider, state, reason) {
  const b = get(provider);
  if (b.state === state) return;
  b.state = state;
  b.openedAt = state === 'open' ? Date.now() : b.openedAt;
  emit('circuit_breaker', { provider, state, reason, timestamp: new Date().toISOString() });
}

export function canPass(provider) {
  const b = get(provider);
  if (b.state === 'closed') return true;
  if (b.state === 'open') {
    if (Date.now() - b.openedAt >= config.circuitBreaker.cooldown * 1000) {
      transition(provider, 'half-open', 'cooldown elapsed — probing');
      return true; // allow one probe
    }
    return false;
  }
  return true; // half-open: allow the probe
}

export function recordSuccess(provider) {
  const b = get(provider);
  b.recent.push(1);
  if (b.recent.length > WINDOW) b.recent.shift();
  if (b.state === 'half-open') transition(provider, 'closed', 'probe succeeded');
}

export function recordFailure(provider, error) {
  const b = get(provider);
  b.recent.push(0);
  if (b.recent.length > WINDOW) b.recent.shift();
  b.lastError = String(error?.message || error);

  const isRateLimit = error?.status === 429 || /rate.?limit/i.test(b.lastError);
  const failures = b.recent.filter(x => x === 0).length;
  const ratio = failures / b.recent.length;

  if (b.state === 'half-open') {
    transition(provider, 'open', 'probe failed');
  } else if (isRateLimit || (b.recent.length >= 4 && ratio >= FAIL_RATIO)) {
    transition(provider, 'open', isRateLimit ? 'rate limit hit' : `failure ratio ${(ratio * 100).toFixed(0)}%`);
  }
}

/** Quota-based opening: if headers show usage past the configured threshold. */
export function checkQuota(provider) {
  const rl = rateLimits[provider];
  if (!rl || !rl.limit) return;
  const used = (rl.limit - rl.remaining) / rl.limit;
  const b = get(provider);
  if (used >= config.circuitBreaker.threshold && b.state === 'closed') {
    transition(provider, 'open', `quota ${(used * 100).toFixed(0)}% ≥ threshold`);
  }
}

export function breakerState(provider) {
  const b = get(provider);
  return { state: b.state, lastError: b.lastError, openedAt: b.openedAt ? new Date(b.openedAt).toISOString() : null };
}

/** Manual operator override (e.g. dashboard Retry) — force a half-open probe. */
export function forceProbe(provider) {
  const b = get(provider);
  if (b.state === 'open') transition(provider, 'half-open', 'manual retry override');
}


export function allBreakers() {
  const out = {};
  for (const p of Object.keys(breakers)) out[p] = breakerState(p);
  return out;
}

export function backoffMs(attempt) {
  const { backoffMultiplier, backoffMax } = config.circuitBreaker;
  const base = Math.min(1000 * Math.pow(backoffMultiplier, attempt), backoffMax * 1000);
  return Math.round(base / 2 + Math.random() * base / 2); // jitter
}
