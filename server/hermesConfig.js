import { execFileSync } from 'node:child_process';
import YAML from 'yaml';
import { hermesGatewayEnvKey } from './config.js';

const REDACTED_KEY_RE = /(api[_-]?key|key|token|secret|password)/i;
const configCache = new Map();

function readHermesConfig(section) {
  const cached = configCache.get(section);
  if (cached && Date.now() - cached.at < 30000) return cached.value;
  let value = null;
  try {
    const out = execFileSync('hermes', ['config', 'get', section], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    value = YAML.parse(out) || null;
  } catch {
    value = null;
  }
  configCache.set(section, { at: Date.now(), value });
  return value;
}

export function hermesModelConfig() {
  const model = readHermesConfig('model');
  if (!model || typeof model !== 'object') return {};
  return model;
}

export function hermesFallbackProviders() {
  const value = readHermesConfig('fallback_providers');
  return Array.isArray(value) ? value.filter(x => x && typeof x === 'object') : [];
}

export function hermesProviderConfig() {
  const model = hermesModelConfig();
  return {
    provider: model.provider || 'custom',
    model: model.default || model.model || '',
    baseUrl: model.base_url || model.baseUrl || '',
    apiKey: hermesGatewayEnvKey() || model.api_key || model.apiKey || '',
    apiMode: model.api_mode || model.apiMode || 'chat_completions',
  };
}

export function redactConfig(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(redactConfig);
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => {
    if (REDACTED_KEY_RE.test(String(k))) return [k, v ? '[configured]' : ''];
    return [k, redactConfig(v)];
  }));
}

export function hermesLocalGatewayUrl() {
  const cfg = hermesProviderConfig();
  return cfg.baseUrl || process.env.HERMES_GATEWAY_URL || '';
}

export function hermesGatewayApiKey() {
  // Hermes exports a host/port-specific var name (HERMES_CUSTOM_<host>_<port>_API_KEY);
  // resolve whichever is present rather than binding to one machine.
  return hermesGatewayEnvKey();
}
