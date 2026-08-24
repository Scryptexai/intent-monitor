import fs from 'node:fs';
import path from 'node:path';
import { HERMES_HOME, hermesRoots } from './config.js';

// Optional example integration only. Do not scan a guessed company checkout by default.
const COMPANY_HOME = process.env.COMPANY_LOCAL_PATH || '';
let profileCache = { at: 0, profiles: [] };

const SKIP_DIRS = new Set(['node_modules', '.git', 'browser', 'cache', 'Cache', 'Code Cache', 'GPUCache', 'tmp']);
function walkFiles(root, predicate, out = [], depth = 0) {
  if (!root || !fs.existsSync(root) || depth > 5 || out.length >= 500) return out;
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const p = path.join(root, entry.name);
    if (entry.isDirectory()) walkFiles(p, predicate, out, depth + 1);
    else if (predicate(p)) out.push(p);
    if (out.length >= 500) break;
  }
  return out;
}

function readYamlIdentity(profilePath) {
  const cfg = path.join(profilePath, 'config.yaml');
  if (!fs.existsSync(cfg)) return {};
  const text = fs.readFileSync(cfg, 'utf8');
  const get = (key) => text.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))?.[1]?.trim().replace(/^['"]|['"]$/g, '');
  return { name: get('name'), reportsTo: get('reports_to'), domain: get('domain') };
}

export function discoverHermesProfiles(roots = hermesRoots()) {
  const list = Array.isArray(roots) ? roots : [roots];
  const isDefault = list.join('|') === hermesRoots().join('|');
  if (isDefault && Date.now() - profileCache.at < 30000) return profileCache.profiles;
  const profiles = [];
  for (const hermesHome of list) {
    const root = path.join(hermesHome, 'profiles');
    if (!fs.existsSync(root)) continue;
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const profilePath = path.join(root, e.name);
      const identity = readYamlIdentity(profilePath);
      const skillsPath = path.join(profilePath, 'skills');
      const memoryPath = path.join(profilePath, 'memories');
      const sessionsPath = path.join(profilePath, 'sessions');
      profiles.push({
        profile: e.name,
        profilePath,
        hermesHome,
        name: identity.name || e.name,
        reportsTo: identity.reportsTo || null,
        domain: identity.domain || null,
        skillsPath: fs.existsSync(skillsPath) ? skillsPath : null,
        memoryPath: fs.existsSync(memoryPath) ? memoryPath : null,
        sessionsPath: fs.existsSync(sessionsPath) ? sessionsPath : null,
        skillFiles: walkFiles(skillsPath, p => /SKILL\.md$/.test(p)),
        memoryFiles: walkFiles(memoryPath, p => /\.(md|json|jsonl|ya?ml)$/.test(p)),
        sessionFiles: walkFiles(sessionsPath, p => /\.(json|jsonl|db)$/.test(p)),
      });
    }
  }
  if (isDefault) profileCache = { at: Date.now(), profiles };
  return profiles;
}

function profileForAgent(agentId, profiles) {
  const bare = agentId.split('@')[0];              // tolerate multi-root @slug suffixes
  const exact = profiles.find(p => p.profile === agentId || p.profile === bare);
  if (exact) return exact;
  const short = bare.replace(/-executive$/, '');
  return profiles.find(p => p.profile === `${short}-executive` || p.profile.startsWith(`${short}-`));
}

function companyContext(agentId, companyHome = COMPANY_HOME) {
  const skillsRoot = path.join(companyHome, 'skills');
  const skillFiles = walkFiles(skillsRoot, p => /SKILL\.md$/.test(p));
  const knowledgeFiles = [
    ...walkFiles(path.join(companyHome, 'docs'), p => /\.(md|json|ya?ml)$/.test(p)),
    ...walkFiles(path.join(companyHome, 'memory'), p => /\.(md|json|jsonl|ya?ml)$/.test(p)),
  ];
  return {
    companyRoot: fs.existsSync(companyHome) ? companyHome : null,
    skillsPath: fs.existsSync(skillsRoot) ? skillsRoot : null,
    skillFiles,
    knowledgeFiles,
    agentWorkspace: null,
    agentId,
  };
}

export function contextForAgent(agent, { roots = hermesRoots(), companyHome = COMPANY_HOME } = {}) {
  const profiles = discoverHermesProfiles(roots);
  const profile = profileForAgent(agent.agentId, profiles);
  const company = companyContext(agent.agentId, companyHome);
  const skillFiles = [...new Set([...(profile?.skillFiles || []), ...company.skillFiles])].sort();
  const memoryFiles = [...new Set(profile?.memoryFiles || [])].sort();
  const sessionFiles = [...new Set(profile?.sessionFiles || [])].sort();
  return {
    profile: profile?.profile || null,
    profilePath: profile?.profilePath || null,
    identity: { name: profile?.name || agent.name, reportsTo: profile?.reportsTo || agent.parentId || null, domain: profile?.domain || agent.role },
    skills: skillFiles.map(p => path.relative(profile?.profilePath || company.companyRoot || '/', p)),
    skillFiles,
    tools: [],
    memory: { path: profile?.memoryPath || null, files: memoryFiles, fileCount: memoryFiles.length },
    history: { path: profile?.sessionsPath || null, files: sessionFiles, fileCount: sessionFiles.length },
    knowledgeBase: { root: company.companyRoot, files: company.knowledgeFiles, fileCount: company.knowledgeFiles.length },
    discoveredAt: new Date().toISOString(),
  };
}

export function refreshAllContexts(agents, options) {
  return new Map(agents.map(agent => [agent.agentId, contextForAgent(agent, options)]));
}

export { HERMES_HOME, COMPANY_HOME };