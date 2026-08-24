/**
 * RISK 2 (high) — the configured fallback chain must carry a job to a healthy
 * provider WITHOUT restarting it, when the primary model fails.
 *
 * Constraint under test: "Fallback chain must work without restarting from
 * scratch." The configured chain comes from hermesFallbackProviders(), which
 * shells out to the real `hermes` binary: `hermes config get fallback_providers`.
 * We exercise that exact seam by putting a fake `hermes` executable on PATH that
 * advertises a healthy fallback provider — so the production code path runs
 * unmodified. Primary returns persistent 500; the turn must walk the chain to
 * the fallback provider, succeed there, tag the engine as a fallback, and emit a
 * 'fallback' event — all within the SAME hop/thread (no restart).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { uniqueDbEnv, makeCheck, poll, fakeProvider, registerFake, seedAgent, makeScript } from './harness.mjs';

const env = uniqueDbEnv({ mode: 'live' });
const check = makeCheck();

const binDir = path.join(os.tmpdir(), `hermes-bin-${process.pid}-${Date.now()}`);
const savedPath = process.env.PATH;

function installFakeHermes(fallbackBaseUrl) {
  fs.mkdirSync(binDir, { recursive: true });
  const script = `#!/bin/sh
# Fake Hermes CLI: answer only 'config get fallback_providers' with one healthy
# fallback provider; everything else prints nothing (null).
if [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "fallback_providers" ]; then
cat <<'EOF'
- provider: provFallback
  model: fake-model
  base_url: ${fallbackBaseUrl}
EOF
fi
exit 0
`;
  const p = path.join(binDir, 'hermes');
  fs.writeFileSync(p, script, { mode: 0o755 });
  fs.chmodSync(p, 0o755);
  process.env.PATH = `${binDir}${path.delimiter}${savedPath}`;   // resolved by execFileSync at turn time
}

function cleanup() {
  process.env.PATH = savedPath;
  try { fs.rmSync(binDir, { recursive: true, force: true }); } catch { /* ignore */ }
  env.cleanup();
}

async function main() {
  const primaryS = fakeProvider({ status: 500 });                          // always fails
  const fallbackS = fakeProvider({ status: 200, script: makeScript({ tag: 'FB' }) }); // healthy
  await Promise.all([primaryS.ready, fallbackS.ready]);

  installFakeHermes(fallbackS.baseUrl);

  const { db, setSetting } = await import('../server/db.js');
  const { PROVIDERS } = await import('../server/providers.js');
  const { bus } = await import('../server/events.js');
  const orch = await import('../server/orchestrator.js');

  registerFake(PROVIDERS, 'provPrimary', primaryS.baseUrl);
  registerFake(PROVIDERS, 'provFallback', fallbackS.baseUrl);
  seedAgent(db, { id: 'solo', name: 'Solo', role: 'ceo', provider: 'provPrimary', baseUrl: primaryS.baseUrl });
  setSetting('root_agent', 'solo');

  const fallbackEvents = [];
  bus.on('event', (p) => { if (p.event === 'fallback') fallbackEvents.push(p.data); });

  const { threadId, hopId } = orch.startThread({ message: 'Job whose primary model is down.' });

  const done = await poll(() => { const t = orch.getThread(threadId); return t?.status === 'completed' ? t : null; }, { timeoutMs: 8000 });
  check('thread completed via the fallback chain', !!done, done ? 'completed' : orch.getThread(threadId)?.status);

  const hop = orch.getThread(threadId)?.hops.find(h => h.hopId === hopId);
  check('hop is done', hop?.status === 'done', hop?.status);
  check('engine records the fallback (live·fallback→provFallback/…)',
    /fallback/.test(hop?.engine || '') && /provFallback/.test(hop?.engine || ''), hop?.engine);
  check('the SAME hop carried through (no restart, no duplicate)',
    done ? done.hops.filter(h => h.to === 'solo').length === 1 : false,
    `soloHops=${done?.hops.filter(h => h.to === 'solo').length}`);

  check('primary provider was tried and failed (≥1 request, all 500)', primaryS.requests.length >= 1, `primary=${primaryS.requests.length}`);
  check('fallback provider actually served the job', fallbackS.requests.length === 1, `fallback=${fallbackS.requests.length}`);

  check('a "fallback" event was emitted', fallbackEvents.length >= 1, `events=${fallbackEvents.length}`);
  check('fallback event names the healthy target', fallbackEvents.some(e => /provFallback/.test(e.to || '')),
    fallbackEvents[0]?.to);
  check('fallback reason references the primary failure (HTTP 500)',
    fallbackEvents.some(e => /500/.test(e.reason || '')), fallbackEvents[0]?.reason?.slice(0, 40));

  primaryS.close(); fallbackS.close(); cleanup();
  process.exit(check.summary());
}

main().catch(e => { console.error('TEST HARNESS ERROR:', e); cleanup(); process.exit(2); });
