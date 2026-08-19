import { PROVIDERS, resolveKey, resolveBaseUrl, authHeaders, trackRateLimit, setRateLimit, endpointHealthy } from './providers.js';
import { canPass, recordSuccess, recordFailure, checkQuota } from './circuitBreaker.js';
import { consumeInjectError, getAgent } from './agents.js';
import { config } from './config.js';
import { getSetting } from './db.js';
import { emit } from './events.js';
import { aliasFallbackModels } from './company.js';

/**
 * Run one agent turn. Returns { reply, delegations[], tokens, engine }.
 * Engine selection (runtime_mode setting: auto | live | sim):
 *   live : always call the real endpoint (errors surface as-is)
 *   sim  : always simulate (demo/dev)
 *   auto : real when an API key exists OR the provider is a keyless gateway
 *          (Hermes local) that responds to health checks; otherwise simulate.
 * Real calls walk the model-routing fallback chain automatically —
 * same message + context, so NO context is lost on fallback.
 */
export async function runAgentTurn(agent, { message, context = {}, phase = 'delegate', childResults = [] }) {
  const provider = agent.model.provider;
  const key = resolveKey(provider, agent.model.apiKey);
  const keyless = !!PROVIDERS[provider]?.keyless;
  const baseUrl = resolveBaseUrl(provider, agent.model.baseUrl);
  const mode = getSetting('runtime_mode', 'auto');

  if (agent.injectError && consumeInjectError(agent.agentId)) {
    const err = new Error(`Rate limit exceeded for ${provider}/${agent.model.modelName} (injected for demo)`);
    err.status = 429;
    err.stack = `${provider === 'openai' ? 'openai.RateLimitError' : 'ProviderRateLimitError'}: 429 Too Many Requests\n    at ${agent.agentId}.chat_completion\n    at Orchestrator.processHop (server/orchestrator.js)\n    reset_in: 300s`;
    err.recoverable = true;
    recordFailure(provider, err);
    simulateQuotaDrain(provider, agent.agentId, true);
    throw err;
  }

  if (!canPass(provider)) {
    const err = new Error(`Circuit breaker OPEN for provider "${provider}" — cooling down`);
    err.status = 429;
    err.recoverable = true;
    err.circuitOpen = true;
    throw err;
  }
  checkQuota(provider);

  let useReal;
  if (mode === 'sim') useReal = false;
  else if (mode === 'live') useReal = true;
  else useReal = !!key || (keyless && await endpointHealthy(baseUrl));

  try {
    const result = useReal
      ? await realTurnWithFallback(agent, { message, context, phase, childResults, key })
      : await simulatedTurn(agent, { message, context, phase, childResults });
    recordSuccess(provider);
    return result;
  } catch (e) {
    recordFailure(provider, e);
    throw e;
  }
}

/** Try the configured model first, then the semantic-alias fallback chain (same context). */
async function realTurnWithFallback(agent, opts) {
  const chain = [agent.model.modelName, ...aliasFallbackModels(agent.modelAlias, agent.model.modelName)];
  let lastErr = null;
  for (let i = 0; i < chain.length; i++) {
    try {
      const result = await realTurn(agent, { ...opts, modelName: chain[i] });
      result.engine = i === 0 ? 'live' : `live·fallback→${chain[i]}`;
      if (i > 0) {
        emit('fallback', {
          agentId: agent.agentId, provider: agent.model.provider,
          from: chain[0], to: chain[i], attempt: i,
          reason: String(lastErr?.message || '').slice(0, 160),
          timestamp: new Date().toISOString(),
        });
      }
      return result;
    } catch (e) {
      lastErr = e;
      // Auth failures won't be fixed by another model — stop walking the chain
      if (e.status === 401 || e.status === 403) break;
    }
  }
  throw lastErr;
}

// ── Real LLM path ────────────────────────────────────────────────────────────

