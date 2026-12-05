import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { execFileSync } from 'node:child_process';
import { HERMES_HOME, hermesRoots, rootSlug } from './config.js';

export { HERMES_HOME };

function exists(p) { return !!p && fs.existsSync(p); }
function safeRead(p, enc = 'utf8') { try { return fs.readFileSync(p, enc); } catch { return null; } }
function safeYaml(p) { const t = safeRead(p); if (!t) return null; try { return YAML.parse(t) || null; } catch { return null; } }
function safeJson(p) { const t = safeRead(p); if (!t) return null; try { return JSON.parse(t); } catch { return null; } }

const SKIP_DIRS = new Set(['node_modules', '.git', 'browser', 'cache', 'Cache', 'Code Cache', 'GPUCache', 'tmp']);
function walk(root, predicate, limit = 500, maxDepth = 5) {
  const out = [];
  function rec(dir, depth) {
    if (!exists(dir) || out.length >= limit || depth > maxDepth) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) rec(p, depth + 1);
      else if (predicate(p)) out.push(p);
      if (out.length >= limit) return;
    }
  }
  rec(root, 0);
  return out;
}

function fileStat(p) {
  try {
    const s = fs.statSync(p);
    return { path: p, bytes: s.size, mtime: s.mtime.toISOString() };
  } catch { return null; }
}

function listProfiles(hermesHome = HERMES_HOME) {
  const profilesRoot = path.join(hermesHome, 'profiles');
  const profileDirs = [];
  if (exists(hermesHome)) profileDirs.push({ name: 'default', root: hermesHome, isDefault: true });
  if (exists(profilesRoot)) {
    for (const e of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
      if (e.isDirectory()) profileDirs.push({ name: e.name, root: path.join(profilesRoot, e.name), isDefault: false });
    }
  }
  return profileDirs;
}

function readHermesConfig(profile) {
  const cfg = safeYaml(path.join(profile.root, 'config.yaml')) || {};
  const model = cfg.model || {};
  return {
    raw: cfg,
    model: {
      provider: model.provider || '',
      modelName: model.default || model.model || '',
      baseUrl: model.base_url || model.baseUrl || '',
      apiMode: model.api_mode || model.apiMode || '',
      aliases: model.aliases || {},
      fallbackProviders: Array.isArray(cfg.fallback_providers) ? cfg.fallback_providers.map(x => ({
        provider: x.provider || '', model: x.model || '', baseUrl: x.base_url || x.baseUrl || '', apiMode: x.api_mode || x.apiMode || '',
      })) : [],
    },
  };
}

function discoverModelsForProfile(profileConfig) {
  const models = new Set();
  if (profileConfig.model.modelName) models.add(profileConfig.model.modelName);
  for (const v of Object.values(profileConfig.model.aliases || {})) {
    if (typeof v === 'string') models.add(v.split('/').pop());
    else if (v?.model) models.add(v.model);
  }
  for (const f of profileConfig.model.fallbackProviders) if (f.model) models.add(f.model);
  return [...models].filter(Boolean);
}

