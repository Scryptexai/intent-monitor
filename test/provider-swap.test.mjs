/**
 * RISK 1 (critical) — Provider switch must NOT lose job context.
 *
 * Constraint under test: "Provider swap MUST preserve job context
 * (pause → swap → resume)" and "Fallback chain must work without restarting
 * from scratch."
 *
 * Method: the agent starts a turn against provider OLD whose fake server HOLDS
 * the response, so the turn is deterministically in-flight. We then run the
 * exact barrier the /provider route runs — cancelInflight + pause + swap config
 * — and resume against provider NEW. The SAME hop must continue (same hopId,
 * same reconstructed message, same preserved context) and complete on NEW; the
 * old server must never receive the resumed request.
 */
import { uniqueDbEnv, makeCheck, poll, fakeProvider, registerFake, seedAgent, makeScript } from './harness.mjs';

const env = uniqueDbEnv({ mode: 'live' });
const check = makeCheck();

async function main() {
  const oldSrv = fakeProvider({ hold: true, script: makeScript({ tag: 'OLD' }) });   // holds the first turn in-flight
  const newSrv = fakeProvider({ hold: false, script: makeScript({ tag: 'NEW' }) });  // answers instantly after swap
  await Promise.all([oldSrv.ready, newSrv.ready]);

  const { db, setSetting } = await import('../server/db.js');
  const { PROVIDERS } = await import('../server/providers.js');
  const { getAgent } = await import('../server/agents.js');
  const orch = await import('../server/orchestrator.js');

  registerFake(PROVIDERS, 'provOld', oldSrv.baseUrl);
  registerFake(PROVIDERS, 'provNew', newSrv.baseUrl);

  // Single leaf agent so the root hop is the whole job — cleanest unit to swap under.
  seedAgent(db, { id: 'solo', name: 'Solo', role: 'ceo', provider: 'provOld', baseUrl: oldSrv.baseUrl });
  setSetting('root_agent', 'solo');

  // 1) Start the job — the turn hits provOld and hangs (held).
  const { threadId, hopId } = orch.startThread({ message: 'Long-running task to swap under.' });

  // 2) Wait until the turn is genuinely in-flight: the request has arrived at
  //    OLD and is held, and the orchestrator reports the turn cancellable.
  const inflight = await poll(() => {
    const jc = orch.jobContext('solo');
    return jc.busy && jc.cancellable && oldSrv.requests.length === 1 ? jc : null;
  }, { timeoutMs: 4000 });
  check('turn reached in-flight state on OLD provider', !!inflight, inflight ? 'busy+cancellable' : 'never went in-flight');
  check('OLD provider received exactly one request', oldSrv.requests.length === 1, `requests=${oldSrv.requests.length}`);

  const ctxBefore = inflight?.preservedContext;
  const activeHopBefore = inflight?.activeHop?.hopId;
  check('active hop is the root hop', activeHopBefore === hopId, `active=${activeHopBefore} root=${hopId}`);

  // 3) Run the swap barrier exactly like PUT /api/agents/:id/provider does.
  const cancelled = orch.cancelInflight('solo', 'provider hot-swap');
  const { updateAgentConfig } = await import('../server/agents.js');
  updateAgentConfig('solo', { paused: true });
  check('in-flight turn was cancellable', cancelled === true, `cancelled=${cancelled}`);

  // The cancelled hop must return to 'queued' (front), NOT 'error', with context intact.
  const requeued = await poll(() => {
    const t = orch.getThread(threadId);
    const h = t?.hops.find(x => x.hopId === hopId);
    return h && h.status === 'queued' ? h : null;
  }, { timeoutMs: 4000 });
  if (!requeued) {
    const t = orch.getThread(threadId);
    const h = t?.hops.find(x => x.hopId === hopId);
    console.log(`  [diag] hop after cancel: status=${h?.status} attempts=${h?.attempts} error=${h?.error} engine=${h?.engine}`);
  }
  check('cancelled hop requeued as "queued" (not failed)', !!requeued, requeued ? `status=queued attempts=${requeued.attempts}` : 'not requeued');
  check('preserved context survived the cancel',
    JSON.stringify(requeued?.context || {}) === JSON.stringify(ctxBefore || {}),
    `ctx=${JSON.stringify(requeued?.context)}`);
  check('reconstructed message unchanged (no restart-from-scratch)',
    requeued?.reconstructedMessage === 'Long-running task to swap under.', requeued?.reconstructedMessage?.slice(0, 40));

  // 4) Swap provider → NEW, then resume. NEW answers instantly.
  updateAgentConfig('solo', { provider: 'provNew', baseUrl: newSrv.baseUrl, modelName: 'fake-model', apiKey: '' });
  const swapped = getAgent('solo');
  check('agent now points at NEW provider', swapped.model.provider === 'provNew', swapped.model.provider);

  orch.resumeAgent('solo');

  // 5) The SAME hop resumes on NEW and the thread completes.
  const done = await poll(() => {
    const t = orch.getThread(threadId);
    return t && t.status === 'completed' ? t : null;
  }, { timeoutMs: 6000 });
  check('thread completed after swap', !!done, done ? `status=${done.status}` : 'did not complete');

  const finalHop = done?.hops.find(x => x.hopId === hopId);
  check('resumed the SAME hop (no duplicate root hop)', done ? done.hops.filter(h => h.to === 'solo').length === 1 : false,
    `soloHops=${done?.hops.filter(h => h.to === 'solo').length}`);
  check('final hop is done and carries the NEW engine reply', finalHop?.status === 'done' && /NEW/.test(finalHop?.response || ''),
    (finalHop?.response || '').slice(0, 40));
  check('resumed request went to NEW provider (state carried, not restarted)', newSrv.requests.length === 1, `new=${newSrv.requests.length}`);
  check('OLD provider never served the resumed turn', oldSrv.requests.length === 1, `old=${oldSrv.requests.length}`);

  oldSrv.close(); newSrv.close(); env.cleanup();
  process.exit(check.summary());
}

main().catch(e => { console.error('TEST HARNESS ERROR:', e); env.cleanup(); process.exit(2); });
