import express from 'express';
import { db, getSetting, setSetting } from './db.js';
import { config } from './config.js';
import { listAgents, getAgent, updateAgentConfig, setAgentStatus } from './agents.js';
import { PROVIDERS, listModels, testConnection, rateLimits, resolveKey, resolveBaseUrl, healthPeek, endpointHealthy } from './providers.js';
import { allBreakers } from './circuitBreaker.js';
import {
  startThread, listThreads, getThread, agentThread,
  queueDepth, queueItems, retryHop, retryAgent, skipHop, resumeAgent, enqueue,
} from './orchestrator.js';
import { telegramStatus, configureTelegram } from './telegram.js';
import { recentEvents, emit } from './events.js';
import { syncCompany, companyOverview, companyState, testGateway, companyDoc, COMPANY } from './company.js';

export const router = express.Router();

const maskKey = (k) => (k ? `${k.slice(0, 4)}••••${k.slice(-4)}` : '');

const lastDelegationsStmt = () => db.prepare('SELECT to_agent FROM hops WHERE from_agent = ? ORDER BY created_at DESC LIMIT 8');

function effectiveEngine(a) {
  const mode = getSetting('runtime_mode', 'auto');
  if (mode === 'sim') return 'sim';
  const key = resolveKey(a.model.provider, a.model.apiKey);
  if (key) return 'live';
  const p = PROVIDERS[a.model.provider];
  if (p?.keyless) {
    const h = healthPeek(resolveBaseUrl(a.model.provider, a.model.baseUrl));
    if (h === true) return 'live';
    if (h === false) return mode === 'live' ? 'live (gateway offline!)' : 'sim (gateway offline)';
    return mode === 'live' ? 'live' : 'auto';
  }
  return mode === 'live' ? 'live (no key!)' : 'sim';
}

function publicAgent(a) {
  const delegs = [...new Set(lastDelegationsStmt().all(a.agentId).map(r => r.to_agent))].slice(0, 5);
  const engine = effectiveEngine(a);
  return {
    ...a,
    model: { ...a.model, apiKey: maskKey(a.model.apiKey), apiKeySet: !!resolveKey(a.model.provider, a.model.apiKey) },
    queueDepth: queueDepth(a.agentId),
    engine,
    simulated: engine.startsWith('sim'),
    lastDelegations: delegs,
  };
}

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch(e => {
  res.status(e.status || 500).json({ error: e.message });
});

// ── Agents ───────────────────────────────────────────────────────────────────

router.get('/api/agents', wrap((req, res) => res.json(listAgents().map(publicAgent))));

router.get('/api/agents/:id', wrap((req, res) => {
  const a = getAgent(req.params.id);
  if (!a) return res.status(404).json({ error: 'Agent not found' });
  res.json(publicAgent(a));
}));

router.put('/api/agents/:id/model', wrap((req, res) => {
  const { modelName, temperature, maxTokens } = req.body;
  const a = updateAgentConfig(req.params.id, { modelName, temperature, maxTokens });
  res.json(publicAgent(a));
}));

router.put('/api/agents/:id/provider', wrap((req, res) => {
  const { provider, baseUrl, apiKey, modelName } = req.body;
  if (provider && !PROVIDERS[provider]) return res.status(400).json({ error: `Unknown provider "${provider}"` });
  const patch = { provider, modelName };
  if (baseUrl !== undefined) patch.baseUrl = baseUrl;
  if (apiKey !== undefined && !/^.{2,4}••••/.test(apiKey)) patch.apiKey = apiKey; // ignore masked round-trips
  const a = updateAgentConfig(req.params.id, patch);
  res.json(publicAgent(a));
}));

router.put('/api/agents/:id/config', wrap((req, res) => {
  const { systemPrompt, name, injectError } = req.body;
  const a = updateAgentConfig(req.params.id, { systemPrompt, name, injectError });
  res.json(publicAgent(a));
}));

router.post('/api/agents/:id/test', wrap(async (req, res) => {
  const a = getAgent(req.params.id);
  if (!a) return res.status(404).json({ error: 'Agent not found' });
  const result = await testConnection({
    provider: req.body?.provider || a.model.provider,
    modelName: req.body?.modelName || a.model.modelName,
    baseUrl: req.body?.baseUrl !== undefined ? req.body.baseUrl : a.model.baseUrl,
    apiKey: req.body?.apiKey && !/^.{2,4}••••/.test(req.body.apiKey) ? req.body.apiKey : a.model.apiKey,
  });
  res.json(result);
}));

router.get('/api/agents/:id/thread', wrap((req, res) => res.json(agentThread(req.params.id))));
router.get('/api/agents/:id/queue', wrap((req, res) => res.json({ agentId: req.params.id, depth: queueDepth(req.params.id), items: queueItems(req.params.id) })));
router.post('/api/agents/:id/retry', wrap((req, res) => res.json(retryAgent(req.params.id))));

// Per-agent log: persisted events involving this agent + recent hops
router.get('/api/agents/:id/logs', wrap((req, res) => {
  const id = req.params.id;
  const events = db.prepare('SELECT event, data, ts FROM events WHERE data LIKE ? ORDER BY id DESC LIMIT 80')
    .all(`%"${id}"%`)
    .map(r => ({ event: r.event, data: JSON.parse(r.data), timestamp: r.ts }));
  res.json({ agentId: id, events });
}));

// ── Runtime execution mode ───────────────────────────────────────────────────

router.get('/api/mode', wrap(async (req, res) => {
  const mode = getSetting('runtime_mode', 'auto');
  // opportunistically refresh gateway health so the UI reflects reality
  const gw = PROVIDERS.hermes;
  if (gw?.baseUrl) endpointHealthy(gw.baseUrl).catch(() => {});
  res.json({ mode, modes: ['auto', 'live', 'sim'] });
}));

