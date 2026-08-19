# 🎯 INTENT — Agent Control Center

Dashboard orkestrasi **multi-agent hierarkis** dengan **Telegram bot sebagai antarmuka utama** — tersambung langsung ke source-of-truth **[INTENT COMPANY OS](https://github.com/Scryptexai/intent-company)** (`branch master`).

```
User (Telegram)
    ↓
🧭 CEO Executive (Naura) — entry point
    ↓ delegasi
├── 🛠️ CTO (Raka)  ──→ 🖥️ frontend · 🗄️ backend · 🛡️ infra-sec · 🧪 tech-qa
├── 📣 CMO (Alexa) ──→ 🔬 research · 📎 extractor · 🧠 strategy · ✍️ writer
│                       🎨 visual · 🪄 platform · ✅ review-qa · 📊 analytics · 👁️ monitor
├── 💰 CFO (Morgan)
└── 🔀 event-router (Aruna)          👑 founder-interface = approval gate
```

Roster di atas **bukan hard-code** — diadopsi otomatis dari `agents/registry.yaml` repo intent-company saat sync.

**Filosofi:** delegasi hierarkis, transparansi penuh (setiap hop dapat diaudit), resiliensi (error di-capture per-agent tanpa mengganggu komponen lain dan tanpa mengulang chain dari awal).

---

## Quick Start

```bash
npm install
cp .env.example .env      # opsional: isi TELEGRAM_BOT_TOKEN + provider keys
npm start                 # → http://localhost:3001
```

> **Engine mode (selector di header):**
> - **LIVE** — semua call ke endpoint real (Hermes gateway / provider); error tampil apa adanya.
> - **AUTO** *(default)* — real bila API key tersedia **atau** gateway keyless (Hermes `127.0.0.1:20128`) lolos health-check; selain itu simulasi. Di mesin produksi intent-company, mode AUTO otomatis menjadi LIVE.
> - **SIM** — simulasi penuh (demo/dev).
>
> Setiap hop diberi label engine (`⚡ live`, `🧪 sim`, `↩ fallback→model`) — tidak ada aktivitas simulasi yang menyamar sebagai real.
>
> **Fallback tanpa kehilangan konteks:** saat call real gagal, runtime otomatis menjalani
> fallback chain dari `model-routing.yaml` (mis. `creative_writer → research_reasoner → fallback_reasoner → default gateway`)
> dengan **pesan + konteks yang sama persis** — lalu manual switch provider/model + Retry per-hop tetap tersedia.

## Fitur

### Company OS (integrasi `Scryptexai/intent-company@master`)
Berdasarkan `docs/AGENT_HERMES_ARCHITECTURE.md` di repo tersebut:
- **Sync dari GitHub** (tombol di dashboard / otomatis saat boot): menarik
  `agents/registry.yaml`, `config/model-routing.yaml`, `config/workflow.yaml`,
  `config/authority.yaml`, `config/company-stage.yaml`, `state/intent_os.db`, `state/events.jsonl`
- **Adopsi roster**: 19 profil Hermes (founder/ceo/cmo/cto/cfo + workers/specialists) menjadi
  agent monitor — hierarki dari `reports_to`, model dari resolusi `model_alias` → `model-routing.yaml`,
  system prompt dari objective/can/cannot + delegation protocol
- **Model routing view**: alias semantik per tier (T0 deterministic → T4 ceo_reasoner), fallback,
  info **Hermes Local Gateway** (`http://127.0.0.1:20128/v1`, default `cx/gpt-5.6-luna`) + tombol test gateway
- **Job board**: jobs riil dari `state/intent_os.db` dikelompokkan per state machine
  (REQUESTED → … → PUBLISHED/QUARANTINED)
- **Approvals, artifacts, claims, audit, event stream** riil dari state repo
- Provider **`hermes`** terdaftar otomatis dengan model dari routing config —
  agent hasil adopsi live saat monitor dijalankan di mesin yang sama dengan gateway
- `COMPANY_LOCAL_PATH` di `.env`: bila repo intent-company ada di mesin yang sama,
  state dibaca **live dari disk** (bukan snapshot GitHub)

### Agents
- Grid hierarki organisasi, status real-time: 🟢 Running · 🟡 Idle · 🔴 Error · ⚠️ API Limit · ⏸ Paused
- Detail per agent: model, provider, queue depth, last activity, current task
- **Model & Provider switching** — dropdown provider (OpenAI, Anthropic, Qwen/DashScope, Gemini, Grok, Custom), model list dinamis dari `/v1/models` (live bila key tersedia, fallback katalog), Base URL + API Key (masked) manual
- **Test Connection** per agent: base URL reachable → API key valid → model tersedia → sample response + latency
- Pause / Resume, Retry semua error, 💥 Inject Error (chaos demo)

### Delegations (Audit)
- Thread timeline per-hop: `User → CEO → CTO → Dev1 …`
- Setiap hop menyimpan: **pesan asli** vs **pesan rekonstruksi**, context, timestamp, status, attempts, token
- **Error capture spesifik**: hop yang gagal di-highlight dengan pesan + stack trace
- **Retry per-hop** — chain melanjut dari titik gagal, *tidak* diulang dari awal; **Skip** → status `partial_completion`
- Simulator pesan (jalur yang sama persis dengan pesan Telegram)

### Analytics
- Token usage & API calls per agent, hop activity 24 jam
- **API Limit Monitoring**: quota bar per provider (remaining/limit + reset time) dari response header (atau simulasi)
- **Circuit breaker traffic-light** per provider: CLOSED → OPEN (rate limit / failure ratio / quota ≥ threshold) → HALF-OPEN (cooldown / manual-retry probe)

### Config
- Telegram bot: token + allowed user ID, hot-connect dari dashboard (long-polling, tanpa webhook)
- Registry provider + status env key, pengaturan resiliensi

## Telegram Bot

1. Buat bot via **@BotFather**, salin token.
2. Tempel di tab **Config** (atau `TELEGRAM_BOT_TOKEN` di `.env`) → *Save & Connect*.
3. Chat bot Anda: setiap pesan masuk ke **CEO Agent**, didelegasikan ke bawah, dan hasil
   sintesis akhir dibalas otomatis. Semua hop terekam di tab **Delegations**.
4. `TELEGRAM_ALLOWED_USER_ID` membatasi bot hanya untuk Anda.

## API

| Method | Endpoint | Deskripsi |
|---|---|---|
| GET | `/api/agents` | List agent + status + queue depth |
| PUT | `/api/agents/:id/model` | Update model/temperature/maxTokens |
| PUT | `/api/agents/:id/provider` | Update provider/baseUrl/apiKey |
| PUT | `/api/agents/:id/config` | Update system prompt / inject error |
| POST | `/api/agents/:id/test` | Test connection (URL + key + model + sample) |
| GET | `/api/agents/:id/thread` | Hops yang melibatkan agent |
| GET | `/api/agents/:id/queue` | Isi queue agent |
| POST | `/api/agents/:id/retry` | Retry semua hop error milik agent |
| POST | `/api/agents/:id/pause` · `/resume` | Pause / resume |
| GET | `/api/threads` · `/api/threads/:id` | Audit delegasi per-hop |
| POST | `/api/hops/:id/retry` · `/skip` | Retry / skip satu hop |
| POST | `/api/messages` | Simulasikan pesan user → CEO |
| GET | `/api/company` | Registry, model routing, workflow, sync meta |
| POST | `/api/company/sync` | Sync dari GitHub + adopsi roster |
| GET | `/api/company/state` | Jobs/approvals/artifacts/claims/events riil |
| GET | `/api/company/gateway` | Test Hermes local gateway |
| GET | `/api/company/doc` | AGENT_HERMES_ARCHITECTURE.md (synced) |
| GET | `/api/metrics` | Status, token, rate limits, breakers, hourly |
| GET | `/v1/models?provider=&kind=` | Model discovery (live/katalog, filter kind) |
| GET | `/api/telegram` · POST | Status / konfigurasi bot |
| WS | `/ws` | Event stream real-time |

**WebSocket events:** `agent_status_change`, `delegation`, `hop_update`, `thread_update`, `api_limit_warning`, `error`, `circuit_breaker`, `queue_update`, `telegram`.

## Arsitektur

```
server/
├── index.js          Express + WebSocket + static dashboard
├── start.js          Bootstrap (system CA untuk fetch di balik TLS proxy)
├── company.js        Konektor INTENT COMPANY OS (sync GitHub, adopsi roster, state reader)
├── orchestrator.js   Queue per-agent, delegasi, sintesis bubble-up, retry surgical
├── runtime.js        LLM adapters (OpenAI-compatible + Anthropic) & simulation brain (registry-driven)
├── agents.js         Registry (seed dari agents/*/config.yaml → SQLite) + root agent
├── providers.js      Provider registry, /v1/models discovery, connection test, rate-limit headers
├── circuitBreaker.js Traffic-light breaker per provider + exponential backoff + jitter
├── telegram.js       Long-polling bot (tanpa SDK eksternal)
├── routes.js         REST API
├── events.js         Event bus → WS broadcast + audit log (SQLite)
└── db.js             SQLite (node:sqlite, WAL)
```

**Alur eksekusi:** pesan → hop `user→ceo` → agent memproses (`delegate` phase) → JSON `{reply, delegations[]}` → child hops di-enqueue ke sub-agent → saat semua child `done`, parent menjalankan `synthesize` phase → hasil naik ke atas → root hop selesai → reply Telegram.

**Resiliensi:** 429 → agent `api_limit` + breaker OPEN (manual retry = probe half-open, atau switch model/provider); 5xx → auto-retry `MAX_RETRIES`× dengan exponential backoff + jitter; error apa pun → thread `partial_completion`, hop lain tetap jalan.
