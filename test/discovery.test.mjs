/**
 * RISK 1 (correctness of the multi-machine premise) — agent discovery across
 * SEVERAL Hermes roots on one host, standing in for several machines' config
 * homes mounted or configured together (HERMES_HOMES).
 *
 * Constraints under test:
 *   "Do NOT assume single machine — support distributed agents with varying counts"
 *   "Every deployment must be self-discovering (reads configs at boot)"
 *   "Focus on reading the ACTUAL config structure, not assumptions."
 *
 * Two roots each define a profile named `alpha` with DIFFERENT identities and
 * providers. Discovery must surface BOTH — the first keeps the bare id, the
 * second is disambiguated with a stable @root-slug — and each must carry its OWN
 * node's config (name, role, provider, baseUrl), proving we read the real files
 * rather than collapsing same-named agents or assuming one machine.
 *
 * No DB, no server, no network: pure filesystem discovery against temp roots.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeCheck } from './harness.mjs';

const check = makeCheck();

const base = path.join(os.tmpdir(), `intent-discovery-${process.pid}-${Date.now()}`);
const root1 = path.join(base, 'nodeA', '.hermes');   // "machine A" config home
const root2 = path.join(base, 'nodeB', '.hermes');   // "machine B" config home
const fallbackHome = path.join(base, 'solo', '.hermes');

function writeProfile(root, name, cfgYaml, soul = null) {
  const dir = path.join(root, 'profiles', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.yaml'), cfgYaml);
  if (soul != null) fs.writeFileSync(path.join(dir, 'SOUL.md'), soul);
}

function buildFixture() {
  fs.mkdirSync(root1, { recursive: true });
  fs.mkdirSync(root2, { recursive: true });

  // Node A / alpha — research agent on provA1, with an alias + a fallback provider
  writeProfile(root1, 'alpha',
    'identity:\n  name: Alpha One\n  domain: research\n' +
    'model:\n  provider: provA1\n  base_url: http://a1.local:1/v1\n  default: model-a1\n' +
    '  aliases:\n    fast: model-a1-fast\n' +
    'fallback_providers:\n  - provider: fbA1\n    model: model-a1-fb\n    base_url: http://fb1.local:1/v1\n',
    'You are Alpha One. Guard the research pipeline.');
  // Node A / beta — reports_to alpha (parentId), unique name
  writeProfile(root1, 'beta',
    'identity:\n  name: Beta\n  domain: ops\n  reports_to: alpha\n' +
    'model:\n  provider: provB\n  base_url: http://b.local:1/v1\n  default: model-b\n');

  // Node B / alpha — SAME profile name, DIFFERENT identity + provider (the collision)
  writeProfile(root2, 'alpha',
    'identity:\n  name: Alpha Two\n  domain: ops\n' +
    'model:\n  provider: provA2\n  base_url: http://a2.local:2/v1\n  default: model-a2\n');
  // Node B / gamma — unique name
  writeProfile(root2, 'gamma',
    'identity:\n  name: Gamma\n  domain: infra\n' +
    'model:\n  provider: provG\n  base_url: http://g.local:1/v1\n  default: model-g\n');
}

function cleanup() { try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ } }

async function main() {
  // config.js captures HERMES_HOME at import and reads HERMES_HOMES at call time,
  // so set both BEFORE importing (dotenv won't clobber values already present).
  process.env.LOG_LEVEL = process.env.TEST_LOG_LEVEL || 'warn';
  process.env.HERMES_HOME = fallbackHome;
  process.env.HERMES_HOMES = '';

  buildFixture();

  const { hermesRoots, rootSlug, HERMES_HOME } = await import('../server/config.js');
  const { discoverHermesAgents, discoverRuntimeInventory } = await import('../server/discovery.js');

  const S2 = rootSlug(root2);                       // stable disambiguating suffix for node B
  const agents = discoverHermesAgents({ roots: [root1, root2] });
  const byId = Object.fromEntries(agents.map(a => [a.agentId, a]));

  // Each root also surfaces its bare home as a 'default' profile → 6 agents total.
  check('discovered every profile across both roots (6)', agents.length === 6, `count=${agents.length}`);

  // ── Collision-safe IDs: first root keeps the bare name, second is suffixed ──
  check('bare "alpha" exists (first root wins the plain id)', !!byId['alpha'], Object.keys(byId).join(','));
  check(`second root\'s alpha is disambiguated to alpha@${S2}`, !!byId[`alpha@${S2}`], Object.keys(byId).join(','));
  check('the two same-named profiles did NOT collapse into one', !!byId['alpha'] && !!byId[`alpha@${S2}`]);
  check('bare "default" (root1) + suffixed default@slug (root2) both present',
    !!byId['default'] && !!byId[`default@${S2}`], Object.keys(byId).filter(k => k.startsWith('default')).join(','));

  // ── Each agent carries ITS OWN node's real config (not merged, not assumed) ──
  const a1 = byId['alpha'] || {}; const a2 = byId[`alpha@${S2}`] || {};
  check('bare alpha is tagged with root1 (hermesHome)', a1.context?.hermesHome === root1, a1.context?.hermesHome);
  check('bare alpha read node A identity/provider', a1.name === 'Alpha One' && a1.role === 'research' && a1.model?.provider === 'provA1',
    `${a1.name} / ${a1.role} / ${a1.model?.provider}`);
  check('bare alpha read node A base_url from the actual file', a1.model?.baseUrl === 'http://a1.local:1/v1', a1.model?.baseUrl);
  check('bare alpha loaded SOUL.md as its system prompt', /Alpha One/.test(a1.systemPrompt || ''), (a1.systemPrompt || '').slice(0, 30));
  check('alpha@slug is tagged with root2 (hermesHome)', a2.context?.hermesHome === root2, a2.context?.hermesHome);
  check('alpha@slug read node B identity/provider (distinct from node A)',
    a2.name === 'Alpha Two' && a2.role === 'ops' && a2.model?.provider === 'provA2', `${a2.name} / ${a2.role} / ${a2.model?.provider}`);
  check('the collision kept two DISTINCT configs, not a duplicate',
    a1.model?.provider !== a2.model?.provider && a1.name !== a2.name, `${a1.model?.provider} vs ${a2.model?.provider}`);

  // ── Config detail actually parsed: models (default + alias + fallback), parent ──
  const models = a1.context?.configuredModels || [];
  check('bare alpha surfaced default + alias + fallback models',
    ['model-a1', 'model-a1-fast', 'model-a1-fb'].every(m => models.includes(m)), models.join(','));
  check('beta mapped reports_to → parentId', byId['beta']?.parentId === 'alpha', byId['beta']?.parentId);
  check('beta belongs to root1', byId['beta']?.context?.hermesHome === root1, byId['beta']?.context?.hermesHome);
  check('gamma is unique to root2', byId['gamma']?.context?.hermesHome === root2 && byId['gamma']?.role === 'infra',
    `${byId['gamma']?.context?.hermesHome === root2} / ${byId['gamma']?.role}`);

  // ── hermesRoots(): the multi-machine entry point ──
  process.env.HERMES_HOMES = `${root1},${root2}`;
  check('hermesRoots parses the HERMES_HOMES comma-list in order',
    JSON.stringify(hermesRoots()) === JSON.stringify([root1, root2]), JSON.stringify(hermesRoots()));
  process.env.HERMES_HOMES = ` ${root1} , ${root1} `;
  check('hermesRoots trims and de-duplicates repeated roots',
    JSON.stringify(hermesRoots()) === JSON.stringify([root1]), JSON.stringify(hermesRoots()));
  process.env.HERMES_HOMES = '';
  check('hermesRoots falls back to the single HERMES_HOME when unset',
    JSON.stringify(hermesRoots()) === JSON.stringify([HERMES_HOME]), JSON.stringify(hermesRoots()));

  // ── Runtime inventory aggregates across roots ──
  const inv = discoverRuntimeInventory({ roots: [root1, root2] });
  check('inventory counts both roots', inv.counts.roots === 2, `roots=${inv.counts.roots}`);
  check('inventory counts all profiles and agents (6 each)', inv.counts.profiles === 6 && inv.counts.agents === 6,
    `profiles=${inv.counts.profiles} agents=${inv.counts.agents}`);
  check('inventory found the 4 named-profile config.yaml files', inv.counts.configs === 4, `configs=${inv.counts.configs}`);

  cleanup();
  process.exit(check.summary());
}

main().catch(e => { console.error('TEST HARNESS ERROR:', e); cleanup(); process.exit(2); });
