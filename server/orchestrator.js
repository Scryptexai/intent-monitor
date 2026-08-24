import crypto from 'node:crypto';
import { db } from './db.js';
import { emit } from './events.js';
import { config, log, NODE_ID } from './config.js';
import { getAgent, setAgentStatus, bumpMetrics, rootAgentId, updateAgentConfig } from './agents.js';
import { runAgentTurn, abortError } from './runtime.js';
import { backoffMs, forceProbe } from './circuitBreaker.js';

const now = () => new Date().toISOString();
const uid = (p) => `${p}-${crypto.randomBytes(5).toString('hex')}`;

// ── Queues ───────────────────────────────────────────────────────────────────
// The hops table is the durable source of truth for "what runs next"; these
// maps are a hot cache of it, rebuilt by recoverQueues() on boot.
const queues = {};    // agentId → [{ hopId, phase }]
const busy = {};      // agentId → bool
const inflight = {};  // agentId → AbortController (cancels the current turn)

/** True for a turn an operator cancelled (pause / provider hot-swap). */
const isAbort = (e) => !!e && (e.aborted === true || e.name === 'AbortError');

/**
 * Status writes that must never clobber an operator pause. A turn that
 * completes (or aborts) after the operator paused the agent used to write
 * 'idle'/'running' over 'paused', which silently un-paused it.
 */
function setStatusUnlessPaused(agentId, status, task = null) {
  if (getAgent(agentId)?.paused) return;
  setAgentStatus(agentId, status, task);
}

let telegramReplyFn = null;
export const onTelegramReply = (fn) => { telegramReplyFn = fn; };

export function queueDepth(agentId) { return (queues[agentId] || []).length + (busy[agentId] ? 1 : 0); }
export function queueItems(agentId) {
  return (queues[agentId] || []).map(({ hopId, phase }) => {
    const h = getHop(hopId);
    return { hopId, phase, threadId: h?.thread_id, message: h?.reconstructed_message || h?.original_message, from: h?.from_agent };
  });
}

/**
 * Everything needed to resume this agent's work — the contract behind
 * GET /api/agents/:id/job/context.
 *
 * Nothing extra is stored to make this work: it is assembled from the persisted
 * hops, which is precisely the state that survives a provider swap, a pause, or
 * a process restart. Exposing it turns implicit preservation into something the
 * UI and the e2e tests can assert on.
 */
export function jobContext(agentId) {
  const activeRow = db.prepare(`
    SELECT * FROM hops WHERE to_agent = ? AND status IN ('running', 'synthesizing')
    ORDER BY started_at DESC LIMIT 1
  `).get(agentId);
  const active = activeRow ? serializeHop(activeRow) : null;
  const awaiting = db.prepare("SELECT * FROM hops WHERE to_agent = ? AND status = 'awaiting_children' ORDER BY created_at DESC LIMIT 20")
    .all(agentId).map(serializeHop);
  const errored = db.prepare("SELECT * FROM hops WHERE to_agent = ? AND status = 'error' ORDER BY created_at DESC LIMIT 20")
    .all(agentId).map(serializeHop);
  return {
    agentId,
    nodeId: NODE_ID,
    busy: !!busy[agentId],
    cancellable: !!inflight[agentId] && !inflight[agentId].signal.aborted,
    activeHop: active,
    preservedContext: active?.context ?? null,
    awaitingChildren: awaiting,
    errored,
    pending: queueItems(agentId),
    queueDepth: queueDepth(agentId),
    capturedAt: now(),
  };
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
    phase: h.phase || '', claimedBy: h.claimed_by || '', leaseAt: h.lease_at || null,
    createdAt: h.created_at, startedAt: h.started_at, finishedAt: h.finished_at,
  };
}

function updateHop(id, patch) {
  const cols = { status: 'status', response: 'response', error: 'error', stack: 'stack', recoverable: 'recoverable', attempts: 'attempts', tokens: 'tokens', engine: 'engine', started_at: 'started_at', finished_at: 'finished_at', phase: 'phase', claimed_by: 'claimed_by', lease_at: 'lease_at' };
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
  // Persist the phase so a restart can rebuild this queue entry exactly.
  db.prepare('UPDATE hops SET phase = ? WHERE id = ?').run(phase, hopId);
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
    if (agent.status === 'running') setStatusUnlessPaused(agentId, 'idle');
    return;
  }
  busy[agentId] = true;
  try {
    await processHop(agentId, item);
  } catch (e) {
    log('error', `pump(${agentId})`, e);
  } finally {
    busy[agentId] = false;
    delete inflight[agentId];
    emit('queue_update', { agentId, depth: queueDepth(agentId) });
    setImmediate(() => pump(agentId));
  }
}

