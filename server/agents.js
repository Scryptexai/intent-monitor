import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { ROOT } from './config.js';
import { db, getSetting } from './db.js';
import { emit } from './events.js';

const AGENTS_DIR = path.join(ROOT, 'agents');

/** Seed agents from agents/(dir)/config.yaml into SQLite (first boot / new agents only). */
export function seedAgents() {
  const dirs = fs.readdirSync(AGENTS_DIR).filter(d => {
    const p = path.join(AGENTS_DIR, d);
    return fs.statSync(p).isDirectory() && d !== 'shared' && fs.existsSync(path.join(p, 'config.yaml'));
  });
  const exists = db.prepare('SELECT id FROM agents WHERE id = ?');
  const insert = db.prepare(`
    INSERT INTO agents (id, name, role, emoji, parent_id, sub_agents, provider, model_name,
                        base_url, api_key, temperature, max_tokens, system_prompt, status, last_active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?)
  `);
  for (const dir of dirs) {
    const cfg = YAML.parse(fs.readFileSync(path.join(AGENTS_DIR, dir, 'config.yaml'), 'utf8'));
    if (exists.get(cfg.agentId)) continue;
    const promptFile = path.join(AGENTS_DIR, dir, 'system_prompt.md');
    const prompt = fs.existsSync(promptFile) ? fs.readFileSync(promptFile, 'utf8') : '';
    insert.run(
      cfg.agentId, cfg.name, cfg.role, cfg.emoji || '🤖', cfg.parentId || null,
      JSON.stringify(cfg.subAgents || []),
      cfg.model?.provider || 'openai', cfg.model?.modelName || 'gpt-4o',
      cfg.model?.baseUrl || '', cfg.model?.apiKey || '',
      cfg.model?.temperature ?? 0.7, cfg.model?.maxTokens ?? 4096,
      prompt, new Date().toISOString(),
    );
  }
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
  metrics: {
    tokensUsed: r.tokens_used, apiCalls: r.api_calls, errors: r.errors,
    lastActive: r.last_active,
  },
});

export const getAgent = (id) => rowToAgent(db.prepare('SELECT * FROM agents WHERE id = ?').get(id));
export const listAgents = () => db.prepare('SELECT * FROM agents ORDER BY CASE role WHEN \'ceo\' THEN 0 WHEN \'cto\' THEN 1 WHEN \'cmo\' THEN 2 ELSE 3 END, id').all().map(rowToAgent);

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
  vals.push(id);
  db.prepare(`UPDATE agents SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  const agent = getAgent(id);
  emit('agent_config_change', { agentId: id, model: agent.model.modelName, provider: agent.model.provider });
  return agent;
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
