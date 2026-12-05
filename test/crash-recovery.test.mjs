/**
 * RISK (durability) — recoverQueues() rebuilds the in-memory queues from the
 * durable hops table after a crash and drives interrupted threads to completion
 * WITHOUT losing work or restarting from scratch.
 *
 * Constraint under test: "Fallback chain must work without restarting from
 * scratch" generalised — the hops table is the source of truth; a process that
 * dies mid-thread must resume from the persisted hop, not re-run the user's
 * request. Also guards roster drift (an agent that vanished across the restart).
 *
 * Method: seed hop/thread rows directly to simulate the exact states a crash
 * leaves behind (bypassing startThread's auto-pump), then call recoverQueues()
 * once and assert both its summary and that the pumped hops actually finish.
 *
 *   A) orphaned RUNNING hop (lease null / dead claimer) → reclaimed → completes
 *   B) parent AWAITING_CHILDREN whose children are all done → synthesis resumed
 *   C) queued hop whose target agent is gone → skipped, no crash, thread stalls
 */
import { uniqueDbEnv, makeCheck, poll, fakeProvider, registerFake, seedAgent } from './harness.mjs';

const env = uniqueDbEnv({ mode: 'live' });
const check = makeCheck();

const iso = (offsetMs = 0) => new Date(1700000000000 + offsetMs).toISOString();

function insertThread(db, { id, status = 'running', msg = 'task' }) {
  db.prepare('INSERT INTO threads (id, title, source, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, msg.slice(0, 90), 'dashboard', status, iso(), iso());
}

function insertHop(db, { id, threadId, parentHopId = null, seq = 1, to, from = 'user', msg = 'do the work',
                         response = null, status = 'queued', phase = '', claimedBy = '', leaseAt = null, createdAt = iso() }) {
  db.prepare(`
    INSERT INTO hops (id, thread_id, parent_hop_id, seq, from_agent, to_agent, original_message, reconstructed_message,
                      response, context, status, phase, claimed_by, lease_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?)
  `).run(id, threadId, parentHopId, seq, from, to, msg, msg, response, status, phase, claimedBy, leaseAt, createdAt);
}

async function main() {
  const srv = fakeProvider({ hold: false });   // answers instantly so recovered hops can complete
  await srv.ready;

  const { db } = await import('../server/db.js');
  const { PROVIDERS } = await import('../server/providers.js');
  const orch = await import('../server/orchestrator.js');

  registerFake(PROVIDERS, 'provLive', srv.baseUrl);
  seedAgent(db, { id: 'solo', name: 'Solo', role: 'ceo', provider: 'provLive', baseUrl: srv.baseUrl });
  seedAgent(db, { id: 'boss', name: 'Boss', role: 'ceo', provider: 'provLive', baseUrl: srv.baseUrl, subAgents: ['worker'] });
  seedAgent(db, { id: 'worker', name: 'Worker', role: 'worker', provider: 'provLive', baseUrl: srv.baseUrl });
  // NOTE: 'ghost' is deliberately NOT seeded.

  // ── A) orphaned running hop (the classic crash: claimed, then the process died)
  insertThread(db, { id: 'threadA', msg: 'orphaned running job' });
  insertHop(db, { id: 'hopA', threadId: 'threadA', to: 'solo', status: 'running', phase: 'delegate',
                  claimedBy: 'dead-node', leaseAt: null, createdAt: iso(1) });

  // ── B) parent awaiting children that have since all completed (lost synthesis)
  insertThread(db, { id: 'threadB', msg: 'lost synthesis job' });
  insertHop(db, { id: 'parentB', threadId: 'threadB', to: 'boss', status: 'awaiting_children', seq: 1, createdAt: iso(2) });
  insertHop(db, { id: 'childB', threadId: 'threadB', parentHopId: 'parentB', to: 'worker', status: 'done',
                  response: 'child result ready', seq: 2, createdAt: iso(3) });

  // ── C) queued hop whose target agent no longer exists (roster changed on restart)
  insertThread(db, { id: 'threadC', msg: 'orphan agent job' });
  insertHop(db, { id: 'hopC', threadId: 'threadC', to: 'ghost', status: 'queued', phase: 'delegate', createdAt: iso(4) });

  // Nothing should have run yet — we bypassed enqueue/pump entirely.
  check('no work ran before recovery (queues empty)', orch.queueDepth('solo') === 0 && orch.queueDepth('boss') === 0,
    `solo=${orch.queueDepth('solo')} boss=${orch.queueDepth('boss')}`);

  // ── Recover ──
  const summary = orch.recoverQueues();
  check('reclaimed the orphaned running hop', summary.reclaimed >= 1, `reclaimed=${summary.reclaimed}`);
  check('resumed the lost synthesis', summary.resumedSynthesis >= 1, `resumedSynthesis=${summary.resumedSynthesis}`);
  check('skipped the hop whose agent is gone', summary.skipped >= 1, `skipped=${summary.skipped}`);
  check('re-enqueued both runnable hops (ghost excluded)', summary.requeued >= 2, `requeued=${summary.requeued}`);

  // ── A completes from the persisted hop, not a restart ──
  const doneA = await poll(() => { const t = orch.getThread('threadA'); return t?.status === 'completed' ? t : null; }, { timeoutMs: 6000 });
  check('threadA completed after reclaim', !!doneA, doneA ? 'completed' : orch.getThread('threadA')?.status);
  check('orphaned hop finished (same hopA, now done)', doneA?.hops.find(h => h.hopId === 'hopA')?.status === 'done',
    doneA?.hops.find(h => h.hopId === 'hopA')?.status);

  // ── B completes via resumed synthesis, reusing the finished child's result ──
  const doneB = await poll(() => { const t = orch.getThread('threadB'); return t?.status === 'completed' ? t : null; }, { timeoutMs: 6000 });
  check('threadB completed via resumed synthesis', !!doneB, doneB ? 'completed' : orch.getThread('threadB')?.status);
  const parentDone = doneB?.hops.find(h => h.hopId === 'parentB');
  check('parent hop synthesized (done) and kept its child', parentDone?.status === 'done', parentDone?.status);
  check('child result was not re-run (still the seeded response)',
    doneB?.hops.find(h => h.hopId === 'childB')?.response === 'child result ready',
    doneB?.hops.find(h => h.hopId === 'childB')?.response);

  // ── C did not crash recovery and stays stalled (agent genuinely gone) ──
  const stalledC = orch.getThread('threadC');
  check('threadC did not complete or crash (ghost agent skipped)',
    stalledC && stalledC.status !== 'completed' && stalledC.hops.find(h => h.hopId === 'hopC')?.status === 'queued',
    `status=${stalledC?.status} hopC=${stalledC?.hops.find(h => h.hopId === 'hopC')?.status}`);

  srv.close(); env.cleanup();
  process.exit(check.summary());
}

main().catch(e => { console.error('TEST HARNESS ERROR:', e); env.cleanup(); process.exit(2); });
