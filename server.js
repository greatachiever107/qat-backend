import express from 'express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import {
  bus,
  start,
  getAllSnapshots,
  markets,
  startMlTracking,
  stopMlTracking,
  getMlState,
  getStatus,
} from './derivClient.js';

const PORT = process.env.PORT || 3001;

const app = express();

// Simple health check — also what Render's health-check pings
app.get('/', (req, res) => {
  res.json({ status: 'ok', markets: markets.size });
});

const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function broadcast(message) {
  const payload = JSON.stringify(message);
  wss.clients.forEach((client) => {
    if (client.readyState === client.OPEN) client.send(payload);
  });
}

wss.on('connection', (client) => {
  console.log('[server] client connected, total:', wss.clients.size);

  // Send full current state immediately so a new client doesn't have to
  // wait for the next tick/cycle to see something — including the current
  // Deriv connection status, which otherwise only gets (re)broadcast the
  // moment it changes and would leave a newly-opened tab stuck showing
  // "connecting" forever if the backend was already connected beforehand.
  client.send(JSON.stringify({ type: 'status', status: getStatus() }));
  client.send(JSON.stringify({ type: 'snapshot', markets: getAllSnapshots() }));
  client.send(JSON.stringify({ type: 'mlState', ...getMlState() }));

  client.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (e) {
      return;
    }

    if (msg.type === 'ml:start' && typeof msg.symbol === 'string') {
      const ok = startMlTracking(msg.symbol);
      if (ok) broadcast({ type: 'mlState', ...getMlState() });
    } else if (msg.type === 'ml:stop') {
      stopMlTracking();
      broadcast({ type: 'mlState', ...getMlState() });
    }
  });

  client.on('close', () => {
    console.log('[server] client disconnected, total:', wss.clients.size);
  });
});

bus.on('status', (status) => broadcast({ type: 'status', status }));
bus.on('markets', (snapshots) => broadcast({ type: 'snapshot', markets: snapshots }));
bus.on('tick', (payload) => broadcast({ type: 'tick', ...payload }));
bus.on('cycle', (payload) => broadcast({ type: 'cycle', ...payload }));
bus.on('phase', (payload) => broadcast({ type: 'phase', ...payload }));
bus.on('accuracy', (payload) => broadcast({ type: 'accuracy', ...payload }));
bus.on('parity', (payload) => broadcast({ type: 'parity', ...payload }));
bus.on('parityAccuracy', (payload) => broadcast({ type: 'parityAccuracy', ...payload }));
bus.on('parityOutcome', (payload) => broadcast({ type: 'parityOutcome', ...payload }));
bus.on('ml', (result) => broadcast({ type: 'ml', result }));
bus.on('classicalMl', (result) => broadcast({ type: 'classicalMl', result }));
bus.on('ensemble', (result) => broadcast({ type: 'ensemble', result }));

server.listen(PORT, () => {
  console.log(`[server] listening on port ${PORT}`);
  start(); // begin the single shared Deriv connection
});
