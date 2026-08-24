/**
 * RISK 3 (high, complex) — Graceful failure recovery for API limits & network
 * faults. Three independent scenarios, each on its OWN provider so the circuit
 * breaker state stays isolated, and with fast retries (MAX_RETRIES=2,
 * BACKOFF_MULTIPLIER=1 → ~0.5–1s per retry) to keep the run quick.
 *
 *   A) HTTP 429  → classified as api_limit, breaker opens immediately, NO retry
 *   B) HTTP 5xx  → recoverable, auto-retried with backoff, succeeds on recovery
 *   C) network   → fetch reject (dead endpoint) is recoverable → auto-retried,
 *                  then errors after the retry budget (proves the networkError fix)
 *
 * Constraint under test: "Graceful failure recovery (API limits, network issues)"
 * and "Fallback chain must work without restarting from scratch" — a transient
 * fault must not lose the hop or its context.
 */
import { uniqueDbEnv, makeCheck, poll, fakeProvider, registerFake, seedAgent } from './harness.mjs';

const env = uniqueDbEnv({ mode: 'live', extra: { MAX_RETRIES: '2', BACKOFF_MULTIPLIER: '1' } });
const check = makeCheck();

async function main() {
  const srvA = fakeProvider({ status: 429 });   // always rate-limited
  const srvB = fakeProvider({ status: 500 });   // starts failing, recovers to 200 mid-test
  await Promise.all([srvA.ready, srvB.ready]);

  const { db, setSetting } = await import('../server/db.js');
  const { PROVIDERS } = await import('../server/providers.js');
  const { getAgent } = await import('../server/agents.js');
  const { breakerState } = await import('../server/circuitBreaker.js');
  const orch = await import('../server/orchestrator.js');

  registerFake(PROVIDERS, 'p429', srvA.baseUrl);
  registerFake(PROVIDERS, 'p5xx', srvB.baseUrl);
  registerFake(PROVIDERS, 'pnet', 'http://127.0.0.1:9/v1');   // nothing listens here → ECONNREFUSED
  seedAgent(db, { id: 'a429', name: 'A429', role: 'ceo', provider: 'p429', baseUrl: srvA.baseUrl });
  seedAgent(db, { id: 'b5xx', name: 'B5xx', role: 'ceo', provider: 'p5xx', baseUrl: srvB.baseUrl });
  seedAgent(db, { id: 'cnet', name: 'Cnet', role: 'ceo', provider: 'pnet', baseUrl: 'http://127.0.0.1:9/v1' });

  const rootHop = (threadId) => orch.getThread(threadId)?.hops.find(h => h.from === 'user');

  // ── A) 429 → api_limit, breaker opens, not auto-retried ──────────────────────
  setSetting('root_agent', 'a429');
  const a = orch.startThread({ message: 'Job that hits a rate limit.' });
  const aErr = await poll(() => { const h = rootHop(a.threadId); return h?.status === 'error' ? h : null; }, { timeoutMs: 5000 });
  check('A: 429 hop reached error state', !!aErr, aErr ? `attempts=${aErr.attempts}` : rootHop(a.threadId)?.status);
  check('A: agent flagged api_limit (not generic error)', getAgent('a429').status === 'api_limit', getAgent('a429').status);
  check('A: circuit breaker opened on the 429', breakerState('p429').state === 'open', breakerState('p429').state);
  check('A: 429 was NOT auto-retried (attempts stayed 1)', aErr?.attempts === 1, `attempts=${aErr?.attempts}`);
  check('A: thread did not falsely complete', orch.getThread(a.threadId)?.status !== 'completed', orch.getThread(a.threadId)?.status);

  // ── B) 5xx → recoverable → auto-retry → success on recovery ──────────────────
  setSetting('root_agent', 'b5xx');
  const b = orch.startThread({ message: 'Job that sees a transient 5xx then recovers.' });
  // Wait for the FIRST attempt to actually fail (status 'error') before recovering
  // the provider — flipping earlier would let the in-flight first request itself
  // get a 200 and succeed on attempt 1, defeating the retry we mean to exercise.
  const bFailed = await poll(() => { const h = rootHop(b.threadId); return h?.status === 'error' ? h : null; }, { timeoutMs: 5000 });
  check('B: first attempt failed on 5xx (retry pending)', !!bFailed, bFailed ? `attempts=${bFailed.attempts} recoverable=${bFailed.recoverable}` : rootHop(b.threadId)?.status);
  srvB.setStatus(200);   // provider recovers; the scheduled retry should now succeed
  const bDone = await poll(() => { const t = orch.getThread(b.threadId); return t?.status === 'completed' ? t : null; }, { timeoutMs: 8000 });
  check('B: thread completed after auto-recovery', !!bDone, bDone ? 'completed' : orch.getThread(b.threadId)?.status);
  const bHop = rootHop(b.threadId);
  check('B: hop is done and was retried (attempts ≥ 2)', bHop?.status === 'done' && bHop.attempts >= 2, `status=${bHop?.status} attempts=${bHop?.attempts}`);
  check('B: recovered WITHOUT restarting (same message preserved)',
    bHop?.reconstructedMessage === 'Job that sees a transient 5xx then recovers.', bHop?.reconstructedMessage?.slice(0, 30));

  // ── C) network fault → recoverable → auto-retried, then errors ───────────────
  setSetting('root_agent', 'cnet');
  const c = orch.startThread({ message: 'Job whose endpoint is unreachable.' });
  const cErr = await poll(() => { const h = rootHop(c.threadId); return h?.status === 'error' && h.attempts >= 2 ? h : null; }, { timeoutMs: 8000 });
  check('C: network fault was auto-retried then errored (attempts ≥ 2)', !!cErr, cErr ? `attempts=${cErr.attempts}` : `status=${rootHop(c.threadId)?.status} attempts=${rootHop(c.threadId)?.attempts}`);
  check('C: error is classified as a recoverable network fault', !!cErr?.recoverable && /network error/i.test(cErr?.error || ''), `recoverable=${cErr?.recoverable} err=${(cErr?.error || '').slice(0, 60)}`);
  check('C: agent flagged error (not api_limit — no HTTP status)', getAgent('cnet').status === 'error', getAgent('cnet').status);

  srvA.close(); srvB.close(); env.cleanup();
  process.exit(check.summary());
}

main().catch(e => { console.error('TEST HARNESS ERROR:', e); env.cleanup(); process.exit(2); });
