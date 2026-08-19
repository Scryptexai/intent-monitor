import crypto from 'node:crypto';
import { db } from './db.js';
import { emit } from './events.js';
import { config, log } from './config.js';
import { getAgent, setAgentStatus, bumpMetrics, rootAgentId } from './agents.js';
import { runAgentTurn } from './runtime.js';
import { backoffMs, forceProbe } from './circuitBreaker.js';

const now = () => new Date().toISOString();
const uid = (p) => `${p}-${crypto.randomBytes(5).toString('hex')}`;

// ── In-memory per-agent queues (hops are persisted; queue order is memory) ──
const queues = {};   // agentId → [{ hopId, phase }]
const busy = {};     // agentId → bool

let telegramReplyFn = null;
export const onTelegramReply = (fn) => { telegramReplyFn = fn; };

export function queueDepth(agentId) { return (queues[agentId] || []).length + (busy[agentId] ? 1 : 0); }
export function queueItems(agentId) {
  return (queues[agentId] || []).map(({ hopId, phase }) => {
    const h = getHop(hopId);
    return { hopId, phase, threadId: h?.thread_id, message: h?.reconstructed_message || h?.original_message, from: h?.from_agent };
  });
}

// ── Thread / hop persistence helpers ─────────────────────────────────────────

const getHop = (id) => db.prepare('SELECT * FROM hops WHERE id = ?').get(id);
const hopChildren = (id) => db.prepare('SELECT * FROM hops WHERE parent_hop_id = ?').all(id);

export function getThread(threadId) {
  const t = db.prepare('SELECT * FROM threads WHERE id = ?').get(threadId);
  if (!t) return null;
  const hops = db.prepare('SELECT * FROM hops WHERE thread_id = ? ORDER BY seq').all(threadId).map(serializeHop);
  return { threadId: t.id, title: t.title, source: t.source, status: t.status, finalReply: t.final_reply, createdAt: t.created_at, updatedAt: t.updated_at, hops };
}

export function listThreads(limit = 50) {
  return db.prepare('SELECT * FROM threads ORDER BY created_at DESC LIMIT ?').all(limit).map(t => ({
    threadId: t.id, title: t.title, source: t.source, status: t.status,
    createdAt: t.created_at, updatedAt: t.updated_at,
    hopCount: db.prepare('SELECT COUNT(*) c FROM hops WHERE thread_id = ?').get(t.id).c,
    errorCount: db.prepare("SELECT COUNT(*) c FROM hops WHERE thread_id = ? AND status = 'error'").get(t.id).c,
  }));
}

export function agentThread(agentId, limit = 50) {
  return db.prepare('SELECT * FROM hops WHERE to_agent = ? OR from_agent = ? ORDER BY created_at DESC LIMIT ?')
    .all(agentId, agentId, limit).map(serializeHop);
}

function serializeHop(h) {
  return {
    hopId: h.id, threadId: h.thread_id, parentHopId: h.parent_hop_id, seq: h.seq,
    from: h.from_agent, to: h.to_agent,
    originalMessage: h.original_message, reconstructedMessage: h.reconstructed_message,
    response: h.response, context: JSON.parse(h.context || '{}'),
    status: h.status, error: h.error, stack: h.stack, recoverable: !!h.recoverable,
    attempts: h.attempts, tokens: h.tokens, engine: h.engine || '',
    createdAt: h.created_at, startedAt: h.started_at, finishedAt: h.finished_at,
  };
}

