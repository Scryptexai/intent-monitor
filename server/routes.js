import express from 'express';
import { db, getSetting, setSetting } from './db.js';
import { config } from './config.js';
import { listAgents, listOperationalAgents, getAgent, updateAgentConfig, setAgentStatus, clearDashboardOverride } from './agents.js';
import { PROVIDERS, listModels, testConnection, rateLimits, resolveKey, resolveBaseUrl, healthPeek, endpointHealthy } from './providers.js';
import { allBreakers } from './circuitBreaker.js';
import {
  startThread, listThreads, getThread, agentThread,
  queueDepth, queueItems, retryHop, retryAgent, skipHop,
  pauseAgent, resumeAgent, cancelInflight, jobContext, enqueue,
} from './orchestrator.js';
import { telegramStatus, configureTelegram } from './telegram.js';
import { recentEvents, emit } from './events.js';
import { syncCompany, companyOverview, companyState, testGateway, companyDoc, COMPANY } from './company.js';
import { discoverRuntimeInventory, fetchProviderModels } from './discovery.js';

export const router = express.Router();

const maskKey = (k) => (k ? `${k.slice(0, 4)}••••${k.slice(-4)}` : '');

/**
 * The UI prefills the key field with a masked value, so a plain save echoes it
 * back. Writing that literal would corrupt the credential — but silently
 * skipping it on a PROVIDER SWITCH left the previous provider's key in place,
 * and resolveKey() prefers the agent key, so the new endpoint was called with
 * the old provider's credential and returned 401. Detect the mask here, and
 * clear the key explicitly when the provider actually changes.
 */
const MASKED_RE = /^.{2,4}••••/;
const isMasked = (v) => typeof v === 'string' && MASKED_RE.test(v);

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
    source: a.source || 'unknown',
    context: a.context,
  };
}

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch(e => {
  res.status(e.status || 500).json({ error: e.message });
});

// ── Agents ───────────────────────────────────────────────────────────────────

router.get('/api/agents', wrap((req, res) => {
  const source = req.query.source || null;
  const view = req.query.view || 'operational';
  const allowed = new Set(['local', 'hermes-profile', 'registry']);
  if (source && !allowed.has(source)) return res.status(400).json({ error: 'source must be local|hermes-profile|registry' });
  const agents = view === 'all' ? listAgents(source) : listOperationalAgents().filter(a => !source || a.source === source);
  res.json(agents.map(publicAgent));
}));

router.get('/api/agents/sources', wrap((req, res) => {
  const rows = db.prepare('SELECT source, COUNT(*) count FROM agents GROUP BY source ORDER BY source').all();
  res.json({ sources: rows, total: rows.reduce((n, r) => n + r.count, 0) });
}));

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

/**
 * Provider hot-swap — pause → swap → (validate) → resume, atomically.
 *
 * Job state is never touched: pausing cancels the in-flight turn, which returns
 * its hop to the queue with context intact, so the swap can never land halfway
 * through a job. Config is re-read per hop by runAgentTurn, so the next hop
 * picks up the new provider with no agent re-initialisation needed.
 *
 * Body: { provider, modelName, baseUrl?, apiKey?, validate?: boolean }
 * 409 + validation details when validate:true and the new provider fails.
 */
router.put('/api/agents/:id/provider', wrap(async (req, res) => {
  const { provider, baseUrl, apiKey, modelName, validate = false } = req.body || {};
  if (provider && !PROVIDERS[provider]) return res.status(400).json({ error: `Unknown provider "${provider}"` });
  const before = getAgent(req.params.id);
  if (!before) return res.status(404).json({ error: 'Agent not found' });

  const providerChanged = !!provider && provider !== before.model.provider;
  const suppliedKey = apiKey !== undefined && !isMasked(apiKey);

  const patch = { provider, modelName };
  if (baseUrl !== undefined) patch.baseUrl = baseUrl;
  if (suppliedKey) patch.apiKey = apiKey;
  else if (providerChanged) patch.apiKey = '';        // never inherit the old provider's key
  if (providerChanged && baseUrl === undefined) patch.baseUrl = ''; // nor its endpoint

  // ── Barrier: stop work before mutating the credential/endpoint ──
  const wasPaused = before.paused;
  const needsBarrier = providerChanged || suppliedKey || baseUrl !== undefined;
  let cancelledInflight = false;
  if (needsBarrier && !wasPaused) {
    cancelledInflight = cancelInflight(req.params.id, 'provider hot-swap');
    updateAgentConfig(req.params.id, { paused: true });
  }

  updateAgentConfig(req.params.id, patch);

  let validation = null;
  if (validate) {
    const a = getAgent(req.params.id);
    validation = await testConnection({
      provider: a.model.provider, modelName: a.model.modelName,
      baseUrl: a.model.baseUrl, apiKey: a.model.apiKey,
    });
  }

  // Restore the prior lifecycle state — but stay paused if validation failed,
  // so the agent never picks up work against a provider we know is broken.
  const failedValidation = !!(validate && validation && !validation.ok);
  const keepPaused = wasPaused || failedValidation;
  if (!keepPaused) resumeAgent(req.params.id);
  else if (!wasPaused) setAgentStatus(req.params.id, 'paused', '⏸ paused — provider validation failed');

  const updated = getAgent(req.params.id);
  res.status(failedValidation ? 409 : 200).json({
    ...publicAgent(updated),
    swap: {
      providerChanged,
      from: before.model.provider,
      to: updated.model.provider,
      staleKeyCleared: providerChanged && !suppliedKey && !!before.model.apiKey,
      cancelledInflight,
      jobPreserved: true,
      paused: keepPaused,
      validation,
    },
  });
}));

