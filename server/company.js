import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import YAML from 'yaml';
import { ROOT, log } from './config.js';
import { db, getSetting, setSetting } from './db.js';
import { emit } from './events.js';
import { PROVIDERS } from './providers.js';
import { hermesLocalGatewayUrl, hermesProviderConfig, redactConfig, hermesGatewayApiKey } from './hermesConfig.js';
import { refreshAgentContexts } from './agents.js';

/**
 * INTENT COMPANY OS connector.
 * Syncs the source-of-truth from github.com/Scryptexai/intent-company (branch master):
 *   agents/registry.yaml        → agent roster (adopted into the monitor)
 *   config/model-routing.yaml   → semantic aliases, tiers, Hermes local gateway
 *   config/workflow.yaml        → job state machine
 *   config/authority.yaml       → approval gates
 *   config/company-stage.yaml   → stage gate
 *   state/intent_os.db          → real jobs / approvals / artifacts / claims / audit
 *   state/events.jsonl          → real event stream
 *   docs/AGENT_HERMES_ARCHITECTURE.md → reference doc
 */

/**
 * Locate a local company checkout WITHOUT hardcoding an absolute path.
 * Detection is by content (does it contain agents/registry.yaml?) rather than
 * by a fixed location, so the monitor works from any install directory.
 */
function discoverCompanyCheckout() {
  if (process.env.COMPANY_LOCAL_PATH) return process.env.COMPANY_LOCAL_PATH;
  const repoName = String(process.env.COMPANY_REPO || 'Scryptexai/intent-company').split('/').pop();
  const home = process.env.HOME || '';
  const candidates = [
    path.join(ROOT, '..', repoName),
    path.join(process.cwd(), '..', repoName),
    home && path.join(home, repoName),
    home && path.join(home, 'work', repoName),
    home && path.join(home, 'src', repoName),
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (fs.existsSync(path.join(c, 'agents', 'registry.yaml'))) return c; } catch { /* skip */ }
  }
  return '';
}

/** Extra config roots to scan for agent registries — any directory, any machine. */
export const CONFIG_ROOTS = String(process.env.CONFIG_ROOTS || '')
  .split(',').map(s => s.trim()).filter(Boolean);

export const COMPANY = {
  repo: process.env.COMPANY_REPO || 'Scryptexai/intent-company',
  branch: process.env.COMPANY_BRANCH || 'master',
  localPath: discoverCompanyCheckout(), // prefer live local state
};

// Cache location is overridable so a read-only install directory can keep its
// mutable company snapshot elsewhere (and so tests stay hermetic, pointing this
// at a throwaway path instead of reading the repo's real data/company/).
const CACHE_DIR = process.env.COMPANY_CACHE_DIR || path.join(ROOT, 'data', 'company');
const FILES = [
  'agents/registry.yaml',
  'config/model-routing.yaml',
  'config/workflow.yaml',
  'config/authority.yaml',
  'config/company-stage.yaml',
  'config/automation-policy.yaml',
  'state/intent_os.db',
  'state/events.jsonl',
  'docs/AGENT_HERMES_ARCHITECTURE.md',
];

let parsed = { registry: null, routing: null, workflow: null, authority: null, stage: null, automation: null };

function ghToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  try { return execSync('gh auth token 2>/dev/null', { timeout: 5000 }).toString().trim(); } catch { return ''; }
}

async function fetchFile(relPath) {
  // Prefer a local checkout when configured (live state, no network)
  if (COMPANY.localPath) {
    const p = path.join(COMPANY.localPath, relPath);
    if (fs.existsSync(p)) return fs.readFileSync(p);
  }
  const token = ghToken();
  const headers = { 'user-agent': 'intent-monitor', accept: 'application/vnd.github.raw' };
  if (token) headers.authorization = `Bearer ${token}`;
  const url = `https://api.github.com/repos/${COMPANY.repo}/contents/${relPath}?ref=${COMPANY.branch}`;
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  } catch (fetchErr) {
    // Fallback: gh CLI (handles proxies/custom CAs/auth transparently)
    try {
      return execSync(
        `gh api "repos/${COMPANY.repo}/contents/${relPath}?ref=${COMPANY.branch}" -H "Accept: application/vnd.github.raw"`,
        { timeout: 30000, maxBuffer: 32 * 1024 * 1024 },
      );
    } catch {
      throw new Error(`fetch ${relPath}: ${fetchErr.message}`);
    }
  }
}

