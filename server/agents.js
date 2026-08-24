import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { ROOT } from './config.js';
import { db, getSetting } from './db.js';
import { emit } from './events.js';
import { contextForAgent } from './context.js';
import { discoverHermesAgents } from './discovery.js';

const AGENTS_DIR = path.join(ROOT, 'agents');

/** Seed/Upsert agents from agents/(dir)/config.yaml into SQLite (preserves local customizations). */
export function seedAgents() {
  const dirs = fs.readdirSync(AGENTS_DIR).filter(d => {
    const p = path.join(AGENTS_DIR, d);
    return fs.statSync(p).isDirectory() && d !== 'shared' && fs.existsSync(path.join(p, 'config.yaml'));
  });
  const upsert = db.prepare(`
    INSERT INTO agents (id, name, role, emoji, parent_id, sub_agents, provider, model_name,
                        base_url, api_key, temperature, max_tokens, system_prompt, status, last_active, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, 'local')
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      role = excluded.role,
      emoji = excluded.emoji,
      parent_id = excluded.parent_id,
      sub_agents = excluded.sub_agents,
      -- PRESERVE LOCAL: provider, model_name, base_url, api_key, temperature, max_tokens, system_prompt
      last_active = excluded.last_active
  `);
  for (const dir of dirs) {
    const cfg = YAML.parse(fs.readFileSync(path.join(AGENTS_DIR, dir, 'config.yaml'), 'utf8'));
    const promptFile = path.join(AGENTS_DIR, dir, 'system_prompt.md');
    const prompt = fs.existsSync(promptFile) ? fs.readFileSync(promptFile, 'utf8') : '';
    upsert.run(
      cfg.agentId, cfg.name, cfg.role, cfg.emoji || '🤖', cfg.parentId || null,
      JSON.stringify(cfg.subAgents || []),
      cfg.model?.provider || 'openai', cfg.model?.modelName || 'gpt-4o',
      cfg.model?.baseUrl || '', cfg.model?.apiKey || '',
      cfg.model?.temperature ?? 0.7, cfg.model?.maxTokens ?? 4096,
      prompt, new Date().toISOString(),
    );
  }
}

/** Read-only dynamic discovery of Hermes profiles already present on the machine. */
export function seedDiscoveredHermesAgents() {
  const discovered = discoverHermesAgents();
  const upsert = db.prepare(`
    INSERT INTO agents (id, name, role, emoji, parent_id, sub_agents, provider, model_name,
                        base_url, api_key, temperature, max_tokens, system_prompt, status, last_active, source, context_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, 'hermes-profile', ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      role = excluded.role,
      parent_id = excluded.parent_id,
      provider = CASE WHEN agents.dashboard_override = 1 THEN agents.provider ELSE excluded.provider END,
      model_name = CASE WHEN agents.dashboard_override = 1 THEN agents.model_name ELSE excluded.model_name END,
      base_url = CASE WHEN agents.dashboard_override = 1 THEN agents.base_url ELSE excluded.base_url END,
      system_prompt = CASE WHEN agents.dashboard_override = 1 THEN agents.system_prompt ELSE excluded.system_prompt END,
      status = CASE WHEN agents.dashboard_override = 1 THEN agents.status ELSE excluded.status END,
      last_active = excluded.last_active,
      source = excluded.source,
      context_json = excluded.context_json,
      dashboard_override = agents.dashboard_override
  `);
  const now = new Date().toISOString();
  for (const a of discovered) {
    upsert.run(
      a.agentId, a.name, a.role || 'profile', a.emoji || '🤖', a.parentId || null,
      JSON.stringify(a.subAgents || []), a.model.provider || '', a.model.modelName || '',
      a.model.baseUrl || '', a.model.temperature ?? null, a.model.maxTokens ?? null,
      a.systemPrompt || '', a.status || 'discovered', now, JSON.stringify(a.context || {}),
    );
  }
  return discovered.length;
}

const rowToAgent = (r) => r && ({
  agentId: r.id, name: r.name, role: r.role, emoji: r.emoji,
  parentId: r.parent_id, subAgents: JSON.parse(r.sub_agents || '[]'),
  model: {
    provider: r.provider, modelName: r.model_name, baseUrl: r.base_url,
    apiKey: r.api_key, temperature: r.temperature, maxTokens: r.max_tokens,
  },
  modelAlias: r.model_alias || '',
  systemPrompt: r.system_prompt,
  status: r.status, currentTask: r.current_task,
  paused: !!r.paused, injectError: !!r.inject_error,
  source: r.source || 'unknown',
  operational: r.operational === undefined || r.operational === null ? 1 : r.operational,
  nodeId: r.node_id || '',
  validation: JSON.parse(r.validation_json || '{}'),
  context: JSON.parse(r.context_json || '{}'),
  metrics: {
    tokensUsed: r.tokens_used, apiCalls: r.api_calls, errors: r.errors,
    lastActive: r.last_active,
  },
});