export async function fetchProviderModels({ baseUrl, apiKey = '', timeoutMs = 5000 } = {}) {
  if (!baseUrl) return { ok: false, models: [], error: 'no baseUrl' };
  try {
    const headers = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
    const res = await fetch(`${String(baseUrl).replace(/\/$/, '')}/models`, { headers, signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.json().catch(() => ({}));
    const models = Array.isArray(body.data) ? body.data.map(m => m.id || m.name).filter(Boolean) : [];
    return { ok: res.ok, status: res.status, models, source: 'live' };
  } catch (e) {
    return { ok: false, models: [], error: e.message, source: 'live' };
  }
}

function profileAgent(profile, fast = false) {
  const cfg = readHermesConfig(profile);
  const identity = cfg.raw.identity || {};
  const skillsRoot = path.join(profile.root, 'skills');
  const memoryRoot = path.join(profile.root, 'memories');
  const sessionsRoot = path.join(profile.root, 'sessions');
  const stateDb = path.join(profile.root, 'state.db');
  const skills = fast ? [] : walk(skillsRoot, p => /SKILL\.md$/.test(p), 100, 3);
  const memories = fast ? [] : walk(memoryRoot, p => /\.(md|json|jsonl|ya?ml)$/.test(p), 100, 3);
  const sessionFiles = fast ? [] : walk(sessionsRoot, p => /\.(json|jsonl)$/.test(p), 100, 3);
  if (exists(stateDb)) sessionFiles.push(stateDb);
  const gateway = safeJson(path.join(profile.root, 'gateway_state.json')) || null;
  return {
    agentId: profile.name,
    name: identity.name || profile.name,
    role: identity.domain || (profile.isDefault ? 'default' : 'profile'),
    parentId: identity.reports_to || null,
    subAgents: [],
    model: { provider: cfg.model.provider, modelName: cfg.model.modelName, baseUrl: cfg.model.baseUrl, apiKey: '', temperature: null, maxTokens: null },
    modelAlias: '',
    systemPrompt: safeRead(path.join(profile.root, 'SOUL.md')) || '',
    status: exists(path.join(profile.root, 'state/gateway.heartbeat')) ? 'observed' : 'discovered',
    source: 'hermes-profile',
    context: {
      profile: profile.name,
      profilePath: profile.root,
      skills: skills.map(p => path.relative(profile.root, p)),
      skillFiles: skills,
      memory: { path: exists(memoryRoot) ? memoryRoot : null, files: memories, fileCount: memories.length },
      history: { path: exists(sessionsRoot) ? sessionsRoot : null, files: sessionFiles, fileCount: sessionFiles.length },
      tools: [],
      gateway,
      configuredModels: discoverModelsForProfile(cfg),
      fallbackProviders: cfg.model.fallbackProviders,
      discoveredAt: new Date().toISOString(),
    },
    metrics: { tokensUsed: 0, apiCalls: 0, errors: 0, lastActive: null },
  };
}

/**
 * Discover Hermes profile-agents across EVERY configured root (HERMES_HOMES),
 * not just one directory. Profile names are unique per root but may repeat
 * across roots; the first root to claim a name keeps the bare id and later
 * roots are suffixed with a stable @root-slug, so nothing silently overwrites
 * another node's agent when several homes are mounted on one machine.
 */
export function discoverHermesAgents({ roots = hermesRoots(), fast = true } = {}) {
  const tagged = [];
  for (const home of roots) for (const p of listProfiles(home)) tagged.push({ p, home });
  const nameCount = {};
  for (const t of tagged) nameCount[t.p.name] = (nameCount[t.p.name] || 0) + 1;
  const usedBare = new Set();
  return tagged.map(({ p, home }) => {
    const agent = profileAgent(p, fast);
    if (nameCount[p.name] > 1) {
      if (usedBare.has(p.name)) agent.agentId = `${p.name}@${rootSlug(home)}`;
      else usedBare.add(p.name);
    }
    agent.context = { ...agent.context, hermesHome: home };
    return agent;
  });
}

export function discoverRuntimeInventory({ roots = hermesRoots(), extraRoots = [] } = {}) {
  const homeRoots = [...new Set(roots)];
  const profiles = homeRoots.flatMap(home => listProfiles(home).map(p => ({ ...p, hermesHome: home })));
  const agents = discoverHermesAgents({ roots: homeRoots, fast: false });
  const fileRoots = [...homeRoots, ...extraRoots].filter(Boolean).filter(exists);
  const skillFiles = [...new Set(fileRoots.flatMap(r => walk(path.join(r, 'skills'), p => /SKILL\.md$/.test(p))))];
  const memoryFiles = [...new Set(fileRoots.flatMap(r => walk(path.join(r, 'memories'), p => /\.(md|json|jsonl|ya?ml)$/.test(p))))];
  const configFiles = [...new Set(profiles.map(p => path.join(p.root, 'config.yaml')).filter(exists))];
  return {
    hermesHome: homeRoots[0],
    hermesRoots: homeRoots,
    profiles: profiles.map(p => ({ name: p.name, root: p.root, hermesHome: p.hermesHome, config: fileStat(path.join(p.root, 'config.yaml')) })),
    agents,
    counts: { roots: homeRoots.length, profiles: profiles.length, agents: agents.length, skills: skillFiles.length, memories: memoryFiles.length, configs: configFiles.length },
    files: { skills: skillFiles, memories: memoryFiles, configs: configFiles },
    discoveredAt: new Date().toISOString(),
  };
}
