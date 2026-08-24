/**
 * RISK 2 (high) — MODEL hot-swap during an active job must preserve context and
 * take effect on resume, WITHOUT restarting the job.
 *
 * Constraint under test: "Model hot-swapping during active jobs" (E2E requirement)
 * and "Provider/model swap MUST preserve job context (pause → swap → resume)".
 *
 * Method: same in-flight-hold technique as provider-swap, but here only the MODEL
 * changes — same provider, same base URL. The turn starts on model-A and is held;
 * we run the operator barrier (cancel + pause), swap model_name → model-B, resume.
 * The SAME hop must continue and the RESUMED request must carry model-B, proving
 * the new model took effect mid-job with no restart.
 */
import { uniqueDbEnv, makeCheck, poll, fakeProvider, registerFake, seedAgent, makeScript } from './harness.mjs';

const env = uniqueDbEnv({ mode: 'live' });
const check = makeCheck();

async function main() {
  // One provider that echoes back which model each request asked for, held so the
  // first turn stays deterministically in-flight until we release it.
  const srv = fakeProvider({ hold: true, script: makeScript({ tag: 'OK' }) });
  await srv.ready;

  const { db, setSetting } = await import('../server/db.js');
  const { PROVIDERS } = await import('../server/providers.js');
  const { getAgent, updateAgentConfig } = await import('../server/agents.js');
  const orch = await import('../server/orchestrator.js');

  registerFake(PROVIDERS, 'provOne', srv.baseUrl);

  // Single leaf agent starting on model-A.
  seedAgent(db, { id: 'solo', name: 'Solo', role: 'ceo', provider: 'provOne', baseUrl: srv.baseUrl, model: 'model-A' });
  setSetting('root_agent', 'solo');

  // 1) Start the job — the turn hits the provider on model-A and hangs (held).
  const { threadId, hopId } = orch.startThread({ message: 'Task to hot-swap the model under.' });

  // 2) Wait until the turn is genuinely in-flight on model-A.
  const inflight = await poll(() => {
    const jc = orch.jobContext('solo');
    return jc.busy && jc.cancellable && srv.requests.length === 1 ? jc : null;
  }, { timeoutMs: 4000 });
  check('turn reached in-flight state', !!inflight, inflight ? 'busy+cancellable' : 'never went in-flight');
  check('first request used model-A', srv.requests[0]?.body?.model === 'model-A', srv.requests[0]?.body?.model);

  const ctxBefore = inflight?.preservedContext;
  check('active hop is the root hop', inflight?.activeHop?.hopId === hopId, `active=${inflight?.activeHop?.hopId} root=${hopId}`);

  // 3) Operator barrier: cancel the in-flight turn + pause (same as the route).
  const cancelled = orch.cancelInflight('solo', 'model hot-swap');
  updateAgentConfig('solo', { paused: true });
  check('in-flight turn was cancellable', cancelled === true, `cancelled=${cancelled}`);

  const requeued = await poll(() => {
    const t = orch.getThread(threadId);
    const h = t?.hops.find(x => x.hopId === hopId);
    return h && h.status === 'queued' ? h : null;
  }, { timeoutMs: 4000 });
  if (!requeued) {
    const t = orch.getThread(threadId);
    const h = t?.hops.find(x => x.hopId === hopId);
    console.log(`  [diag] hop after cancel: status=${h?.status} attempts=${h?.attempts} error=${h?.error}`);
  }
  check('cancelled hop requeued as "queued" (not failed)', !!requeued, requeued ? `attempts=${requeued.attempts}` : 'not requeued');
  check('preserved context survived the model swap',
    JSON.stringify(requeued?.context || {}) === JSON.stringify(ctxBefore || {}),
    `ctx=${JSON.stringify(requeued?.context)}`);
  check('reconstructed message unchanged (no restart-from-scratch)',
    requeued?.reconstructedMessage === 'Task to hot-swap the model under.', requeued?.reconstructedMessage?.slice(0, 40));

  // 4) Swap ONLY the model (same provider + baseUrl), then let turns flow and resume.
  updateAgentConfig('solo', { modelName: 'model-B' });
  check('agent now points at model-B', getAgent('solo').model.modelName === 'model-B', getAgent('solo').model.modelName);

  srv.setHold(false);      // flush the stale (aborted) first request; let the resumed turn answer live
  orch.resumeAgent('solo');

  // 5) The SAME hop resumes and completes; the resumed request must carry model-B.
  const done = await poll(() => {
    const t = orch.getThread(threadId);
    return t && t.status === 'completed' ? t : null;
  }, { timeoutMs: 6000 });
  check('thread completed after model swap', !!done, done ? `status=${done.status}` : 'did not complete');

  const finalHop = done?.hops.find(x => x.hopId === hopId);
  check('resumed the SAME hop (no duplicate root hop)',
    done ? done.hops.filter(h => h.to === 'solo').length === 1 : false,
    `soloHops=${done?.hops.filter(h => h.to === 'solo').length}`);
  check('final hop is done', finalHop?.status === 'done', finalHop?.status);
  check('exactly two requests were made (initial + resumed)', srv.requests.length === 2, `requests=${srv.requests.length}`);
  check('the RESUMED request used model-B (hot-swap took effect, no restart)',
    srv.requests[1]?.body?.model === 'model-B', srv.requests[1]?.body?.model);

  srv.close(); env.cleanup();
  process.exit(check.summary());
}

main().catch(e => { console.error('TEST HARNESS ERROR:', e); env.cleanup(); process.exit(2); });