export function refreshAgentContexts() {
  const agents = db.prepare('SELECT * FROM agents').all().map(rowToAgent);
  const update = db.prepare('UPDATE agents SET context_json = ? WHERE id = ?');
  for (const agent of agents) {
    if (agent.source === 'hermes-profile' && agent.context?.profilePath) continue;
    update.run(JSON.stringify(contextForAgent(agent)), agent.agentId);
  }
}

export const getAgent = (id) => rowToAgent(db.prepare('SELECT * FROM agents WHERE id = ?').get(id));
export const listAgents = (source = null) => {
  const rows = source
    ? db.prepare('SELECT * FROM agents WHERE source = ? ORDER BY CASE role WHEN \'ceo\' THEN 0 WHEN \'cto\' THEN 1 WHEN \'cmo\' THEN 2 ELSE 3 END, id').all(source)
    : db.prepare('SELECT * FROM agents ORDER BY CASE role WHEN \'ceo\' THEN 0 WHEN \'cto\' THEN 1 WHEN \'cmo\' THEN 2 ELSE 3 END, id').all();
  return rows.map(rowToAgent);
};

export const listOperationalAgents = () => db.prepare(`
  SELECT * FROM agents WHERE operational = 1
  ORDER BY CASE role WHEN 'ceo' THEN 0 WHEN 'cto' THEN 1 WHEN 'cmo' THEN 2 ELSE 3 END, id
`).all().map(rowToAgent);

/** Entry-point agent for user messages (Telegram/dashboard). */
export function rootAgentId() {
  const configured = getSetting('root_agent', null);
  if (configured && getAgent(configured)) return configured;
  for (const cand of ['ceo-executive', 'ceo-1']) if (getAgent(cand)) return cand;
  const top = listAgents().find(a => !a.parentId);
  return top ? top.agentId : 'ceo-1';
}

export function updateAgentConfig(id, patch) {
  const allowed = {
    provider: 'provider', modelName: 'model_name', baseUrl: 'base_url', apiKey: 'api_key',
    temperature: 'temperature', maxTokens: 'max_tokens', systemPrompt: 'system_prompt',
    name: 'name', injectError: 'inject_error', paused: 'paused', modelAlias: 'model_alias',
  };
  const sets = []; const vals = [];
  for (const [k, col] of Object.entries(allowed)) {
    if (patch[k] !== undefined) {
      sets.push(`${col} = ?`);
      vals.push(typeof patch[k] === 'boolean' ? (patch[k] ? 1 : 0) : patch[k]);
    }
  }
  if (!sets.length) return getAgent(id);
  sets.push('dashboard_override = 1');
  vals.push(id);
  db.prepare(`UPDATE agents SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  const agent = getAgent(id);
  emit('agent_config_change', { agentId: id, model: agent.model.modelName, provider: agent.model.provider });
  return agent;
}

export function clearDashboardOverride(id) {
  db.prepare('UPDATE agents SET dashboard_override = 0 WHERE id = ?').run(id);
  return getAgent(id);
}

export function setAgentStatus(id, status, currentTask = null) {
  db.prepare('UPDATE agents SET status = ?, current_task = ?, last_active = ? WHERE id = ?')
    .run(status, currentTask, new Date().toISOString(), id);
  const agent = getAgent(id);
  emit('agent_status_change', {
    agentId: id, status, currentTask,
    model: agent.model.modelName, provider: agent.model.provider,
    timestamp: new Date().toISOString(),
  });
}

export function bumpMetrics(id, { tokens = 0, calls = 0, errors = 0 }) {
  db.prepare('UPDATE agents SET tokens_used = tokens_used + ?, api_calls = api_calls + ?, errors = errors + ?, last_active = ? WHERE id = ?')
    .run(tokens, calls, errors, new Date().toISOString(), id);
}

export function consumeInjectError(id) {
  const row = db.prepare('SELECT inject_error FROM agents WHERE id = ?').get(id);
  if (row?.inject_error) {
    db.prepare('UPDATE agents SET inject_error = 0 WHERE id = ?').run(id);
    return true;
  }
  return false;
}