async function realTurn(agent, { message, context, phase, childResults, key, modelName }) {
  const provider = agent.model.provider;
  const model = modelName || agent.model.modelName;
  const base = resolveBaseUrl(provider, agent.model.baseUrl).replace(/\/$/, '');
  const sys = buildSystemPrompt(agent, phase);
  const user = buildUserMessage(agent, { message, context, phase, childResults });

  let text = ''; let tokens = 0;
  if (PROVIDERS[provider]?.auth === 'anthropic') {
    const res = await fetch(`${base}/messages`, {
      method: 'POST',
      headers: { ...authHeaders(provider, key), 'content-type': 'application/json' },
      body: JSON.stringify({
        model, max_tokens: agent.model.maxTokens,
        system: sys, messages: [{ role: 'user', content: user }],
        temperature: agent.model.temperature,
      }),
      signal: AbortSignal.timeout(config.queue.timeout),
    });
    trackRateLimit(provider, res.headers, agent.agentId);
    if (!res.ok) throw await httpError(res, provider);
    const body = await res.json();
    text = body.content?.[0]?.text ?? '';
    tokens = (body.usage?.input_tokens ?? 0) + (body.usage?.output_tokens ?? 0);
  } else {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { ...authHeaders(provider, key), 'content-type': 'application/json' },
      body: JSON.stringify({
        model, max_tokens: agent.model.maxTokens,
        temperature: agent.model.temperature,
        messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
      }),
      signal: AbortSignal.timeout(config.queue.timeout),
    });
    trackRateLimit(provider, res.headers, agent.agentId);
    if (!res.ok) throw await httpError(res, provider);
    const body = await res.json();
    text = body.choices?.[0]?.message?.content ?? '';
    tokens = body.usage?.total_tokens ?? 0;
  }

  const parsed = parseAgentJSON(text, agent);
  return { ...parsed, tokens, engine: 'live' };
}

async function httpError(res, provider) {
  const bodyText = (await res.text().catch(() => '')).slice(0, 400);
  const err = new Error(`${provider} HTTP ${res.status}: ${bodyText || res.statusText}`);
  err.status = res.status;
  err.recoverable = res.status === 429 || res.status >= 500;
  return err;
}

function buildSystemPrompt(agent, phase) {
  let sys = agent.systemPrompt || `You are ${agent.name}.`;
  if (phase === 'synthesize') {
    sys += '\n\nYour sub-agents have completed their tasks. Synthesize their results into one consolidated reply. Return JSON: {"reply": "...", "delegations": []}';
  }
  return sys;
}

function buildUserMessage(agent, { message, context, phase, childResults }) {
  if (phase === 'synthesize') {
    return `Original task:\n${message}\n\nSub-agent results:\n` +
      childResults.map(c => `--- ${c.agent} ---\n${c.reply}`).join('\n\n') +
      '\n\nSynthesize a consolidated answer.';
  }
  const ctx = Object.keys(context || {}).length ? `\n\nContext: ${JSON.stringify(context)}` : '';
  const subs = agent.subAgents.length ? `\n\nAvailable sub-agents: ${agent.subAgents.join(', ')}` : '\n\nYou have no sub-agents — do the work yourself.';
  return `${message}${ctx}${subs}`;
}

function parseAgentJSON(text, agent) {
  const match = text.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const obj = JSON.parse(match[0]);
      const delegations = (obj.delegations || []).filter(d => agent.subAgents.includes(d.to));
      return { reply: obj.reply ?? text, delegations };
    } catch { /* fallthrough */ }
  }
  return { reply: text, delegations: [] };
}

// ── Simulation path ──────────────────────────────────────────────────────────

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const simQuota = {}; // provider → remaining (simulated pool)

function simulateQuotaDrain(provider, agentId, spike = false) {
  if (simQuota[provider] === undefined) simQuota[provider] = 500;
  simQuota[provider] = Math.max(0, simQuota[provider] - (spike ? 40 : 1 + Math.floor(Math.random() * 3)));
  setRateLimit(provider, {
    limit: 500,
    remaining: simQuota[provider],
    resetAt: new Date(Date.now() + 45 * 60000).toISOString(),
  }, agentId);
}

