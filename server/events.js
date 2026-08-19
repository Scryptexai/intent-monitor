import { EventEmitter } from 'node:events';
import { db } from './db.js';

class Bus extends EventEmitter {}
export const bus = new Bus();
bus.setMaxListeners(100);

const PERSISTED = new Set([
  'agent_status_change', 'delegation', 'api_limit_warning', 'error',
  'hop_update', 'thread_update', 'circuit_breaker', 'telegram',
  'fallback', 'mode_change', 'company_sync',
]);

const insertEvent = db.prepare('INSERT INTO events (event, data, ts) VALUES (?, ?, ?)');

/** Emit a realtime event: broadcast to WS subscribers + persist for audit. */
export function emit(event, data) {
  const payload = { event, data, timestamp: new Date().toISOString() };
  if (PERSISTED.has(event)) {
    try { insertEvent.run(event, JSON.stringify(data), payload.timestamp); } catch { /* audit best-effort */ }
  }
  bus.emit('event', payload);
}

export function recentEvents(limit = 100) {
  return db.prepare('SELECT event, data, ts FROM events ORDER BY id DESC LIMIT ?').all(limit)
    .map(r => ({ event: r.event, data: JSON.parse(r.data), timestamp: r.ts }));
}