function updateHop(id, patch) {
  const cols = { status: 'status', response: 'response', error: 'error', stack: 'stack', recoverable: 'recoverable', attempts: 'attempts', tokens: 'tokens', engine: 'engine', started_at: 'started_at', finished_at: 'finished_at' };
  const sets = []; const vals = [];
  for (const [k, col] of Object.entries(cols)) if (patch[k] !== undefined) { sets.push(`${col} = ?`); vals.push(patch[k]); }
  vals.push(id);
  db.prepare(`UPDATE hops SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  const h = getHop(id);
  emit('hop_update', serializeHop(h));
  return h;
}

function nextSeq(threadId) {
  return (db.prepare('SELECT COALESCE(MAX(seq), 0) m FROM hops WHERE thread_id = ?').get(threadId).m) + 1;
}

function createHop({ threadId, parentHopId = null, from, to, originalMessage, reconstructedMessage, context = {} }) {
  const id = uid('hop');
  db.prepare(`
    INSERT INTO hops (id, thread_id, parent_hop_id, seq, from_agent, to_agent, original_message, reconstructed_message, context, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)
  `).run(id, threadId, parentHopId, nextSeq(threadId), from, to, originalMessage, reconstructedMessage, JSON.stringify(context), now());
  emit('delegation', {
    threadId, hopId: id, from, to,
    originalMessage, reconstructedMessage, context, timestamp: now(),
  });
  return getHop(id);
}

function touchThread(threadId, patch = {}) {
  const sets = ['updated_at = ?']; const vals = [now()];
  if (patch.status) { sets.push('status = ?'); vals.push(patch.status); }
  if (patch.final_reply !== undefined) { sets.push('final_reply = ?'); vals.push(patch.final_reply); }
  vals.push(threadId);
  db.prepare(`UPDATE threads SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  const t = db.prepare('SELECT * FROM threads WHERE id = ?').get(threadId);
  emit('thread_update', { threadId, status: t.status, title: t.title, finalReply: t.final_reply, updatedAt: t.updated_at });
}

// ── Entry point: user message → CEO ─────────────────────────────────────────

export function startThread({ message, source = 'dashboard', chatId = null, user = 'user' }) {
  const root = rootAgentId();
  const threadId = uid('thread');
  db.prepare('INSERT INTO threads (id, title, source, chat_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(threadId, message.slice(0, 90), source, chatId ? String(chatId) : null, 'running', now(), now());
  const hop = createHop({
    threadId, from: user, to: root,
    originalMessage: message, reconstructedMessage: message,
    context: { source },
  });
  touchThread(threadId);
  enqueue(root, hop.id, 'delegate');
  return { threadId, hopId: hop.id };
}

// ── Queue pump ───────────────────────────────────────────────────────────────

export function enqueue(agentId, hopId, phase) {
  (queues[agentId] ||= []).push({ hopId, phase });
  emit('queue_update', { agentId, depth: queueDepth(agentId) });
  pump(agentId);
}

async function pump(agentId) {
  if (busy[agentId]) return;
  const agent = getAgent(agentId);
  if (!agent || agent.paused) return;
  const item = (queues[agentId] || []).shift();
  if (!item) {
    if (agent.status === 'running') setAgentStatus(agentId, 'idle');
    return;
  }
  busy[agentId] = true;
  try {
    await processHop(agentId, item);
  } catch (e) {
    log('error', `pump(${agentId})`, e);
  } finally {
    busy[agentId] = false;
    emit('queue_update', { agentId, depth: queueDepth(agentId) });
    setImmediate(() => pump(agentId));
  }
}

export function resumeAgent(agentId) {
  const agent = getAgent(agentId);
  if (agent && agent.status !== 'error') setAgentStatus(agentId, queueDepth(agentId) ? 'running' : 'idle');
  pump(agentId);
}

// ── Core hop processing ──────────────────────────────────────────────────────

async function processHop(agentId, { hopId, phase }) {
  const hop = getHop(hopId);
  if (!hop) return;
  const agent = getAgent(agentId);
  const taskLabel = phase === 'synthesize'
    ? `Synthesizing results (${hop.thread_id})`
    : (hop.reconstructed_message || '').slice(0, 120);

  updateHop(hopId, { status: phase === 'synthesize' ? 'synthesizing' : 'running', started_at: hop.started_at || now(), attempts: hop.attempts + 1 });
  setAgentStatus(agentId, 'running', taskLabel);

  const childResults = phase === 'synthesize'
    ? hopChildren(hopId).map(c => ({ agent: `${getAgent(c.to_agent)?.name || c.to_agent}`, reply: c.response || '' }))
    : [];

  try {
    const result = await runAgentTurn(agent, {
      message: hop.reconstructed_message || hop.original_message,
      context: JSON.parse(hop.context || '{}'),
      phase, childResults,
    });

    bumpMetrics(agentId, { tokens: result.tokens, calls: 1 });

    if (phase === 'delegate' && result.delegations.length > 0) {
      updateHop(hopId, { status: 'awaiting_children', response: result.reply, tokens: hop.tokens + result.tokens, engine: result.engine || '' });
      for (const d of result.delegations) {
        const child = createHop({
          threadId: hop.thread_id, parentHopId: hopId,
          from: agentId, to: d.to,
          originalMessage: hop.reconstructed_message || hop.original_message,
          reconstructedMessage: d.message,
          context: d.context || {},
        });
        enqueue(d.to, child.id, 'delegate');
      }
      setAgentStatus(agentId, queueDepth(agentId) ? 'running' : 'idle');
      return;
    }

    // Leaf result or synthesis result → hop complete
    updateHop(hopId, { status: 'done', response: result.reply, tokens: hop.tokens + result.tokens, engine: result.engine || '', finished_at: now(), error: null, stack: null });
    setAgentStatus(agentId, queueDepth(agentId) ? 'running' : 'idle');
    onHopDone(getHop(hopId));
  } catch (e) {
    const is429 = e.status === 429;
    bumpMetrics(agentId, { errors: 1 });
    updateHop(hopId, {
      status: 'error', error: String(e.message), stack: e.stack || '', recoverable: e.recoverable ? 1 : 0,
    });
    setAgentStatus(agentId, is429 ? 'api_limit' : 'error', `❌ ${String(e.message).slice(0, 110)}`);
    touchThread(hop.thread_id, { status: 'partial_completion' });
    emit('error', {
      agentId, threadId: hop.thread_id, hopId,
      error: String(e.message), stack: e.stack || '',
      recoverable: !!e.recoverable, provider: agent.model.provider,
      timestamp: now(),
    });

    // Auto-retry transient (5xx/network) errors with backoff; 429 waits for manual action / cooldown.
    const freshHop = getHop(hopId);
    if (e.recoverable && !is429 && freshHop.attempts < config.circuitBreaker.maxRetries) {
      const delay = backoffMs(freshHop.attempts);
      log('warn', `auto-retry ${hopId} on ${agentId} in ${delay}ms (attempt ${freshHop.attempts})`);
      setTimeout(() => { updateHop(hopId, { status: 'queued' }); enqueue(agentId, hopId, phase); }, delay);
    }
  }
}

/** When a hop completes: either trigger parent synthesis or finish the thread. */
function onHopDone(hop) {
  if (hop.parent_hop_id) {
    const parent = getHop(hop.parent_hop_id);
    const siblings = hopChildren(parent.id);
    const allDone = siblings.every(s => s.status === 'done');
    const anyBlocked = siblings.some(s => s.status === 'error');
    if (allDone) {
      enqueue(parent.to_agent, parent.id, 'synthesize');
    } else if (anyBlocked) {
      touchThread(hop.thread_id, { status: 'partial_completion' });
    }
    return;
  }
  // Root hop (user → CEO) finished → thread complete
  const remainingErrors = db.prepare("SELECT COUNT(*) c FROM hops WHERE thread_id = ? AND status = 'error'").get(hop.thread_id).c;
  touchThread(hop.thread_id, {
    status: remainingErrors ? 'partial_completion' : 'completed',
    final_reply: hop.response,
  });
  const t = db.prepare('SELECT * FROM threads WHERE id = ?').get(hop.thread_id);
  if (t.chat_id && telegramReplyFn) {
    telegramReplyFn(t.chat_id, hop.response).catch(err => log('error', 'telegram reply failed', err));
  }
}

// ── Retry / skip (surgical — never restarts the whole chain) ────────────────

export function retryHop(hopId) {
  const hop = getHop(hopId);
  if (!hop) throw Object.assign(new Error('Hop not found'), { status: 404 });
  if (hop.status !== 'error') throw Object.assign(new Error(`Hop is "${hop.status}", only errored hops can be retried`), { status: 400 });
  const children = hopChildren(hopId);
  const phase = children.length && children.every(c => c.status === 'done') ? 'synthesize' : 'delegate';
  updateHop(hopId, { status: 'queued', error: null, stack: null });
  const agent = getAgent(hop.to_agent);
  if (agent) forceProbe(agent.model.provider); // manual retry overrides an open breaker with a probe
  if (agent && (agent.status === 'error' || agent.status === 'api_limit')) setAgentStatus(hop.to_agent, 'idle');
  touchThread(hop.thread_id);
  enqueue(hop.to_agent, hopId, phase);
  return serializeHop(getHop(hopId));
}

export function retryAgent(agentId) {
  const errored = db.prepare("SELECT id FROM hops WHERE to_agent = ? AND status = 'error'").all(agentId);
  if (!errored.length) {
    const agent = getAgent(agentId);
    if (agent && (agent.status === 'error' || agent.status === 'api_limit')) setAgentStatus(agentId, 'idle');
    return { retried: 0 };
  }
  for (const { id } of errored) retryHop(id);
  return { retried: errored.length };
}

export function skipHop(hopId) {
  const hop = getHop(hopId);
  if (!hop) throw Object.assign(new Error('Hop not found'), { status: 404 });
  if (hop.status !== 'error') throw Object.assign(new Error('Only errored hops can be skipped'), { status: 400 });
  updateHop(hopId, { status: 'done', response: hop.response || '[skipped — agent errored, marked as partial completion]', finished_at: now() });
  const agent = getAgent(hop.to_agent);
  if (agent && (agent.status === 'error' || agent.status === 'api_limit')) setAgentStatus(hop.to_agent, 'idle');
  onHopDone(getHop(hopId));
  return serializeHop(getHop(hopId));
}
