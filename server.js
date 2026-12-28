"use strict";
const http = require("http");
const crypto = require("crypto");
const { WebSocketServer, WebSocket } = require("ws");

const PORT = process.env.PORT || 3000;
const GAMES = ["tic", "connect", "rps", "chess", "crown", "checkers", "pong", "famil", "dots", "ships", "quiz", "snake"];
const rooms = new Map();   // code -> room
const tickets = new Map(); // ticket -> صف حریف ناشناس

// امتیازها در فایل ذخیره می‌شوند (روی پلن رایگان Render با هر Deploy پاک می‌شود)
const fs = require("fs");
let players = new Map();
try { players = new Map(JSON.parse(fs.readFileSync("data.json", "utf8"))); } catch {}
let dirty = false;
setInterval(() => {
  if (dirty) fs.writeFile("data.json", JSON.stringify([...players]), () => {});
  dirty = false;
}, 5000).unref();
function world(myId) {
  const groups = new Map();
  for (const [, p] of players) if (p.group) {
    const g = groups.get(p.group) || { name: p.group, icon: p.icon, members: 0, xp: 0 };
    g.members++; g.xp += p.xp; groups.set(p.group, g);
  }
  const all = [...players].sort((a, b) => b[1].xp - a[1].xp);
  const view = ([k, p]) => ({ name: p.name, xp: p.xp, group: p.group, me: k === myId });
  const mine = players.get(myId)?.group;
  return {
    players: all.filter(([, p]) => p.xp > 0).slice(0, 50).map(view),
    groups: [...groups.values()].sort((a, b) => b.xp - a.xp).slice(0, 50),
    team: mine ? all.filter(([, p]) => p.group === mine).map(view) : []
  };
}
// دوستی: فقط با داشتن کد؛ وقتی هر دو طرف کد هم را داشته باشند دوست‌اند
const codeOf = key => crypto.createHash("sha256").update(key).digest("hex").slice(0, 8).toUpperCase();
function friendData(key) {
  const me = players.get(key), mine = codeOf(key), now = Date.now();
  const friends = [], requests = [], invites = [];
  for (const [k, p] of players) {
    if (k === key) continue;
    const code = codeOf(k), added = me.friends.includes(code), addedMe = (p.friends || []).includes(mine);
    const item = { code, name: p.name, xp: p.xp, online: now - (p.seen || 0) < 40000, mutual: added && addedMe };
    if (added) friends.push(item); else if (addedMe) requests.push(item);
    if (item.mutual && p.invite && p.invite.to === mine && now - p.invite.at < 120000)
      invites.push({ code, name: p.name, room: p.invite.room });
  }
  return { myCode: mine, friends, requests, invites };
}
const bosses = new Map(); // گروه -> هیولا
const id = () => crypto.randomBytes(16).toString("hex");
function newCode() {
  let c;
  do c = crypto.randomBytes(3).toString("hex").toUpperCase(); while (rooms.has(c));
  return c;
}
const cleanName = v => String(v || "").trim().slice(0, 20) || "بازیکن";
const cleanGame = v => (GAMES.includes(v) ? v : "tic");
function cleanTime(game, v) {
  const n = Math.floor(Number(v));
  return game === "chess" && n >= 1 && n <= 180 ? n : 0; // 0 یعنی بدون تایم
}
const publicPlayers = room =>
  room.players.map(p => ({ name: p.name, slot: p.slot, connected: !!p.socket }));

function createRoom(game, timeMinutes, anonymous) {
  const room = { code: newCode(), game, timeMinutes, anonymous, players: [], touched: Date.now() };
  rooms.set(room.code, room);
  return room;
}
function addPlayer(room, name) {
  const player = { name, slot: room.players.length + 1, token: id(), socket: null, log: [], count: 0, lastId: 0 };
  room.players.push(player);
  return player;
}
const joinData = (room, p) => ({
  code: room.code, roomCode: room.code, game: room.game, timeMinutes: room.timeMinutes,
  playerToken: p.token, slot: p.slot, players: publicPlayers(room)
});

function send(player, msg) {
  // حرکت‌ها شماره می‌خورند و نگه داشته می‌شوند تا بعد از قطعی دوباره فرستاده شوند
  if (msg.type === "move") {
    msg = { ...msg, n: ++player.count };
    player.log.push(msg);
    if (player.log.length > 300) player.log.shift();
  }
  if (player.socket && player.socket.readyState === WebSocket.OPEN) player.socket.send(JSON.stringify(msg));
}