/** Cancel the turn an agent is running right now. Returns true if one was cancelled. */
export function cancelInflight(agentId, reason = 'operator') {
  const ctrl = inflight[agentId];
  if (!ctrl || ctrl.signal.aborted) return false;
  // Abort with a proper AbortError object — NOT a bare string. `ctrl.abort(str)`
  // makes fetch reject with that string, which isAbort() cannot recognise, so an
  // operator cancel would be misclassified as a provider failure (hop → error,
  // breaker polluted) instead of a clean requeue. Passing abortError() guarantees
  // .name==='AbortError' + .recoverable so every catch path treats it as a cancel.
  ctrl.abort(abortError(reason));
  log('info', `in-flight turn cancelled on ${agentId} (${reason})`);
  return true;
}

/**
 * Pause an agent: set the barrier so the pump stops dequeuing, AND cancel any
 * turn already in flight. The cancelled hop returns to 'queued' with its
 * context intact, so pause → swap provider → resume loses no job state.
 */
export function pauseAgent(agentId, { reason = 'paused by operator' } = {}) {
  const agent = getAgent(agentId);
  if (!agent) throw Object.assign(new Error('Agent not found'), { status: 404 });
  updateAgentConfig(agentId, { paused: true });
  const cancelled = cancelInflight(agentId, reason);
  setAgentStatus(agentId, 'paused', cancelled ? `⏸ ${reason} — in-flight turn requeued` : `⏸ ${reason}`);
  return { agentId, paused: true, cancelledInflight: cancelled, queueDepth: queueDepth(agentId) };
}

export function resumeAgent(agentId) {
  const agent = getAgent(agentId);
  if (!agent) throw Object.assign(new Error('Agent not found'), { status: 404 });
  updateAgentConfig(agentId, { paused: false });
  if (agent.status !== 'error') setAgentStatus(agentId, queueDepth(agentId) ? 'running' : 'idle');
  pump(agentId);
  return { agentId, paused: false, queueDepth: queueDepth(agentId) };
}

// ── Crash recovery ───────────────────────────────────────────────────────────

/** Queue phase for a hop: persisted value, else derived from its children. */
function derivePhase(hop) {
  if (hop.phase) return hop.phase;
  const children = hopChildren(hop.id);
  return children.length && children.every(c => c.status === 'done') ? 'synthesize' : 'delegate';
}

/**
 * Rebuild the in-memory queues from persisted hops after a restart.
 *
 * Without this, hops left 'queued'/'running' by a crash were stranded forever:
 * the rows survived but nothing ever re-enqueued them, so a thread interrupted
 * mid-flight silently never finished.
 */
export function recoverQueues({ leaseTimeoutMs = Number(process.env.HOP_LEASE_TIMEOUT_MS || 300000) } = {}) {
  const cutoff = new Date(Date.now() - leaseTimeoutMs).toISOString();

  // 1) Hops claimed by a run that died (or whose lease expired) → make runnable.
  const orphaned = db.prepare(`
    SELECT * FROM hops WHERE status IN ('running', 'synthesizing')
      AND (lease_at IS NULL OR lease_at < ? OR claimed_by = ?)
  `).all(cutoff, NODE_ID);
  for (const h of orphaned) {
    db.prepare("UPDATE hops SET status = 'queued', claimed_by = '', lease_at = NULL WHERE id = ?").run(h.id);
  }

  // 2) Parents that were waiting on children which have since all finished —
  //    the synthesize enqueue was lost with the process.
  const awaiting = db.prepare("SELECT * FROM hops WHERE status = 'awaiting_children'").all();
  const resumedSynthesis = [];
  for (const h of awaiting) {
    const kids = hopChildren(h.id);
    if (kids.length && kids.every(k => k.status === 'done')) {
      db.prepare("UPDATE hops SET status = 'queued', phase = 'synthesize' WHERE id = ?").run(h.id);
      resumedSynthesis.push(h.id);
    }
  }

  // 3) Re-enqueue everything runnable, in original order.
  const pending = db.prepare("SELECT * FROM hops WHERE status = 'queued' ORDER BY created_at, seq").all();
  const skipped = [];
  let requeued = 0;
  for (const h of pending) {
    if (!getAgent(h.to_agent)) { skipped.push(h.id); continue; } // agent gone (roster change)
    (queues[h.to_agent] ||= []).push({ hopId: h.id, phase: derivePhase(h) });
    requeued++;
  }

  const summary = { requeued, reclaimed: orphaned.length, resumedSynthesis: resumedSynthesis.length, skipped: skipped.length };
  if (requeued || orphaned.length || resumedSynthesis.length) {
    log('info', `Queue recovery: ${requeued} hop re-enqueued, ${orphaned.length} reclaimed, ${resumedSynthesis.length} synthesis resumed${skipped.length ? `, ${skipped.length} skipped (agent missing)` : ''}`);
    emit('queue_recovered', summary);
  }
  for (const agentId of Object.keys(queues)) {
    emit('queue_update', { agentId, depth: queueDepth(agentId) });
    pump(agentId);
  }
  return summary;
}

