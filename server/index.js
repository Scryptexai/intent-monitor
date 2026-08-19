import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { config, log, ROOT } from './config.js';
import './db.js';
import { seedAgents, listAgents, setAgentStatus } from './agents.js';
import { bus } from './events.js';
import { router } from './routes.js';
import { startTelegram } from './telegram.js';
import { syncCompany, startAutoSync } from './company.js';

seedAgents();
// Reset transient state from previous run
for (const a of listAgents()) {
  if (['running', 'error', 'api_limit'].includes(a.status)) continue; // keep error states visible after restart
  if (a.status !== 'paused') setAgentStatus(a.agentId, 'idle');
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
});

startTelegram();

// Best-effort sync of the Intent Company OS source-of-truth on boot + periodic polling
syncCompany({ adopt: true })
  .catch(e => log('warn', 'Company OS sync failed (will retry via dashboard):', e.message))
  .finally(() => startAutoSync());