async function headCommit() {
  try {
    const token = ghToken();
    const headers = { 'user-agent': 'intent-monitor', accept: 'application/vnd.github+json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(`https://api.github.com/repos/${COMPANY.repo}/commits/${COMPANY.branch}`, { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const c = await res.json();
    return { sha: c.sha?.slice(0, 10), message: c.commit?.message?.split('\n')[0], date: c.commit?.committer?.date, author: c.commit?.author?.name };
  } catch { return null; }
}

// ── Sync ─────────────────────────────────────────────────────────────────────

export async function syncCompany({ adopt = true } = {}) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const fetched = []; const failed = [];
  for (const f of FILES) {
    try {
      const buf = await fetchFile(f);
      const dest = path.join(CACHE_DIR, f.replace(/\//g, '__'));
      fs.writeFileSync(dest, buf);
      fetched.push(f);
    } catch (e) {
      failed.push({ file: f, error: e.message });
    }
  }
  loadParsed();
  const commit = await headCommit();
  const meta = {
    repo: COMPANY.repo, branch: COMPANY.branch, syncedAt: new Date().toISOString(),
    commit, fetched, failed,
    agents: parsed.registry?.agents?.length || 0,
    aliases: Object.keys(parsed.routing?.aliases || {}).length,
  };
  setSetting('company_sync', JSON.stringify(meta));
  registerGatewayProvider();
  let adopted = 0;
  if (adopt === true && parsed.registry?.agents?.length >= 3) adopted = adoptRoster();
  emit('company_sync', { ...meta, adopted });
  log('info', `Company OS synced: ${fetched.length} files, ${meta.agents} agents in registry, adopted=${adopted}`);
  return { ...meta, adopted };
}

const cachePath = (f) => path.join(CACHE_DIR, f.replace(/\//g, '__'));
const readCache = (f) => { const p = cachePath(f); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null; };

export function loadParsed() {
  const y = (f) => { const t = readCache(f); try { return t ? YAML.parse(t) : null; } catch { return null; } };
  parsed = {
    registry: y('agents/registry.yaml'),
    routing: y('config/model-routing.yaml'),
    workflow: y('config/workflow.yaml'),
    authority: y('config/authority.yaml'),
    stage: y('config/company-stage.yaml'),
    automation: y('config/automation-policy.yaml'),
  };
  registerGatewayProvider();
  return parsed;
}

/** Register the Hermes local gateway as a provider, with models from model-routing aliases. */
function registerGatewayProvider() {
  const gw = parsed.routing?.primary_gateway;
  const hermesCfg = hermesProviderConfig();
  const baseUrl = gw?.base_url || hermesLocalGatewayUrl();
  const gatewayApiKey = hermesGatewayApiKey();
  const models = new Set();
  for (const [alias, a] of Object.entries(parsed.routing?.aliases || {})) {
    if (a?.model && a.model !== 'none') models.add(a.model);
  }
  if (parsed.routing?.primary_gateway?.observed_default_model) models.add(parsed.routing.primary_gateway.observed_default_model);
  if (!baseUrl) return;
  PROVIDERS.company_gateway = {
    label: 'Company / Hermes configured gateway',
    baseUrl,
    auth: 'bearer',
    keyless: false,
    envKey: '',
    models: [...models].map(id => ({ id, kind: 'llm' })),
    apiKey: hermesGatewayApiKey(),
    hermesConfig: redactConfig(hermesCfg),
  };
}

// ── Roster adoption ──────────────────────────────────────────────────────────

const EMOJI = [
  [/founder/, '👑'], [/^ceo/, '🧭'], [/^cmo/, '📣'], [/^cto/, '🛠️'], [/^cfo/, '💰'],
  [/research/, '🔬'], [/extract/, '📎'], [/content-strategy/, '🧠'], [/writer/, '✍️'],
  [/visual/, '🎨'], [/platform/, '🪄'], [/review-qa/, '✅'], [/analytics/, '📊'],
  [/account-monitor/, '👁️'], [/event-router/, '🔀'], [/frontend/, '🖥️'],
  [/backend/, '🗄️'], [/infra|security/, '🛡️'], [/technical-qa/, '🧪'],
];
const emojiFor = (id) => (EMOJI.find(([re]) => re.test(id)) || [null, '🤖'])[1];

function aliasModel(alias) {
  const a = parsed.routing?.aliases?.[alias];
  if (!a) {
    // Alias referenced by registry but not defined in model-routing.yaml →
    // gateway behaviour: falls back to the observed default model.
    const def = parsed.routing?.primary_gateway?.observed_default_model;
    return { model: def || alias, tier: null, unresolved: true };
  }
  return { model: a.model && a.model !== 'none' ? a.model : `deterministic (${a.implementation || 'python/sql'})`, tier: a.tier };
}

/** Merge the registry into monitor: update registry fields, PRESERVE local customizations. */
export function adoptRoster() {
  const agents = parsed.registry?.agents || [];
  if (agents.length < 3) return 0;
  const validation = validateCompanyRoster(agents);
  const operationalAgents = agents.filter(a => validation[a.id].operational);
  const ids = new Set(agents.map(a => a.id));
  const operationalIds = new Set(operationalAgents.map(a => a.id));
  const children = {};
  for (const a of operationalAgents) {
    if (a.reports_to && operationalIds.has(a.reports_to)) (children[a.reports_to] ||= []).push(a.id);
  }
  for (const a of operationalAgents) {
    for (const d of a.direct_reports || []) {
      if (operationalIds.has(d) && !(children[a.id] || []).includes(d)) (children[a.id] ||= []).push(d);
    }
  }

  // UPSERT: update registry fields, preserve local provider/model/prompt/temperature
  const upsert = db.prepare(`
    INSERT INTO agents (id, name, role, emoji, parent_id, sub_agents, provider, model_name, model_alias,
                        base_url, api_key, temperature, max_tokens, system_prompt, status, last_active, source)
    VALUES (?, ?, ?, ?, ?, ?, 'hermes', ?, ?, '', '', 0.7, 4096, ?, 'idle', ?, 'registry')
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      role = excluded.role,
      emoji = excluded.emoji,
      parent_id = excluded.parent_id,
      sub_agents = excluded.sub_agents,
      model_name = excluded.model_name,
      model_alias = excluded.model_alias,
      -- PRESERVE LOCAL: provider, base_url, api_key, temperature, max_tokens, system_prompt
      last_active = excluded.last_active,
      source = 'registry'
  `);

  const now = new Date().toISOString();
  for (const a of agents) {
    const check = validation[a.id];
    const { model, tier } = aliasModel(a.model_alias);
    const runtimeModel = model;
    const prompt = [
      `# ${a.name || a.id} (${a.id})`,
      ``,
      `Class: ${a.class} · Authority: ${a.authority}${a.reports_to ? ` · Reports to: ${a.reports_to}` : ''}`,
      `Objective: ${String(a.objective || '').replace(/_/g, ' ')}`,
      `Model alias: ${a.model_alias}${tier !== null ? ` (tier ${tier})` : ''} → ${runtimeModel}`,
      a.workspace ? `Workspace: ${a.workspace}` : '',
      ``,
      `CAN: ${(a.can || []).join(', ')}`,
      `CANNOT: ${Array.isArray(a.cannot) ? a.cannot.join(', ') : a.cannot || '-'}`,
      ``,
      (children[a.id] || []).length
        ? `You delegate to your direct reports: ${children[a.id].join(', ')}. Respond with JSON {"reply": "...", "delegations": [{"to": "<sub-agent-id>", "message": "...", "context": {}}]}.`
        : `You are a leaf agent — do the work yourself. Respond with JSON {"reply": "...", "delegations": []}.`,
      ``,
      `Delegation protocol: 1 owner per artifact, provenance preserved, approval gates enforced outside the drafting worker, never silently downgrade high-risk work.`,
    ].filter(Boolean).join('\n');

    upsert.run(
      a.id, a.name || a.id, a.class || 'worker', emojiFor(a.id),
      a.reports_to && operationalIds.has(a.reports_to) ? a.reports_to : null,
      JSON.stringify(children[a.id] || []),
      runtimeModel, a.model_alias || '', prompt, now,
    );
    db.prepare('UPDATE agents SET operational = ?, validation_json = ? WHERE id = ?')
      .run(check.operational ? 1 : 0, JSON.stringify(check), a.id);
  }

  // Rows not in the current registry. These used to be DELETEd outright — which
  // silently destroyed locally-seeded agents, their hops and their threads, and
  // contradicted the README's "read-only" promise. Default is now a soft mark:
  // the row survives and stays inspectable. Destructive pruning is opt-in.
  const all = db.prepare('SELECT id FROM agents').all();
  const stale = all.map(x => x.id).filter(id => !ids.has(id));
  const prune = process.env.COMPANY_PRUNE_STALE === 'true' && process.env.COMPANY_CANONICAL === 'true';
  if (stale.length && prune) {
    const marks = stale.map(() => '?').join(',');
    db.prepare(`DELETE FROM hops WHERE from_agent IN (${marks}) OR to_agent IN (${marks})`).run(...stale, ...stale);
    db.prepare(`DELETE FROM agents WHERE id IN (${marks})`).run(...stale);
    db.prepare('DELETE FROM threads WHERE id NOT IN (SELECT DISTINCT thread_id FROM hops)').run();
    log('warn', `Pruned ${stale.length} agent row(s) not in the registry (COMPANY_PRUNE_STALE=true)`);
  } else if (stale.length) {
    const marks = stale.map(() => '?').join(',');
    db.prepare(`UPDATE agents SET operational = 0 WHERE id IN (${marks})`).run(...stale);
    log('info', `${stale.length} agent row(s) not in the registry kept but marked non-operational (set COMPANY_PRUNE_STALE=true to remove)`);
  }

  const notLocal = agents.filter(a => validation[a.id].operational && !validation[a.id].locallyRunnable);
  if (notLocal.length) {
    log('info', `${notLocal.length} agent(s) have a valid contract but a workspace absent from this node — registered, not locally runnable. Map paths with WORKSPACE_MAP / WORKSPACE_ROOTS.`);
  }

  // Root for user messages: the CEO executive per organization block
  const org = parsed.registry?.organization || {};
  const root = ids.has(org.ceo) ? org.ceo : (ids.has('cmo-executive') ? 'cmo-executive' : agents[0].id);
  setSetting('root_agent', root);
  // Context is already represented by the canonical registry prompt and company sync snapshot.
  // Avoid rescanning the entire company knowledge tree once per agent during adoption.
  emit('roster_adopted', { count: operationalAgents.length, root, local_count: stale.length });
  return agents.length;
}

/**
 * Map a registry workspace path onto this machine.
 *
 * The registry records absolute paths from the machine that authored it
 * (e.g. /home/dev/intent). On any other host those do not exist, which used to
 * make every agent fail its contract. Translate instead of rejecting:
 *   WORKSPACE_MAP=/home/dev=/Users/sam/work,/srv/old=/srv/new
 *   WORKSPACE_ROOTS=/Users/sam/work,/opt/projects     (basename lookup)
 * Returns the resolved local path, or null when it genuinely is not here.
 */
export function resolveWorkspace(ws) {
  if (!ws) return null;
  try { if (fs.existsSync(ws)) return ws; } catch { /* fall through */ }

  for (const pair of String(process.env.WORKSPACE_MAP || '').split(',').map(s => s.trim()).filter(Boolean)) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const from = pair.slice(0, eq).replace(/\/$/, '');
    const to = pair.slice(eq + 1);
    if (ws === from || ws.startsWith(`${from}/`)) {
      const mapped = path.join(to, path.relative(from, ws));
      try { if (fs.existsSync(mapped)) return mapped; } catch { /* skip */ }
    }
  }
  for (const root of String(process.env.WORKSPACE_ROOTS || '').split(',').map(s => s.trim()).filter(Boolean)) {
    const cand = path.join(root, path.basename(ws));
    try { if (fs.existsSync(cand)) return cand; } catch { /* skip */ }
  }
  return null;
}

/**
 * Validate the roster on TWO independent axes.
 *
 * Previously these were fused into one `operational` bit that included
 * fs.existsSync(workspace) and a hardcoded /home/dev/... regex — so a perfectly
 * valid roster was declared non-operational on any other machine, hidden from
 * the default view, and then deleted by adoptRoster. That single expression was
 * the root cause of both "~90% of agents inactive" and "universal deploy broken".
 *
 *   contractValid   — portable, pure data: identity/role/rules/model/reports_to
 *   locallyRunnable — per-node: can this machine actually reach the workspace
 *
 * An agent is registered and manageable when its CONTRACT is valid. Only
 * execution requires locallyRunnable. Nothing is ever deleted for being remote.
 */
function validateCompanyRoster(agents) {
  const out = {};
  const known = new Set(agents.map(a => a.id));
  for (const a of agents) {
    const human = a.id === 'founder-interface' || String(a.authority || '').toUpperCase() === 'FOUNDER';
    const contract = {
      identity: !!(a.id && a.name),
      role: !!(a.class && a.authority && a.objective),
      rules: !!((a.can && a.can.length) || a.cannot),
      model: !!a.model_alias,
      reportsToValid: !a.reports_to || known.has(a.reports_to),
    };
    const contractValid = Object.values(contract).every(Boolean);
    const resolvedWorkspace = a.workspace ? resolveWorkspace(a.workspace) : null;
    const locallyRunnable = !a.workspace || resolvedWorkspace !== null;
    const operational = !human && contractValid;

    out[a.id] = {
      operational,
      human,
      contractValid,
      locallyRunnable,
      workspace: a.workspace || null,
      resolvedWorkspace,
      checks: { ...contract, workspaceResolved: locallyRunnable },
      reason: human
        ? 'Founder is a human authority, not an AI agent.'
        : !contractValid
          ? `incomplete contract: ${Object.entries(contract).filter(([, v]) => !v).map(([k]) => k).join(', ')}`
          : locallyRunnable
            ? 'contract complete'
            : `contract complete, but workspace "${a.workspace}" is not on this node (set WORKSPACE_MAP/WORKSPACE_ROOTS to map it)`,
    };
  }
  return out;
}

// ── Views ────────────────────────────────────────────────────────────────────

export function companyOverview() {
  const meta = JSON.parse(getSetting('company_sync', 'null'));
  const registry = (parsed.registry?.agents || []).map(a => {
    const am = aliasModel(a.model_alias);
    return {
      id: a.id, name: a.name, class: a.class, authority: a.authority,
      reportsTo: a.reports_to || null, modelAlias: a.model_alias,
      model: am.model, tier: am.tier, aliasUnresolved: !!am.unresolved,
      objective: String(a.objective || '').replace(/_/g, ' '),
      workspace: a.workspace || null, emoji: emojiFor(a.id),
    };
  });
  return {
    repo: COMPANY.repo, branch: COMPANY.branch, localPath: COMPANY.localPath || null,
    sync: meta,
    organization: parsed.registry?.organization || null,
    registry,
    routing: parsed.routing ? {
      gateway: parsed.routing.primary_gateway,
      rules: parsed.routing.routing_rules || parsed.routing.rules || null,
      fallbackChain: parsed.routing.fallback_chain || null,
      aliases: Object.entries(parsed.routing.aliases || {}).map(([id, a]) => ({
        id, tier: a.tier, purpose: (a.purpose || a.implementation || '').replace(/_/g, ' '),
        model: a.model || 'none', fallback: a.fallback || null,
      })).sort((x, y) => (x.tier ?? 9) - (y.tier ?? 9)),
    } : null,
    workflow: parsed.workflow || null,
    authority: parsed.authority || null,
    stage: parsed.stage || null,
    automation: parsed.automation || null,
    hasDoc: !!readCache('docs/AGENT_HERMES_ARCHITECTURE.md'),
  };
}

export function companyState() {
  const out = { available: false, jobs: [], approvals: [], artifacts: [], claims: [], auditCount: 0, events: [] };
  const dbPath = COMPANY.localPath && fs.existsSync(path.join(COMPANY.localPath, 'state/intent_os.db'))
    ? path.join(COMPANY.localPath, 'state/intent_os.db')
    : cachePath('state/intent_os.db');
  if (fs.existsSync(dbPath)) {
    try {
      const sdb = new DatabaseSync(dbPath, { readOnly: true });
      out.jobs = sdb.prepare('SELECT job_id, owner_agent, state, risk, payload, attempts, claimed_by, last_error, created_at, updated_at FROM jobs ORDER BY updated_at DESC LIMIT 100').all()
        .map(j => ({ ...j, payload: safeJSON(j.payload) }));
      out.approvals = sdb.prepare('SELECT * FROM approvals ORDER BY created_at DESC LIMIT 50').all();
      out.artifacts = sdb.prepare('SELECT artifact_id, artifact_type, status, version, created_at, substr(content, 1, 240) AS preview FROM artifacts ORDER BY created_at DESC LIMIT 50').all();
      out.claims = sdb.prepare('SELECT claim_id, artifact_id, claim, source, confidence, review_result FROM claims ORDER BY rowid DESC LIMIT 50').all();
      out.auditCount = sdb.prepare('SELECT COUNT(*) c FROM audit').get().c;
      out.audit = sdb.prepare('SELECT entity_type, entity_id, action, actor, created_at FROM audit ORDER BY created_at DESC LIMIT 30').all();
      sdb.close();
      out.available = true;
    } catch (e) { out.error = e.message; }
  }
  const evPath = COMPANY.localPath && fs.existsSync(path.join(COMPANY.localPath, 'state/events.jsonl'))
    ? path.join(COMPANY.localPath, 'state/events.jsonl')
    : cachePath('state/events.jsonl');
  if (fs.existsSync(evPath)) {
    out.events = fs.readFileSync(evPath, 'utf8').split('\n').filter(Boolean).slice(-50).map(safeJSON).filter(Boolean).reverse();
  }
  return out;
}

export async function testGateway() {
  const gw = parsed.routing?.primary_gateway || { base_url: hermesLocalGatewayUrl() };
  const started = Date.now();
  try {
    const res = await fetch(`${String(gw.base_url).replace(/\/$/, '')}/models`, { signal: AbortSignal.timeout(4000) });
    const body = await res.json().catch(() => ({}));
    return {
      reachable: true, status: res.status, latencyMs: Date.now() - started,
      baseUrl: gw.base_url, defaultModel: gw.observed_default_model || null,
      models: (body.data || []).slice(0, 20).map(m => m.id),
    };
  } catch (e) {
    return {
      reachable: false, error: e.message, baseUrl: gw.base_url,
      defaultModel: gw.observed_default_model || null,
      hint: `Gateway Hermes tidak terjangkau di ${gw.base_url}. Jalankan monitor di host yang sama dengan gateway, atau set HERMES_GATEWAY_URL / tunnel agar alamat ini dapat diakses dari mesin ini.`,
    };
  }
}

export function companyDoc() {
  return readCache('docs/AGENT_HERMES_ARCHITECTURE.md');
}

const safeJSON = (s) => { try { return JSON.parse(s); } catch { return null; } };

/**
 * Fallback chain for a semantic alias, following model-routing.yaml links:
 * e.g. creative_writer → research_reasoner → fallback_reasoner.
 * Returns concrete models (deduped), excluding the starting model.
 */
export function aliasFallbackModels(alias, startModel) {
  const chain = [];
  const seen = new Set([alias]);
  let cur = parsed.routing?.aliases?.[alias];
  while (cur?.fallback && !seen.has(cur.fallback)) {
    seen.add(cur.fallback);
    const next = parsed.routing?.aliases?.[cur.fallback];
    if (next?.model && next.model !== 'none' && next.model !== startModel && !chain.includes(next.model)) {
      chain.push(next.model);
    }
    cur = next;
  }
  // Last resort: gateway default model
  const def = parsed.routing?.primary_gateway?.observed_default_model;
  if (def && def !== startModel && !chain.includes(def)) chain.push(def);
  return chain.slice(0, 3);
}

// ── Periodic auto-sync (keeps roster & state fresh from the repo) ───────────
let syncTimer = null;
export function startAutoSync(intervalSec = Number(process.env.COMPANY_SYNC_INTERVAL || 180)) {
  if (syncTimer || !intervalSec) return;
  let lastSha = JSON.parse(getSetting('company_sync', 'null'))?.commit?.sha || null;
  syncTimer = setInterval(async () => {
    try {
      const head = await headCommit();
      if (head?.sha && head.sha === lastSha) return; // nothing new
      const meta = await syncCompany({ adopt: process.env.COMPANY_ADOPT_ROSTER === 'true' });
      lastSha = meta.commit?.sha || lastSha;
    } catch (e) { log('debug', 'auto-sync skipped:', e.message); }
  }, intervalSec * 1000);
  log('info', `Company OS auto-sync every ${intervalSec}s (repo polling)`);
}

// Load any previously synced cache on boot
loadParsed();
