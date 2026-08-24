# INTENT Monitor

INTENT Monitor is a local observability dashboard for an existing Hermes Agent installation on a user's terminal, workstation, or VPS.

Core principles:

- Dynamic discovery, not a static roster.
- Local-first: the monitor reads the user's local Hermes runtime and local filesystem.
- Read-only by default: the installer and server do not change Hermes config, provider, model, skills, memory, profiles, or sessions.
- No universal default provider: HNCSEC, agentrouter, 9router, local gateway, OpenRouter, or any other provider are all treated as whatever the user already configured.
- `intent-company` is an optional example integration, not a locked default setup.
- Monitor data and the monitor SQLite database live on the user's localhost unless the user explicitly deploys it differently.

## What the monitor discovers

Default discovery target:

```bash
${HERMES_HOME:-~/.hermes}
```

The monitor reads:

- Default Hermes profile:
  - `~/.hermes/config.yaml`
  - `~/.hermes/skills/`
  - `~/.hermes/memories/`
  - `~/.hermes/state.db`
  - `~/.hermes/sessions/`
- Named Hermes profiles:
  - `~/.hermes/profiles/<name>/config.yaml`
  - `skills/`
  - `memories/`
  - `sessions/`
  - `state.db`
  - gateway/log metadata when present
- Active provider/model/base URL from the existing Hermes config.
- Model aliases and fallback providers already configured in Hermes.
- Skill files and memory files already present on disk.
- Optional project/example roots when the user provides them.

The monitor displays:

- Discovered agent/profile list.
- Profile name and identity metadata when available.
- Provider, model, base URL, aliases, and fallback chain.
- Skill count and skill paths.
- Memory count and memory paths.
- Session/history/state files detected locally.
- Monitor-owned threads/tasks/hops if execution features are used.
- Optional live model list from a provider `/models` endpoint when requested.

## What the monitor does not do by default

The monitor does not:

- Run `hermes config set`.
- Change the user's default provider or model.
- Write provider credentials into Hermes config.
- Modify skills, memory, profiles, or sessions.
- Delete or overwrite existing agents.
- Adopt the `intent-company` roster unless explicitly requested.
- Treat any provider as the universal default.

If the monitor changes the user's Hermes setup without an explicit command, that is a bug.

## Requirements

- Node.js >= 20
- npm
- curl
- Hermes Agent is recommended for full discovery

Hermes Agent:

- Repository: https://github.com/NousResearch/hermes-agent
- Documentation: https://hermes-agent.nousresearch.com/docs

Official Hermes install flow:

```bash
curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash
hermes setup
hermes doctor
```

9router / provider router:

If the user uses 9router or another provider router, configure it in Hermes first. The monitor reads the resulting local Hermes setup.

## Install INTENT Monitor

```bash
cd intent-monitor
./install-universal.sh
npm start
```

The installer:

1. Checks Node/npm/curl.
2. Prints Hermes version/config information if `hermes` is available.
3. Reads the number of local Hermes profiles under `$HERMES_HOME/profiles`.
4. Installs monitor Node dependencies.
5. Creates the monitor `.env` from `.env.example` only if `.env` does not exist.
6. Validates JavaScript syntax.
7. Starts a temporary local monitor and validates `/api/agents` and `/api/discovery`.

The installer does not run `hermes config set` and does not modify the user's Hermes setup.

## Monitor configuration

`.env` configures only the monitor process:

```bash
DASHBOARD_PORT=3001
HERMES_HOME=/path/to/.hermes   # optional, default ~/.hermes
COMPANY_AUTO_SYNC=false
COMPANY_ADOPT_ROSTER=false
```

If Hermes uses the default path, `HERMES_HOME` can remain unset.

## Discovery API

```bash
curl http://127.0.0.1:3001/api/discovery
curl http://127.0.0.1:3001/api/agents
curl http://127.0.0.1:3001/api/providers
curl http://127.0.0.1:3001/v1/models
```

Fetch a model list from a specific provider endpoint:

```bash
curl -X POST http://127.0.0.1:3001/api/discovery/provider-models \
  -H 'content-type: application/json' \
  -d '{"baseUrl":"https://api.example.com/v1","apiKey":"OPTIONAL"}'
```

This only reads `/models` from the given endpoint. It does not change configuration.

## Optional: `intent-company` example integration

`intent-company` can be used as an example source for registry/workflow/state reading.

Default mode:

```bash
COMPANY_AUTO_SYNC=false
COMPANY_ADOPT_ROSTER=false
```

Read metadata from `intent-company` without adopting its roster:

```bash
COMPANY_AUTO_SYNC=true
COMPANY_ADOPT_ROSTER=false
```

Adopt the example roster into the monitor database only when explicitly requested:

```bash
COMPANY_ADOPT_ROSTER=true
```

Roster adoption affects only the monitor's local database view. It does not modify Hermes profiles or Hermes config.

## Run

```bash
cd intent-monitor
npm start
# open http://127.0.0.1:3001
```

## Testing

An in-process end-to-end suite exercises the orchestration guarantees against a
fake OpenAI-compatible provider — no API keys, no network, no running server,
and each file on its own throwaway SQLite database.

```bash
npm test                 # run every test/*.test.mjs, sequentially
npm test -- provider     # run only files whose name matches "provider"
```

Coverage, ordered by risk:

| File | What it proves |
|------|----------------|
| `discovery.test.mjs` | Agents are discovered across several Hermes roots (multi-machine); same-named profiles get collision-safe `name@root-slug` ids and each keeps its own node's config. |
| `provider-swap.test.mjs` | Swapping an agent's provider mid-turn pauses, requeues, and resumes the SAME hop on the new provider — job context preserved, no restart from scratch. |
| `model-hotswap.test.mjs` | The same guarantee for a model change during an active job. |
| `fallback-chain.test.mjs` | When the primary model fails, the configured fallback provider serves the same hop without restarting. |
| `failure-recovery.test.mjs` | 429 → `api_limit` + breaker opens, no auto-retry; 5xx and network faults → recoverable auto-retry with backoff. |
| `crash-recovery.test.mjs` | `recoverQueues()` rebuilds the queues from the durable hops table after a crash (reclaims orphaned hops, resumes lost synthesis, skips vanished agents). |
| `c5-delegation-guard.test.mjs` | Delegations to unknown agents are dropped; real sub-agent delegation + synthesis still complete. |

## Troubleshooting

Agent/profile does not appear:

```bash
curl http://127.0.0.1:3001/api/discovery
```

Then check:

- `HERMES_HOME`
- `~/.hermes/config.yaml`
- `~/.hermes/profiles/*/config.yaml`

Skill or memory counts are empty:

- Check whether the profile has `skills/` or `memories/` directories.
- Some profiles may not have memory files yet.

Model list does not appear:

- Confirm the provider exposes an OpenAI-compatible `/models` endpoint.
- Use `/api/discovery/provider-models` with the provider base URL.
- If the endpoint cannot be reached, the monitor still displays locally configured models.

## Local data

By default, the monitor runs on localhost and stores its own database under the local monitor directory. Hermes data, monitor data, and discovered files remain local to the user's machine unless the user deploys or exposes the service differently.