// ── Core hop processing ──────────────────────────────────────────────────────

async function processHop(agentId, { hopId, phase }) {
  const hop = getHop(hopId);
  if (!hop) return;
  const agent = getAgent(agentId);
  const taskLabel = phase === 'synthesize'
    ? `Synthesizing results (${hop.thread_id})`
    : (hop.reconstructed_message || '').slice(0, 120);

  // Claim the hop for this node + open a cancel channel for pause / hot-swap.
  const ctrl = new AbortController();
  inflight[agentId] = ctrl;

  updateHop(hopId, {
    status: phase === 'synthesize' ? 'synthesizing' : 'running',
    started_at: hop.started_at || now(),
    attempts: hop.attempts + 1,
    claimed_by: NODE_ID,
    lease_at: now(),
  });
  setAgentStatus(agentId, 'running', taskLabel);

  const childResults = phase === 'synthesize'
    ? hopChildren(hopId).map(c => ({ agent: `${getAgent(c.to_agent)?.name || c.to_agent}`, reply: c.response || '' }))
    : [];

  try {
    const result = await runAgentTurn(agent, {
      message: hop.reconstructed_message || hop.original_message,
      context: JSON.parse(hop.context || '{}'),
      phase, childResults, signal: ctrl.signal,
    });

    bumpMetrics(agentId, { tokens: result.tokens, calls: 1 });

    if (phase === 'delegate' && result.delegations.length > 0) {
      // A child hop can only reach a terminal state if its target agent exists
      // to pump it. Delegating to an unknown id would leave the child 'queued'
      // and this parent 'awaiting_children' forever (silent thread hang). Keep
      // only real targets; if none survive, answer as a leaf instead of hanging.
      const runnable = result.delegations.filter(d => getAgent(d.to));
      const unknown = result.delegations.filter(d => !getAgent(d.to));
      if (unknown.length) {
        log('warn', `${agentId} delegated to unknown agent(s) [${unknown.map(d => d.to).join(', ')}] — dropped (not on this roster)`);
        emit('delegation_dropped', { agentId, threadId: hop.thread_id, hopId, targets: unknown.map(d => d.to), timestamp: now() });
      }

      if (runnable.length > 0) {
        updateHop(hopId, { status: 'awaiting_children', response: result.reply, tokens: hop.tokens + result.tokens, engine: result.engine || '', claimed_by: '', lease_at: null });
        for (const d of runnable) {
          const child = createHop({
            threadId: hop.thread_id, parentHopId: hopId,
            from: agentId, to: d.to,
            originalMessage: hop.reconstructed_message || hop.original_message,
            reconstructedMessage: d.message,
            context: d.context || {},
          });
          enqueue(d.to, child.id, 'delegate');
        }
        setStatusUnlessPaused(agentId, queueDepth(agentId) ? 'running' : 'idle');
        return;
      }
      // No real targets survived → fall through to the leaf-completion path.
    }

    // Leaf result or synthesis result → hop complete
    updateHop(hopId, { status: 'done', response: result.reply, tokens: hop.tokens + result.tokens, engine: result.engine || '', finished_at: now(), error: null, stack: null, claimed_by: '', lease_at: null });
    setStatusUnlessPaused(agentId, queueDepth(agentId) ? 'running' : 'idle');
    onHopDone(getHop(hopId));
  } catch (e) {
    // ── Operator cancelled (pause / provider hot-swap) ──
    // Not a failure: the hop goes back to the FRONT of the queue with its
    // context and attempt budget intact, so resume continues where it stopped.
    // Key on the signal's own aborted state as well as the thrown value's shape:
    // a cancel is defined by "we aborted this turn", not by what fetch happened
    // to reject with (undici can surface the abort reason verbatim).
    if (isAbort(e) || ctrl.signal.aborted) {
      updateHop(hopId, { status: 'queued', error: null, stack: null, attempts: hop.attempts, claimed_by: '', lease_at: null });
      (queues[agentId] ||= []).unshift({ hopId, phase });
      emit('queue_update', { agentId, depth: queueDepth(agentId) });
      const paused = getAgent(agentId)?.paused;
      setAgentStatus(agentId, paused ? 'paused' : 'idle', paused ? '⏸ paused — job preserved, resume to continue' : null);
      log('info', `hop ${hopId} requeued on ${agentId} after cancel (job state preserved)`);
      return;
    }

    const is429 = e.status === 429;
    bumpMetrics(agentId, { errors: 1 });
    updateHop(hopId, {
      status: 'error', error: String(e.message), stack: e.stack || '', recoverable: e.recoverable ? 1 : 0,
      claimed_by: '', lease_at: null,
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
      setTimeout(() => { updateHop(hopId, { status: 'queued' }); enqueue(agentId, hopId, phase); }, delay).unref();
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