async function simulatedTurn(agent, { message, context, phase, childResults }) {
  await sleep(800 + Math.random() * 1800);
  simulateQuotaDrain(agent.model.provider, agent.agentId);
  const tokens = 180 + Math.floor(Math.random() * 900);

  if (phase === 'synthesize') {
    return { reply: synthReply(agent, message, childResults), delegations: [], tokens, engine: 'sim' };
  }

  // ── Delegating agent: pick relevant direct reports (registry-driven) ──
  const subs = agent.subAgents.map(getAgent).filter(Boolean);
  if (subs.length) {
    const targets = pickTargets(message, subs);
    const delegations = targets.map(s => ({
      to: s.agentId,
      message: reconstructFor(agent, s, message),
      context: { focus: domainOf(s.agentId), delegated_by: agent.agentId, ...context },
    }));
    return {
      reply: `Memahami task. Mendelegasikan ke ${targets.map(t => t.name).join(', ')} sesuai domain masing-masing.`,
      delegations, tokens, engine: 'sim',
    };
  }

  // ── Leaf agent: produce a deliverable ──
  return { reply: leafReply(agent, message), delegations: [], tokens, engine: 'sim' };
}

// Domain classification per agent id (works for the intent-company registry & any similar roster)
const DOMAINS = [
  { id: 'tech', agentRe: /cto|dev|frontend|backend|infra|security|technical|engineer|event-router/, msgRe: /\b(tech|teknis|arsitek|architect|code|kode|bug|deploy|infra|api|server|database|db|security|keamanan|build|implement|develop|fitur|feature|sistem|system|app|aplikasi|frontend|backend|nextjs|migrasi|regression|test|qa)\b/i },
  { id: 'marketing', agentRe: /cmo|research|extract|content|writer|visual|platform|review-qa|analytics|account|social/, msgRe: /\b(market|pemasaran|content|konten|social|sosial|campaign|kampanye|launch|peluncuran|brand|promosi|promo|iklan|ads|audience|blog|post|tweet|thread|riset|trend|artikel|copy|draft|video|visual)\b/i },
  { id: 'finance', agentRe: /cfo|finance/, msgRe: /\b(finance|keuangan|budget|anggaran|biaya|cost|runway|revenue|pendapatan|pricing|harga|unit econom|invest)\b/i },
];
const domainOf = (id) => (DOMAINS.find(d => d.agentRe.test(id)) || { id: 'general' }).id;

// Sub-domain specialization inside a department — score sub-agents by their specialty keywords
const SPECIALTY = [
  [/research/, /\b(riset|research|trend|kompetitor|competitor|evidence|sumber|source|data pasar)\b/i],
  [/extract/, /\b(extract|ekstrak|transkrip|transcript|link|url)\b/i],
  [/content-strategy/, /\b(strategi|strategy|brief|angle|positioning)\b/i],
  [/writer/, /\b(tulis|write|draft|artikel|blog|copy|naskah)\b/i],
  [/visual/, /\b(visual|gambar|image|desain|design|video)\b/i],
  [/platform|social/, /\b(social|sosial|x\b|twitter|facebook|tiktok|youtube|thread|post)\b/i],
  [/review-qa/, /\b(review|qa|kualitas|quality|cek fakta|fact)\b/i],
  [/analytics/, /\b(analytic|metrik|metric|ukur|measure|performa|performance)\b/i],
  [/frontend/, /\b(frontend|ui|ux|nextjs|react|tampilan|halaman|page)\b/i],
  [/backend|data/, /\b(backend|data|database|db|api|migrasi|pipeline|server)\b/i],
  [/infra|security/, /\b(infra|deploy|server|security|keamanan|observab|monitoring|ops)\b/i],
  [/technical-qa|dev/, /\b(test|qa|bug|regression|benchmark|review kode|code review)\b/i],
];

function pickTargets(message, subs) {
  // 1) Executives-with-executives: route by department domain
  const scored = subs.map(s => {
    let score = 0;
    const dom = DOMAINS.find(d => d.agentRe.test(s.agentId));
    if (dom && dom.msgRe.test(message)) score += 3;
    for (const [re, kw] of SPECIALTY) if (re.test(s.agentId) && kw.test(message)) score += 2;
    return { s, score };
  });
  let targets = scored.filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 3).map(x => x.s);
  if (!targets.length) {
    // No clear signal → sensible defaults: first two reports (or the sole one)
    targets = subs.slice(0, Math.min(2, subs.length));
  }
  return targets;
}

function reconstructFor(from, to, message) {
  const obj = firstSentence((to.systemPrompt.match(/Objective: (.+)/) || [])[1] || 'tugas sesuai perannya');
  return `${to.name} (${to.agentId}), delegasi dari ${from.name}: kerjakan bagianmu — ${obj} — untuk task berikut: "${message}". Sertakan hasil, evidence/provenance, confidence, dan blocker bila ada.`;
}

