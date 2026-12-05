/**
 * C5 verification — delegation-to-unknown-agent must not hang the thread.
 *
 * Reproduces roster drift: an agent's sub_agents list references an id whose
 * row does not exist (pruned / never seeded). The live path (parseAgentJSON)
 * keeps a delegation as long as its target is in `subAgents`, so the bad target
 * reaches the orchestrator. Before the fix, the child hop sat 'queued' forever
 * (pump() returns silently for a missing agent) and the parent sat
 * 'awaiting_children' → the thread never terminated.
 *
 * Two scenarios, one process:
 *   A (guard)      boss  → ghost-agent (unknown)  ⇒ thread completes as a leaf,
 *                  a delegation_dropped event fires, no child hop is created.
 *   B (regression) boss2 → worker (real sub-agent) ⇒ child hop runs, parent
 *                  synthesizes, thread completes — proves valid delegation still
 *                  works after the guard.
 *
 * Deterministic: a fake OpenAI-compatible server returns scripted JSON, so no
 * network or API key is needed. RUNTIME_MODE=live forces the real path.
 */
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// ── Env must be set BEFORE importing server modules (db.js opens the DB at import) ──
const tmpDb = path.join(os.tmpdir(), `intent-c5-${process.pid}-${Date.now()}.db`);
process.env.DATABASE_PATH = tmpDb;
process.env.RUNTIME_MODE = 'live';
process.env.LOG_LEVEL = 'warn';
process.env.HERMES_HOME = path.join(os.tmpdir(), `no-hermes-${process.pid}`); // keep discovery quiet
process.env.HERMES_HOMES = '';
process.env.COMPANY_AUTO_SYNC = 'false';
process.env.COMPANY_ADOPT_ROSTER = 'false';

const results = [];
const check = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};

// ── Fake OpenAI-compatible provider ────────────────────────────────────────────
function scriptedReply(body) {
  const text = JSON.stringify(body);
  let inner;
  if (/Synthesize/i.test(text)) {
    inner = { reply: '[synth] consolidated result from sub-agents.', delegations: [] };
  } else if (text.includes('ghost-agent')) {
    inner = { reply: 'Delegating to ghost-agent.', delegations: [{ to: 'ghost-agent', message: 'handle the ghost task' }] };
  } else if (text.includes('Available sub-agents: worker')) {
    inner = { reply: 'Delegating to worker.', delegations: [{ to: 'worker', message: 'do the real work' }] };
  } else {
    inner = { reply: '[leaf] task completed by this agent.', delegations: [] };
  }
  return { choices: [{ message: { content: JSON.stringify(inner) } }], usage: { total_tokens: 12 } };
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ data: [{ id: 'fake-model' }] }));
  }
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw); } catch { /* ignore */ }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(scriptedReply(body)));
  });
});

const poll = (fn, { timeoutMs = 8000, everyMs = 100 } = {}) => new Promise((resolve, reject) => {
  const started = Date.now();
  const tick = () => {
    let v; try { v = fn(); } catch (e) { return reject(e); }
    if (v) return resolve(v);
    if (Date.now() - started > timeoutMs) return resolve(null); // timed-out → null (thread hung)
    setTimeout(tick, everyMs);
  };
  tick();
});

