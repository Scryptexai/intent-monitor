/**
 * Shared E2E harness for the Intent Monitor test suite.
 *
 * All server modules read config (DB path, runtime mode) at import time, so a
 * test MUST call uniqueDbEnv() BEFORE dynamically importing anything under
 * server/. This module imports nothing from server/, so importing it is safe
 * and does not open a database.
 *
 * Design goals: no running HTTP server, no API keys, no network — a fake
 * OpenAI-compatible provider returns scripted JSON in-process. Fully
 * deterministic (optional "hold" mode gives a controllable in-flight window).
 */
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

let dbSeq = 0;

/** Point every server module at a throwaway DB + quiet, deterministic env. Call before importing server/. */
export function uniqueDbEnv({ mode = 'live', extra = {} } = {}) {
  const tmpDb = path.join(os.tmpdir(), `intent-test-${process.pid}-${Date.now()}-${dbSeq++}.db`);
  process.env.DATABASE_PATH = tmpDb;
  process.env.RUNTIME_MODE = mode;
  process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL || 'warn';
  process.env.HERMES_HOME = path.join(os.tmpdir(), `no-hermes-${process.pid}`);
  process.env.HERMES_HOMES = '';
  process.env.COMPANY_AUTO_SYNC = 'false';
  process.env.COMPANY_ADOPT_ROSTER = 'false';
  // Point the company config cache at a throwaway path so a turn never inherits
  // the repo's real data/company/ snapshot (its aliases + observed_default_model
  // would otherwise inject phantom fallback candidates into every chain).
  process.env.COMPANY_CACHE_DIR = `${tmpDb}-nocompany`;
  Object.assign(process.env, extra);
  return {
    dbPath: tmpDb,
    cleanup() { for (const s of ['', '-wal', '-shm']) { try { fs.rmSync(tmpDb + s, { force: true }); } catch { /* ignore */ } } },
  };
}

/** Tiny assertion collector that prints PASS/FAIL lines and yields a failure count. */
export function makeCheck() {
  const results = [];
  const check = (name, cond, detail = '') => {
    results.push({ name, ok: !!cond, detail });
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  };
  check.results = results;
  check.summary = () => {
    const failed = results.filter(r => !r.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    return failed.length;
  };
  return check;
}

/** Resolve to fn()'s first truthy value, or null on timeout (never rejects on timeout). */
export function poll(fn, { timeoutMs = 8000, everyMs = 50 } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let v;
      try { v = fn(); } catch (e) { return reject(e); }
      if (v) return resolve(v);
      if (Date.now() - started > timeoutMs) return resolve(null);
      setTimeout(tick, everyMs);
    };
    tick();
  });
}

/**
 * Default scripted "model": branch on the request body to act like a delegating
 * executive, a leaf worker, or a synthesizer. `delegateTo` lists sub-agent ids
 * this fake will delegate to when they appear in the "Available sub-agents" line.
 */
export function makeScript({ delegateTo = [], tag = '' } = {}) {
  return (body) => {
    const text = JSON.stringify(body);
    if (/Synthesize/i.test(text)) return { reply: `[synth${tag ? ':' + tag : ''}] consolidated.`, delegations: [] };
    for (const sub of delegateTo) {
      if (text.includes(`Available sub-agents: `) && text.includes(sub)) {
        return { reply: `Delegating to ${sub}.`, delegations: [{ to: sub, message: `work item for ${sub}` }] };
      }
    }
    return { reply: `[leaf${tag ? ':' + tag : ''}] done.`, delegations: [] };
  };
}

/**
 * Start a fake OpenAI-compatible provider on a random port.
 *   script(body) → { reply, delegations }   (wrapped into the OpenAI response shape)
 *   hold=true    → responses are held until releaseAll()/setHold(false)/close(),
 *                  giving a deterministic in-flight window to cancel within.
 *   status/headers → force an HTTP error or inject rate-limit headers.
 * Exposes `requests` (parsed bodies, each tagged with the model asked for).
 */
export function fakeProvider({ script = makeScript(), hold = false, status = 200, headers = {} } = {}) {
  const requests = [];
  let held = hold;
  let curScript = script;
  let curStatus = status;
  let curHeaders = headers;
  const pending = [];

  const respond = (res, body) => {
    const inner = curScript(body);
    const payload = { choices: [{ message: { content: JSON.stringify(inner) } }], usage: { total_tokens: 12 } };
    try {
      res.writeHead(curStatus, { 'content-type': 'application/json', ...curHeaders });
      res.end(curStatus >= 400 ? JSON.stringify({ error: { message: `injected HTTP ${curStatus}` } }) : JSON.stringify(payload));
    } catch { /* client aborted — socket already closed */ }
  };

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
      requests.push({ model: body.model, at: Date.now(), body });
      if (held) pending.push({ res, body });
      else respond(res, body);
    });
    req.on('aborted', () => { /* turn cancelled; drop any pending entry for this res */ });
  });

  const ready = new Promise(r => server.listen(0, '127.0.0.1', r));

  const releaseAll = () => { while (pending.length) { const { res, body } = pending.shift(); respond(res, body); } };

  return {
    ready,
    get baseUrl() { return `http://127.0.0.1:${server.address().port}/v1`; },
    requests,
    setScript(fn) { curScript = fn; },
    setStatus(s, h = {}) { curStatus = s; curHeaders = h; },
    setHold(v) { held = v; if (!v) releaseAll(); },
    releaseAll,
    pendingCount() { return pending.length; },
    close() { try { server.close(); } catch { /* ignore */ } releaseAll(); },
  };
}

/** Register a fake provider entry (keyless) so runtime/providers accept it. */
export function registerFake(PROVIDERS, name, baseUrl, extra = {}) {
  PROVIDERS[name] = { label: `Fake ${name}`, baseUrl, auth: 'bearer', keyless: true, apiMode: 'chat_completions', models: [{ id: 'fake-model' }], ...extra };
  return PROVIDERS[name];
}

/** Direct row insert for a test agent (bypasses discovery/registry seeding). */
export function seedAgent(db, { id, name = id, role = 'worker', parentId = null, subAgents = [], provider = 'fake', model = 'fake-model', baseUrl = '', modelAlias = '', operational = 1, systemPrompt = `You are ${name}.` }) {
  db.prepare(`
    INSERT INTO agents (id, name, role, emoji, parent_id, sub_agents, provider, model_name, model_alias, base_url, api_key,
                        temperature, max_tokens, system_prompt, status, source, operational, last_active)
    VALUES (?, ?, ?, '🤖', ?, ?, ?, ?, ?, ?, '', 0.7, 1024, ?, 'idle', 'local', ?, ?)
  `).run(id, name, role, parentId, JSON.stringify(subAgents), provider, model, modelAlias, baseUrl, systemPrompt, operational, new Date().toISOString());
}