function reply(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  });
  res.end(JSON.stringify(data));
}
function readBody(req) {
  return new Promise(resolve => {
    let raw = "";
    req.on("data", c => { raw += c; if (raw.length > 10000) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(raw) || {}); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const route = req.method + " " + url.pathname;
  if (req.method === "OPTIONS") return reply(res, 200, {});
  if (route === "GET /" || route === "GET /health") return reply(res, 200, { ok: true });

  if (route === "GET /search") {
    const norm = v => String(v).replace(/[۰-۹]/g, d => "۰۱۲۳۴۵۶۷۸۹".indexOf(d)).replace(/[٠-٩]/g, d => "٠١٢٣٤٥٦٧٨٩".indexOf(d))
      .replace(/ي/g, "ی").replace(/ك/g, "ک").replace(/آ/g, "ا").replace(/[\s\u200c]/g, "").toLowerCase();
    const q = norm(url.searchParams.get("q") || "");
    const found = q.length < 2 ? [] : [...players].filter(([, p]) => norm(p.name).includes(q)).slice(0, 20)
      .map(([k, p]) => ({ code: codeOf(k), name: p.name, xp: p.xp }));
    return reply(res, 200, { found });
  }
  if (route === "POST /boss") {
    const b = await readBody(req), me = players.get(String(b.id || ""));
    if (!me || !me.group) return reply(res, 400, { error: "اول عضو یک گروه شو." });
    const boss = bosses.get(me.group) || { level: 1, hp: 100, max: 100 };
    bosses.set(me.group, boss);
    let damage = 0, killed = false;
    if (b.attack && Date.now() - (me.hitAt || 0) > 900) {
      me.hitAt = Date.now();
      damage = 3 + crypto.randomInt(8);
      boss.hp -= damage;
      if (boss.hp <= 0) { killed = true; boss.level++; boss.max = 100 * boss.level; boss.hp = boss.max; }
    }
    return reply(res, 200, { ...boss, damage, killed });
  }
  if (route === "POST /players") {
    const b = await readBody(req), key = String(b.id || "");
    if (!/^[0-9a-f]{32}$/.test(key) || (!players.has(key) && players.size >= 5000)) return reply(res, 400, { error: "نامعتبر" });
    let group = String(b.group || "").trim().slice(0, 24), full = false;
    if (group && players.get(key)?.group !== group && [...players.values()].filter(p => p.group === group).length >= 50) {
      group = ""; full = true;
    }
    const old = players.get(key), inv = b.invite;
    players.set(key, {
      hitAt: old?.hitAt,
      friends: Array.isArray(b.friends) ? b.friends.slice(0, 100).map(c => String(c).slice(0, 8)) : [],
      seen: Date.now(),
      invite: inv ? { to: String(inv.to).slice(0, 8), room: String(inv.room).slice(0, 6), at: Date.now() } : old?.invite,
      icon: String(b.icon || "🛡️").slice(0, 4),
      name: cleanName(b.name),
      xp: Math.min(1e7, Math.max(0, Math.floor(Number(b.xp)) || 0)),
      group
    });
    dirty = true;
    return reply(res, 200, { ...world(key), ...friendData(key), full });
  }
  if (route === "POST /rooms") {
    const b = await readBody(req), game = cleanGame(b.game);
    const room = createRoom(game, cleanTime(game, b.timeMinutes), false);
    return reply(res, 200, joinData(room, addPlayer(room, cleanName(b.playerName))));
  }
  if (route === "POST /rooms/join") {
    const b = await readBody(req);
    const room = rooms.get(String(b.roomCode || "").trim().toUpperCase());
    if (!room) return reply(res, 404, { message: "اتاقی با این کد پیدا نشد." });
    if (room.players.length >= 2) return reply(res, 409, { message: "اتاق پر است." });
    const p = addPlayer(room, cleanName(b.playerName));
    room.players.forEach(o => o !== p && send(o, { type: "player_joined", room: { players: publicPlayers(room) } }));
    return reply(res, 200, joinData(room, p));
  }
  if (route === "POST /matchmaking/join") {
    const b = await readBody(req), game = cleanGame(b.game);
    const me = { ticket: id(), name: cleanName(b.playerName), game, time: cleanTime(game, b.timeMinutes), seen: Date.now(), match: null };
    const other = [...tickets.values()].find(t =>
      !t.match && t.game === me.game && t.time === me.time && Date.now() - t.seen < 8000);
    tickets.set(me.ticket, me);
    if (!other) return reply(res, 200, { status: "waiting", ticket: me.ticket });
    const room = createRoom(me.game, me.time, true);
    const first = addPlayer(room, other.name), second = addPlayer(room, me.name);
    // اگر یکی از دو نفر هیچ‌وقت وصل نشد (صفحه را بسته)، دیگری منتظر نماند
    setTimeout(() => {
      if (first.joined === second.joined) return;
      send(first.joined ? first : second, { type: "move", from: "server", payload: JSON.stringify({ type: "leave" }) });
    }, 12000);
    other.match = joinData(room, first);
    me.match = joinData(room, second);
    return reply(res, 200, { status: "matched", ticket: me.ticket, match: me.match });
  }
  if (route === "GET /matchmaking/status") {
    const t = tickets.get(url.searchParams.get("ticket"));
    if (!t) return reply(res, 404, { error: "جستجو منقضی شده است. دوباره تلاش کن." });
    t.seen = Date.now();
    return reply(res, 200, t.match ? { status: "matched", match: t.match } : { status: "waiting" });
  }
  if (route === "DELETE /matchmaking/cancel") {
    tickets.delete(url.searchParams.get("ticket"));
    return reply(res, 200, { ok: true });
  }
  reply(res, 404, { error: "مسیر پیدا نشد." });
});

const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 16 * 1024 });
wss.on("connection", (ws, req) => {
  const q = new URL(req.url, "http://x").searchParams;
  const room = rooms.get(q.get("roomCode"));
  const player = room && room.players.find(p => p.token === q.get("token"));
  if (!player) return ws.close(1008, "invalid room");
  if (player.socket) player.socket.terminate();
  player.socket = ws;
  player.joined = true;
  ws.missed = 0;
  ws.on("pong", () => (ws.missed = 0));
  ws.on("error", () => {});
  const others = () => room.players.filter(p => p !== player);

  send(player, { type: "connected", room: { players: publicPlayers(room) } });
  const after = Number(q.get("after")) || 0;
  player.log.filter(m => m.n > after).forEach(m => ws.send(JSON.stringify(m)));
  others().forEach(o => send(o, { type: "player_connected", room: { players: publicPlayers(room) } }));

  ws.on("message", raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m) return;
    ws.missed = 0;
    if (m.type === "ping") return ws.send('{"type":"pong"}');
    if (m.id) {
      ws.send(JSON.stringify({ type: "ack", id: m.id }));
      if (m.id <= player.lastId) return; // تکراری
      player.lastId = m.id;
    }
    room.touched = Date.now();
    // from عمداً شماره‌ی جایگاه است تا دو بازیکن هم‌نام با هم اشتباه نشوند
    // داده‌ی لحظه‌ای بازی‌های زنده: نه شماره می‌خورد و نه ذخیره می‌شود
    if (m.type === "live") others().forEach(o => {
      if (o.socket && o.socket.readyState === WebSocket.OPEN && o.socket.bufferedAmount < 2000)
        o.socket.send(JSON.stringify({ type: "live", from: "slot:" + player.slot, payload: m.payload }));
    });
    else if (m.type === "move") others().forEach(o => send(o, { type: "move", from: "slot:" + player.slot, payload: m.payload }));
    else if (m.type === "chat" && !room.anonymous)
      others().forEach(o => send(o, { type: "chat", name: player.name, text: String(m.text || "").slice(0, 240) }));
  });
  ws.on("close", () => {
    if (player.socket !== ws) return;
    player.socket = null;
    others().forEach(o => send(o, { type: "player_disconnected", room: { players: publicPlayers(room) } }));
  });
});

// زنده نگه داشتن اتصال‌ها و پاک‌کردن اتاق‌ها و جستجوهای رهاشده
setInterval(() => {
  wss.clients.forEach(ws => {
    if (++ws.missed > 3) return ws.terminate(); // حدود ۳۰ ثانیه بی‌پاسخی
    ws.ping();
  });
  const now = Date.now();
  for (const [k, t] of tickets) if (now - t.seen > 60000) tickets.delete(k);
  for (const [code, r] of rooms)
    if (r.players.every(p => !p.socket) && now - r.touched > 30 * 60000) rooms.delete(code);
}, 10000);

server.listen(PORT, () => console.log("Game Land server on port " + PORT));