async function main() {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  const { db, setSetting } = await import('../server/db.js');
  const { PROVIDERS } = await import('../server/providers.js');
  const { getAgent } = await import('../server/agents.js');
  const { bus } = await import('../server/events.js');
  const orch = await import('../server/orchestrator.js');

  // Register the fake provider (keyless so no key is required).
  PROVIDERS.fake = { label: 'Fake test provider', baseUrl, auth: 'bearer', keyless: true, apiMode: 'chat_completions', models: [{ id: 'fake-model' }] };

  const seed = db.prepare(`
    INSERT INTO agents (id, name, role, emoji, parent_id, sub_agents, provider, model_name, base_url, api_key,
                        temperature, max_tokens, system_prompt, status, source, operational, last_active)
    VALUES (?, ?, ?, '🤖', ?, ?, 'fake', 'fake-model', ?, '', 0.7, 1024, ?, 'idle', 'local', 1, ?)
  `);
  const nowIso = new Date().toISOString();
  // Scenario A: boss delegates to a NON-EXISTENT sub-agent id.
  seed.run('boss', 'Boss', 'ceo', null, JSON.stringify(['ghost-agent']), baseUrl, 'You are Boss.', nowIso);
  // Scenario B: boss2 → worker (worker exists as a real leaf agent).
  seed.run('boss2', 'Boss2', 'ceo', null, JSON.stringify(['worker']), baseUrl, 'You are Boss2.', nowIso);
  seed.run('worker', 'Worker', 'engineer', 'boss2', JSON.stringify([]), baseUrl, 'You are Worker.', nowIso);

  // Capture delegation_dropped events.
  const dropped = [];
  bus.on('event', ({ event, data }) => { if (event === 'delegation_dropped') dropped.push(data); });

  // ── Scenario A: unknown delegation target must NOT hang ──
  setSetting('root_agent', 'boss');
  const a = orch.startThread({ message: 'Scenario A: please handle this task.' });
  const aTerminal = await poll(() => {
    const t = orch.getThread(a.threadId);
    return t && ['completed', 'partial_completion', 'failed'].includes(t.status) ? t : null;
  });

  check('A: thread reached a terminal state (did not hang)', !!aTerminal,
    aTerminal ? `status=${aTerminal.status}` : 'TIMED OUT — thread stuck (hang reproduced)');
  if (aTerminal) {
    check('A: thread completed (leaf fallback, no error)', aTerminal.status === 'completed', `status=${aTerminal.status}`);
    const bossHop = aTerminal.hops.find(h => h.to === 'boss');
    check('A: boss hop is done', bossHop?.status === 'done', `hop=${bossHop?.status}`);
    check('A: boss answered as a leaf (reply preserved)', /Delegating to ghost-agent/.test(bossHop?.response || ''),
      (bossHop?.response || '').slice(0, 60));
    const ghostHop = aTerminal.hops.find(h => h.to === 'ghost-agent');
    check('A: no child hop created for the unknown target', !ghostHop, ghostHop ? `unexpected hop ${ghostHop.hopId}` : 'none');
    check('A: delegation_dropped event emitted for ghost-agent',
      dropped.some(d => (d.targets || []).includes('ghost-agent')), JSON.stringify(dropped));
  }

  // ── Scenario B: valid delegation still works end-to-end ──
  setSetting('root_agent', 'boss2');
  const b = orch.startThread({ message: 'Scenario B: build the real thing.' });
  const bTerminal = await poll(() => {
    const t = orch.getThread(b.threadId);
    return t && ['completed', 'partial_completion', 'failed'].includes(t.status) ? t : null;
  });
  check('B: thread reached a terminal state', !!bTerminal, bTerminal ? `status=${bTerminal.status}` : 'TIMED OUT');
  if (bTerminal) {
    check('B: thread completed', bTerminal.status === 'completed', `status=${bTerminal.status}`);
    const workerHop = bTerminal.hops.find(h => h.to === 'worker');
    check('B: real sub-agent (worker) child hop was created and ran', workerHop?.status === 'done',
      `workerHop=${workerHop?.status || 'MISSING'}`);
    check('B: parent synthesized after children finished', /\[synth\]/.test(bTerminal.finalReply || ''),
      (bTerminal.finalReply || '').slice(0, 40));
    check('B: no unknown target was dropped in this scenario',
      !dropped.some(d => d.threadId === b.threadId), 'clean');
  }

  server.close();
  try { for (const ext of ['', '-wal', '-shm']) fs.rmSync(tmpDb + ext, { force: true }); } catch { /* ignore */ }

  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch(e => { console.error('TEST HARNESS ERROR:', e); server.close(); process.exit(2); });