function leafReply(agent, message) {
  const id = agent.agentId;
  const task = message.length > 90 ? message.slice(0, 90) + '…' : message;
  const canned = [
    [/research/, `Riset selesai untuk "${task}". 3 sumber primer terverifikasi, 2 tren relevan teridentifikasi, klaim disimpan dengan evidence + confidence 0.86. Rekomendasi angle terlampir.`],
    [/extract/, `Ekstraksi selesai: konten sumber diambil utuh (teks + metadata + timestamp), tanpa interpolasi. Transkrip tersedia sebagai artifact dengan provenance lengkap.`],
    [/content-strategy/, `Brief terstruktur siap: 3 angle stage-safe, target audiens, klaim yang boleh/tidak boleh dipakai, dan evidence requirement per klaim.`],
    [/writer/, `Master draft selesai (canonical). Struktur: hook → konteks → bukti → CTA. Semua klaim dirujuk ke evidence; menunggu review-qa sebelum gate approval.`],
    [/visual/, `Konsep visual siap: 2 varian gambar konteks-aligned + storyboard video pendek. Belum ada publish — menunggu founder approval sesuai gate.`],
    [/platform/, `Adaptasi platform selesai: varian X (thread 5 post), FB, YT description, TikTok hook. Tone disesuaikan per platform, klaim tetap identik dengan master draft.`],
    [/review-qa/, `Review selesai: factual PASS, brand PASS, safety PASS, 1 klaim di-flag CONFLICT (sumber tidak konsisten) — direkomendasikan eskalasi ke executive.`],
    [/analytics/, `Analisis performa: engagement +12% WoW, CTR stabil. 1 learning proposal disusun untuk siklus berikutnya (append ke learning.jsonl).`],
    [/account-monitor/, `Monitoring: 4 notifikasi terkumpul → 2 event terstruktur di-emit ke event-router. Tidak ada anomali keamanan.`],
    [/event-router/, `Event tervalidasi terhadap schema, dirouting deterministik: TECHNICAL → cto-executive, MARKETING → cmo-executive. Persisted ke events.jsonl (idempotent).`],
    [/frontend/, `Implementasi frontend selesai di workspace /home/dev/intent: komponen + test hijau. PR siap review technical-qa; tidak ada deploy tanpa approval.`],
    [/backend/, `Backend/data task selesai di /home/dev/cif-work: skema dimigrasi (dengan approval), unit test pass, pipeline terverifikasi idempotent.`],
    [/infra|security/, `Audit infra/security selesai: tidak ada port exposure baru, observability OK. 2 rekomendasi hardening diajukan — butuh approval production_change.`],
    [/technical-qa|dev/, `QA engineering selesai: regression suite pass 100%, benchmark stabil. 1 bug minor dilaporkan dengan repro; tidak memblokir release.`],
    [/cfo|finance/, `Analisis keuangan: proyeksi biaya task ini dalam budget, runway tidak terdampak. Skenario best/base/worst disusun; spend butuh approval.`],
  ];
  const hit = canned.find(([re]) => re.test(id));
  return hit ? hit[1] : `${agent.name} menyelesaikan tugas untuk "${task}" — hasil, provenance, dan confidence dilampirkan sebagai artifact.`;
}

function synthReply(agent, message, childResults) {
  const names = childResults.map(c => c.agent).join(', ');
  if (agent.role === 'ceo' || /^ceo/.test(agent.agentId)) {
    return `📋 Ringkasan eksekutif:\n\n${childResults.map(c => `• ${c.agent}: ${firstSentence(c.reply)}`).join('\n')}\n\nSemua departemen telah menyelesaikan bagiannya. Detail lengkap tersedia di audit thread dashboard. Item yang butuh approval founder telah ditandai.`;
  }
  return `Konsolidasi hasil dari ${names}:\n\n${childResults.map(c => `[${c.agent}] ${firstSentence(c.reply)}`).join('\n')}\n\nSemua sub-task selesai, siap dilaporkan ke atasan.`;
}

const firstSentence = (t) => {
  const s = String(t).split(/(?<=[.!?])\s/)[0];
  return s.length > 220 ? s.slice(0, 220) + '…' : s;
};