router.post('/api/mode', wrap((req, res) => {
  const { mode } = req.body || {};
  if (!['auto', 'live', 'sim'].includes(mode)) return res.status(400).json({ error: 'mode harus auto|live|sim' });
  setSetting('runtime_mode', mode);
  emit('mode_change', { mode, timestamp: new Date().toISOString() });
  res.json({ mode });
}));

router.post('/api/agents/:id/pause', wrap((req, res) => {
  updateAgentConfig(req.params.id, { paused: true });
  setAgentStatus(req.params.id, 'paused');
  res.json(publicAgent(getAgent(req.params.id)));
}));

router.post('/api/agents/:id/resume', wrap((req, res) => {
  updateAgentConfig(req.params.id, { paused: false });
  resumeAgent(req.params.id);
  res.json(publicAgent(getAgent(req.params.id)));
}));

// ── Threads / delegation audit ───────────────────────────────────────────────

router.get('/api/threads', wrap((req, res) => res.json(listThreads())));
router.get('/api/threads/:id', wrap((req, res) => {
  const t = getThread(req.params.id);
  if (!t) return res.status(404).json({ error: 'Thread not found' });
  res.json(t);
}));
router.post('/api/hops/:id/retry', wrap((req, res) => res.json(retryHop(req.params.id))));
router.post('/api/hops/:id/skip', wrap((req, res) => res.json(skipHop(req.params.id))));

// ── Messages (dashboard simulator — same path a Telegram message takes) ─────

router.post('/api/messages', wrap((req, res) => {
  const { message } = req.body;
  if (!message?.trim()) return res.status(400).json({ error: 'message is required' });
  res.json(startThread({ message: message.trim(), source: 'dashboard' }));
}));

// ── Providers & models ───────────────────────────────────────────────────────

router.get('/api/providers', wrap((req, res) => {
  res.json(Object.entries(PROVIDERS).map(([id, p]) => ({
    id, label: p.label, baseUrl: p.baseUrl, auth: p.auth,
    envKeySet: !!config.envKeys[id],
  })));
}));

router.get('/v1/models', wrap(async (req, res) => {
  const { provider, kind, baseUrl, apiKey } = req.query;
  if (provider) {
    return res.json({ object: 'list', provider, data: await listModels(provider, { kind, baseUrl, apiKey }) });
  }
  const all = [];
  for (const p of Object.keys(PROVIDERS)) {
    const models = await listModels(p, { kind }).catch(() => []);
    all.push(...models.map(m => ({ ...m, provider: p })));
  }
  res.json({ object: 'list', data: all });
}));

// ── Metrics ──────────────────────────────────────────────────────────────────

router.get('/api/metrics', wrap((req, res) => {
  const agents = listAgents();
  const statusCounts = {};
  for (const a of agents) statusCounts[a.status] = (statusCounts[a.status] || 0) + 1;
  const threads = db.prepare("SELECT status, COUNT(*) c FROM threads GROUP BY status").all();
  const tokens = db.prepare('SELECT SUM(tokens_used) t, SUM(api_calls) c, SUM(errors) e FROM agents').get();
  const hourly = db.prepare(`
    SELECT substr(created_at, 1, 13) hour, COUNT(*) hops, SUM(tokens) tokens
    FROM hops WHERE created_at > datetime('now', '-24 hours') GROUP BY hour ORDER BY hour
  `).all();
  res.json({
    agents: agents.map(a => ({
      agentId: a.agentId, name: a.name, status: a.status, provider: a.model.provider,
      model: a.model.modelName, queueDepth: queueDepth(a.agentId),
      tokensUsed: a.metrics.tokensUsed, apiCalls: a.metrics.apiCalls, errors: a.metrics.errors,
      lastActive: a.metrics.lastActive, currentTask: a.currentTask,
    })),
    statusCounts,
    threads: Object.fromEntries(threads.map(r => [r.status, r.c])),
    totals: { tokensUsed: tokens.t || 0, apiCalls: tokens.c || 0, errors: tokens.e || 0 },
    rateLimits,
    circuitBreakers: allBreakers(),
    hourly,
    telegram: telegramStatus(),
    config: {
      circuitBreakerThreshold: config.circuitBreaker.threshold,
      cooldown: config.circuitBreaker.cooldown,
      maxRetries: config.circuitBreaker.maxRetries,
    },
  });
}));

router.get('/api/events', wrap((req, res) => res.json(recentEvents(Number(req.query.limit) || 100))));

// ── Intent Company OS (github.com/Scryptexai/intent-company @ master) ───────

router.get('/api/company', wrap((req, res) => res.json(companyOverview())));
router.post('/api/company/sync', wrap(async (req, res) => {
  const adopt = req.body?.adopt !== false;
  res.json(await syncCompany({ adopt }));
}));
router.get('/api/company/state', wrap((req, res) => res.json(companyState())));
router.get('/api/company/gateway', wrap(async (req, res) => res.json(await testGateway())));
router.get('/api/company/doc', wrap((req, res) => {
  const doc = companyDoc();
  if (!doc) return res.status(404).json({ error: 'Doc belum di-sync. Jalankan POST /api/company/sync dulu.' });
  res.type('text/markdown').send(doc);
}));

// ── Telegram config ──────────────────────────────────────────────────────────

router.get('/api/telegram', wrap((req, res) => res.json(telegramStatus())));
router.post('/api/telegram', wrap(async (req, res) => res.json(await configureTelegram(req.body))));
