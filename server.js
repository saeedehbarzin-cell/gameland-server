'use strict';
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const app = express();
// Allow the Game Land site hosted on a different domain to call this API.
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '32kb' }));
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
const PORT = Number(process.env.PORT || 10000);
const rooms = new Map();

// Accept the game IDs currently sent by the Game Land website.
const supportedGames = new Set(['tic', 'connect', 'rps', 'chess', 'crown', 'checkers']);
function makeCode() { return crypto.randomBytes(3).toString('hex').toUpperCase(); }
function cleanName(v) { return String(v || 'بازیکن').trim().slice(0, 24) || 'بازیکن'; }
function publicRoom(room) {
  return {
    code: room.code,
    game: room.game,
    players: [...room.players.values()].map((p, i) => ({ name: p.name, connected: p.connected, slot: i + 1 }))
  };
}
function send(ws, data) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data)); }
function broadcast(room, data, except) {
  for (const p of room.players.values()) if (p.ws && p.ws !== except) send(p.ws, data);
}

app.get('/', (_req, res) => res.json({ service: 'Game Land Realtime', status: 'ok', websocket: '/ws' }));
app.get('/health', (_req, res) => res.json({ service: 'Game Land Realtime', status: 'ok', rooms: rooms.size }));

app.post('/rooms', (req, res) => {
  const game = String(req.body?.game || '').toLowerCase();
  const name = cleanName(req.body?.playerName);
  if (!supportedGames.has(game)) return res.status(400).json({ error: 'این بازی پشتیبانی نمی‌شود.' });
  let code;
  do { code = makeCode(); } while (rooms.has(code));
  const token = crypto.randomBytes(24).toString('hex');
  const room = { code, game, players: new Map(), createdAt: Date.now() };
  room.players.set(token, { token, name, connected: false, ws: null });
  rooms.set(code, room);
  res.json({ code, roomCode: code, game, playerToken: token, players: publicRoom(room).players, room: publicRoom(room) });
});

app.post('/rooms/join', (req, res) => {
  const code = String(req.body?.roomCode || req.body?.code || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ error: 'اتاق پیدا نشد یا سرور پس از مدتی خاموش و روشن شده است.' });
  if (room.players.size >= 2) return res.status(409).json({ error: 'ظرفیت اتاق تکمیل است.' });
  const token = crypto.randomBytes(24).toString('hex');
  room.players.set(token, { token, name: cleanName(req.body?.playerName), connected: false, ws: null });
  broadcast(room, { type: 'player_joined', room: publicRoom(room) });
  res.json({ code, roomCode: code, game: room.game, playerToken: token, players: publicRoom(room).players, room: publicRoom(room) });
});

wss.on('connection', (ws, req) => {
  const u = new URL(req.url, 'http://localhost');
  const code = (u.searchParams.get('roomCode') || '').toUpperCase();
  const token = u.searchParams.get('token') || '';
  const room = rooms.get(code);
  const player = room?.players.get(token);
  if (!room || !player) {
    send(ws, { type: 'error', message: 'اتاق یا شناسه بازیکن معتبر نیست.' });
    ws.close(1008);
    return;
  }
  player.ws = ws;
  player.connected = true;
  ws.roomCode = code;
  ws.token = token;
  send(ws, { type: 'connected', room: publicRoom(room), yourToken: token });
  broadcast(room, { type: 'player_connected', room: publicRoom(room) }, ws);
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    const currentRoom = rooms.get(ws.roomCode);
    const currentPlayer = currentRoom?.players.get(ws.token);
    if (!currentRoom || !currentPlayer) return;
    if (msg.type === 'chat') {
      const text = String(msg.text || '').trim().slice(0, 300);
      if (text) broadcast(currentRoom, { type: 'chat', name: currentPlayer.name, text, at: Date.now() }, ws);
    } else if (msg.type === 'move') {
      // Relay only; each game's rules and legal-move checks still need implementation.
      broadcast(currentRoom, { type: 'move', from: currentPlayer.name, payload: msg.payload, at: Date.now() }, ws);
    } else if (msg.type === 'ping') {
      send(ws, { type: 'pong', at: Date.now() });
    }
  });
  ws.on('close', () => {
    const r = rooms.get(ws.roomCode);
    const p = r?.players.get(ws.token);
    if (p) {
      p.connected = false;
      p.ws = null;
      broadcast(r, { type: 'player_disconnected', room: publicRoom(r) });
    }
  });
});

// Remove abandoned temporary rooms after six hours.
setInterval(() => {
  const cutoff = Date.now() - 6 * 60 * 60 * 1000;
  for (const [code, room] of rooms) if (room.createdAt < cutoff) rooms.delete(code);
}, 30 * 60 * 1000).unref();

server.listen(PORT, '0.0.0.0', () => console.log(`Game Land server listening on ${PORT}`));