router.put('/api/agents/:id/config', wrap((req, res) => {
  const { systemPrompt, name, injectError } = req.body;
  const a = updateAgentConfig(req.params.id, { systemPrompt, name, injectError });
  res.json(publicAgent(a));
}));

router.post('/api/agents/:id/discovery-reset', wrap((req, res) => {
  const a = clearDashboardOverride(req.params.id);
  if (!a) return res.status(404).json({ error: 'Agent not found' });
  res.json(publicAgent(a));
}));

router.post('/api/agents/:id/override', wrap((req, res) => {
  const a = getAgent(req.params.id);
  if (!a) return res.status(404).json({ error: 'Agent not found' });
  const { provider, modelName, baseUrl, apiKey } = req.body || {};
  if (provider && !PROVIDERS[provider]) return res.status(400).json({ error: `Unknown provider "${provider}"` });
  const updated = updateAgentConfig(req.params.id, { provider, modelName, baseUrl, apiKey });
  res.json(publicAgent(updated));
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

/**
 * Lightweight lifecycle probe — cheap enough to poll, unlike GET /:id which
 * runs delegation lookups and key resolution for the full agent card.
 */
router.get('/api/agents/:id/status', wrap((req, res) => {
  const a = getAgent(req.params.id);
  if (!a) return res.status(404).json({ error: 'Agent not found' });
  const jc = jobContext(req.params.id);
  res.json({
    agentId: a.agentId,
    name: a.name,
    status: a.status,
    paused: a.paused,
    currentTask: a.currentTask,
    engine: effectiveEngine(a),
    model: { provider: a.model.provider, modelName: a.model.modelName, apiKeySet: !!resolveKey(a.model.provider, a.model.apiKey) },
    queueDepth: jc.queueDepth,
    busy: jc.busy,
    cancellable: jc.cancellable,
    activeHopId: jc.activeHop?.hopId || null,
    operational: a.operational !== 0,
    source: a.source,
    nodeId: jc.nodeId,
    lastActive: a.metrics.lastActive,
    checkedAt: new Date().toISOString(),
  });
}));

/**
 * Resumable job state for this agent — what survives a pause, a provider
 * hot-swap, or a process restart. Assembled from persisted hops; nothing extra
 * is stored to make it work.
 */
router.get('/api/agents/:id/job/context', wrap((req, res) => {
  const a = getAgent(req.params.id);
  if (!a) return res.status(404).json({ error: 'Agent not found' });
  const jc = jobContext(req.params.id);
  res.json({
    ...jc,
    model: {
      provider: a.model.provider, modelName: a.model.modelName,
      baseUrl: a.model.baseUrl, modelAlias: a.modelAlias,
      apiKeySet: !!resolveKey(a.model.provider, a.model.apiKey),
    },
    paused: a.paused,
    status: a.status,
    discovery: a.context || {},
  });
}));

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
  // Opportunistically refresh health for every keyless gateway so the UI
  // reflects reality. (This used to read PROVIDERS.hermes, which nothing ever
  // registered — so it was a no-op and gateway agents always showed SIM.)
  for (const [id, p] of Object.entries(PROVIDERS)) {
    if (p?.keyless && p.baseUrl) endpointHealthy(p.baseUrl).catch(() => {});
  }
  res.json({ mode, modes: ['auto', 'live', 'sim'] });
}));

router.post('/api/mode', wrap((req, res) => {
  const { mode } = req.body || {};
  if (!['auto', 'live', 'sim'].includes(mode)) return res.status(400).json({ error: 'mode harus auto|live|sim' });
  setSetting('runtime_mode', mode);
  emit('mode_change', { mode, timestamp: new Date().toISOString() });
  res.json({ mode });
}));

/**
 * Pause: barrier + cancel the in-flight turn. The cancelled hop returns to the
 * front of its queue with context intact, so no job state is lost — this is the
 * first half of the pause → swap → resume contract.
 */
router.post('/api/agents/:id/pause', wrap((req, res) => {
  const result = pauseAgent(req.params.id, { reason: req.body?.reason || 'paused by operator' });
  res.json({ ...publicAgent(getAgent(req.params.id)), pause: result });
}));

router.post('/api/agents/:id/resume', wrap((req, res) => {
  const result = resumeAgent(req.params.id);
  res.json({ ...publicAgent(getAgent(req.params.id)), resume: result });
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

router.get('/api/discovery', wrap((req, res) => res.json(discoverRuntimeInventory())));
router.post('/api/discovery/provider-models', wrap(async (req, res) => {
  res.json(await fetchProviderModels({ baseUrl: req.body?.baseUrl, apiKey: req.body?.apiKey || '' }));
}));

// ── Intent Company OS (github.com/Scryptexai/intent-company @ master) ───────

router.get('/api/company', wrap((req, res) => res.json(companyOverview())));
router.post('/api/company/sync', wrap(async (req, res) => {
  const adopt = req.body?.adopt === true;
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
