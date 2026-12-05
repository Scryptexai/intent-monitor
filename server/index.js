import express from 'express';
import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { config, log, ROOT } from './config.js';
import './db.js';
import { seedAgents, seedDiscoveredHermesAgents, listAgents, setAgentStatus, refreshAgentContexts } from './agents.js';
import { bus } from './events.js';
import { router } from './routes.js';
import { startTelegram } from './telegram.js';
import { syncCompany, startAutoSync } from './company.js';
import { recoverQueues } from './orchestrator.js';

if (process.env.COMPANY_CANONICAL !== 'true') {
  seedAgents();
  setTimeout(() => {
    try { seedDiscoveredHermesAgents(); refreshAgentContexts(); } catch (e) { log('warn', 'Initial discovery failed:', e.message); }
  }, 5000).unref();
}
// Reset transient state from previous run
for (const a of listAgents()) {
  if (['running', 'error', 'api_limit'].includes(a.status)) continue; // keep error states visible after restart
  if (a.status !== 'paused') setAgentStatus(a.agentId, 'idle');
}

// Rebuild the run queues from persisted hops. Without this, work interrupted by
// a restart was stranded: the hop rows survived but nothing re-enqueued them.
try {
  recoverQueues();
} catch (e) {
  log('warn', 'Queue recovery failed:', e.message);
}

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(router);
app.use(express.static(path.join(ROOT, 'public')));
app.get('/', (req, res) => res.sendFile(path.join(ROOT, 'public', 'index.html')));

const server = http.createServer(app);

// ── WebSocket: realtime event stream ────────────────────────────────────────
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ event: 'hello', data: { serverTime: new Date().toISOString() } }));
});
bus.on('event', (payload) => {
  const msg = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(msg);
  }
});

server.listen(config.port, '0.0.0.0', () => {
  log('info', `🎯 INTENT Agent Control Center listening on http://0.0.0.0:${config.port}`);
  log('info', `   REST API: /api/*   WebSocket: /ws   Models: /v1/models`);
  if (process.env.COMPANY_CANONICAL === 'true') {
    setTimeout(() => syncCompany({ adopt: true })
      .then(() => log('info', 'Canonical intent-company roster loaded'))
      .catch(e => log('warn', 'Canonical roster load failed:', e.message)), 1000).unref();
  }
});

startTelegram();

// Optional example integration. Disabled by default so monitor stays read-only
// toward arbitrary Hermes installations. Enable with COMPANY_AUTO_SYNC=true.
if (process.env.COMPANY_AUTO_SYNC === 'true') {
  syncCompany({ adopt: process.env.COMPANY_ADOPT_ROSTER === 'true' })
    .catch(e => log('warn', 'Company OS sync failed (will retry via dashboard):', e.message))
    .finally(() => startAutoSync());
}

// Universal mode re-reads local Hermes state periodically. Canonical company mode
// stays on the company registry and must not reintroduce generic Hermes profiles.
if (process.env.COMPANY_CANONICAL !== 'true') {
  setInterval(() => {
    try {
      seedDiscoveredHermesAgents();
      setImmediate(() => { try { refreshAgentContexts(); } catch (e) { log('warn', 'Dynamic context refresh failed:', e.message); } });
    } catch (e) {
      log('warn', 'Dynamic discovery refresh failed:', e.message);
    }
  }, Number(process.env.DISCOVERY_INTERVAL_MS || 60000)).unref();
}
