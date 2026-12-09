'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { WebSocketServer, WebSocket } = require('ws');

const ACTIONS = new Set(['GET_STATE', 'ACTIVATE_TAB', 'RELOAD_TAB', 'CLOSE_TAB', 'NAVIGATE_TAB', 'OPEN_TAB']);
const ID = /^[a-f0-9-]{36}$/i;
const MAX_BODY = 8192;
const MAX_MESSAGES_PER_MINUTE = 120;

function safeEqual(candidate, expected) {
  const a = Buffer.from(String(candidate || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function reply(res, status, data, headers = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers
  });
  res.end(JSON.stringify(data));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('Request body too large.');
    chunks.push(chunk);
  }
  if (!size) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function parseAiRequest(prompt, snapshot) {
  const value = String(prompt || '').trim().toLowerCase();
  if (!value || value.length > 500) return { action: 'UNKNOWN', reply: 'Yêu cầu không hợp lệ.', params: {} };
  if (/trạng thái|sức khỏe|health|status|kiểm tra/.test(value)) {
    return { action: 'SYSTEM_STATUS', reply: 'Relay online; ' + snapshot.deviceCount + ' thiết bị và ' + snapshot.botCount + ' Bot đang hoạt động.', params: { deviceCount: snapshot.deviceCount, botCount: snapshot.botCount } };
  }
  if (/danh sách.*(thiết bị|slave)|list.*(device|slave)/.test(value)) {
    return { action: 'LIST_SLAVES', reply: 'Có ' + snapshot.deviceCount + ' thiết bị kết nối.', params: {} };
  }
  if (/danh sách.*bot|list.*bot|bot nào/.test(value)) {
    return { action: 'LIST_BOTS', reply: 'Có ' + snapshot.botCount + ' Bot đăng ký.', params: {} };
  }
  if (/xuất.*(csv|báo cáo)|export.*csv/.test(value)) {
    return { action: 'EXPORT_CSV', reply: 'Sử dụng API xuất metadata Bot đã xác thực.', params: {} };
  }
  if (/chạy tất cả|dừng tất cả|thêm bot|khóa user|xóa log|start all|stop all|add bot/.test(value)) {
    return { action: 'REQUIRES_APPROVED_ADAPTER', reply: 'Lệnh điều khiển hàng loạt bị khóa cho đến khi có Bot Agent adapter được phê duyệt.', params: { safe: false } };
  }
  return { action: 'UNKNOWN', reply: 'AI Manager chỉ hỗ trợ kiểm tra trạng thái, liệt kê thiết bị/Bot và xuất metadata.', params: {} };
}

function createRelayServer(options = {}) {
  const token = options.token || process.env.HENDY_RELAY_TOKEN;
  const route = options.path || process.env.HENDY_RELAY_PATH || '/relay';
  const host = options.host || '0.0.0.0';
  const port = Number(options.port ?? process.env.PORT ?? 8787);
  const logger = options.logger || { info() {} };
  if (typeof token !== 'string' || token.length < 32) throw new Error('HENDY_RELAY_TOKEN phải có tối thiểu 32 ký tự.');
  if (!route.startsWith('/') || route.includes('?') || route.includes('#')) throw new Error('HENDY_RELAY_PATH không hợp lệ.');

  const devices = new Map();
  const bots = new Map();
  const deviceSockets = new WeakMap();
  const botSockets = new WeakMap();
  const pending = new Map();
  let closing = false;

  function authorized(req) {
    const header = String(req.headers.authorization || '');
    return header.startsWith('Bearer ') && safeEqual(header.slice(7), token);
  }
  function snapshot() {
    const onlineDevices = Array.from(devices.values(), d => ({ id: d.id, name: d.name, role: d.role, online: true, connectedAt: d.connectedAt, lastSeen: d.lastSeen }));
    const activeBots = Array.from(bots.values(), b => ({ id: b.id, name: b.name, status: b.status, updatedAt: b.updatedAt }));
    return { onlineDevices, activeBots, deviceCount: onlineDevices.length, botCount: activeBots.length };
  }
  function send(socket, packet) {
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(packet));
  }
  function broadcast(packet, except = null) {
    for (const d of devices.values()) if (d.socket !== except) send(d.socket, packet);
  }
  function removeSocket(socket) {
    const deviceId = deviceSockets.get(socket);
    if (deviceId && devices.get(deviceId)?.socket === socket) {
      devices.delete(deviceId);
      broadcast({ type: 'presence', deviceId, online: false });
    }
    const botId = botSockets.get(socket);
    if (botId && bots.get(botId)?.socket === socket) {
      bots.delete(botId);
      broadcast({ type: 'bot_presence', botId, online: false });
    }
    for (const [requestId, p] of pending) {
      if (p.source === socket || p.target === socket) {
        clearTimeout(p.timer);
        pending.delete(requestId);
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;
    if (pathname === '/health' || pathname === '/healthz') {
      return reply(res, 200, { ok: true, service: 'hendy-master-relay', connectedDevices: devices.size, activeBots: bots.size });
    }
    if (req.method === 'GET' && pathname === '/') {
      const candidates = [path.join(__dirname, '..', 'index.html'), path.join(__dirname, 'index.html')];
      const file = candidates.find(p => fs.existsSync(p));
      if (file) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:" });
        return res.end(fs.readFileSync(file));
      }
      return reply(res, 200, { service: 'hendy-master-relay', health: '/health', websocket: route });
    }
    if (!authorized(req)) return reply(res, 401, { error: 'Unauthorized' }, { 'www-authenticate': 'Bearer' });
    if (req.method === 'GET' && pathname === '/api/slaves') return reply(res, 200, snapshot().onlineDevices);
    if (req.method === 'GET' && pathname === '/api/bots') return reply(res, 200, snapshot().activeBots);
    if (req.method === 'GET' && pathname === '/api/ai/capabilities') return reply(res, 200, {
      supported: ['SYSTEM_STATUS', 'LIST_SLAVES', 'LIST_BOTS', 'EXPORT_CSV'],
      disabledUntilBotAdapterApproved: ['START_ALL_BOTS', 'STOP_ALL_BOTS', 'ADD_BOT', 'LOCK_USER', 'CLEAR_LOGS']
    });
    if (req.method === 'GET' && pathname === '/api/bots/export.csv') {
      const rows = [['id', 'name', 'status', 'updatedAt'], ...snapshot().activeBots.map(b => [b.id, b.name, b.status, b.updatedAt])];
      const csv = rows.map(row => row.map(v => '"' + String(v ?? '').replace(/"/g, '""') + '"').join(',')).join('\r\n');
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="hendy-bots.csv"', 'cache-control': 'no-store' });
      return res.end('\uFEFF' + csv);
    }
    if (req.method === 'POST' && pathname === '/api/ai/manage') {
      try {
        const body = await readJson(req);
        return reply(res, 200, { success: true, data: parseAiRequest(body.prompt, snapshot()) });
      } catch (error) {
        return reply(res, 400, { error: error.message || 'Invalid request' });
      }
    }
    if (req.method === 'POST' && pathname === '/api/bots/register') {
      try {
        const body = await readJson(req);
        const id = String(body.id || '');
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error('Bot ID không hợp lệ.');
        const bot = { id, name: String(body.name || 'HENDY Bot').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 80), status: ['RUNNING', 'STOPPED', 'DEGRADED'].includes(body.status) ? body.status : 'RUNNING', updatedAt: new Date().toISOString(), socket: null };
        bots.set(id, bot);
        broadcast({ type: 'bot_presence', botId: id, online: true, name: bot.name, status: bot.status });
        return reply(res, 201, { success: true, bot: { id: bot.id, name: bot.name, status: bot.status, updatedAt: bot.updatedAt } });
      } catch (error) {
        return reply(res, 400, { error: error.message || 'Bot registration failed' });
      }
    }
    return reply(res, 404, { error: 'Not found' });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    let pathname;
    try { pathname = new URL(req.url || '/', 'http://localhost').pathname; } catch { socket.destroy(); return; }
    if (pathname !== route || req.headers.origin || !authorized(req) || closing) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
  });

  wss.on('connection', socket => {
    socket.isAlive = true;
    let rate = { start: Date.now(), count: 0 };
    socket.on('pong', () => { socket.isAlive = true; });
    socket.on('message', raw => {
      const now = Date.now();
      if (now - rate.start >= 60000) rate = { start: now, count: 0 };
      rate.count += 1;
      if (rate.count > MAX_MESSAGES_PER_MINUTE) { socket.close(1008, 'Rate limit exceeded'); return; }
      let msg;
      try { msg = JSON.parse(raw.toString('utf8')); } catch { socket.close(1008, 'Invalid JSON'); return; }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;

      if (msg.type === 'hello') {
        const id = String(msg.deviceId || '');
        if (!ID.test(id)) { socket.close(1008, 'Invalid device id'); return; }
        const old = devices.get(id);
        if (old && old.socket !== socket) old.socket.close(4001, 'Device reconnected');
        const device = { id, name: String(msg.label || 'HENDY Device').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 80), role: ['MASTER', 'MANAGED', 'MONITOR'].includes(msg.role) ? msg.role : 'MANAGED', socket, connectedAt: old?.connectedAt || new Date().toISOString(), lastSeen: new Date().toISOString() };
        devices.set(id, device);
        deviceSockets.set(socket, id);
        for (const peer of devices.values()) if (peer.socket !== socket) send(socket, { type: 'presence', deviceId: peer.id, label: peer.name, role: peer.role, online: true });
        broadcast({ type: 'presence', deviceId: id, label: device.name, role: device.role, online: true }, socket);
        send(socket, { type: 'hello_ack', deviceId: id });
        return;
      }
      if (msg.type === 'heartbeat') {
        const id = deviceSockets.get(socket);
        if (id && devices.get(id)?.socket === socket) devices.get(id).lastSeen = new Date().toISOString();
        send(socket, { type: 'heartbeat_ack', at: Date.now() });
        return;
      }
      if (msg.type === 'bot_register') {
        const id = String(msg.botId || '');
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) { socket.close(1008, 'Invalid bot id'); return; }
        const bot = { id, name: String(msg.name || 'HENDY Bot').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 80), status: ['RUNNING', 'STOPPED', 'DEGRADED'].includes(msg.status) ? msg.status : 'RUNNING', updatedAt: new Date().toISOString(), socket };
        bots.set(id, bot);
        botSockets.set(socket, id);
        broadcast({ type: 'bot_presence', botId: id, online: true, name: bot.name, status: bot.status }, socket);
        send(socket, { type: 'bot_register_ack', botId: id });
        return;
      }
      if (msg.type === 'command') {
        const sourceId = deviceSockets.get(socket);
        const targetId = String(msg.targetDeviceId || '');
        const requestId = String(msg.requestId || '');
        const action = String(msg.action || '');
        const target = devices.get(targetId);
        if (!sourceId || !target || target.socket === socket || !ACTIONS.has(action) || !ID.test(requestId) || pending.has(requestId)) {
          send(socket, { type: 'command_result', requestId, result: { ok: false, error: 'Invalid, unauthorized or offline target.' } });
          return;
        }
        const timer = setTimeout(() => {
          const p = pending.get(requestId);
          if (!p) return;
          pending.delete(requestId);
          send(p.source, { type: 'command_result', requestId, result: { ok: false, error: 'Device command timed out.' } });
        }, 15000);
        timer.unref?.();
        pending.set(requestId, { source: socket, target: target.socket, timer });
        send(target.socket, { type: 'command', requestId, targetDeviceId: targetId, sourceDeviceId: sourceId, action, payload: msg.payload && typeof msg.payload === 'object' && !Array.isArray(msg.payload) ? msg.payload : {} });
        return;
      }
      if (msg.type === 'command_result') {
        const requestId = String(msg.requestId || '');
        const p = pending.get(requestId);
        if (!p || p.target !== socket) return;
        clearTimeout(p.timer);
        pending.delete(requestId);
        const result = msg.result && typeof msg.result === 'object' ? msg.result : { ok: false, error: 'No result' };
        send(p.source, { type: 'command_result', requestId, result });
        return;
      }
      send(socket, { type: 'error', message: 'Unsupported message type.' });
    });
    socket.on('close', () => {
      const id = deviceSockets.get(socket);
      if (id && devices.get(id)?.socket === socket) {
        devices.delete(id);
        broadcast({ type: 'presence', deviceId: id, online: false });
      }
      const botId = botSockets.get(socket);
      if (botId && bots.get(botId)?.socket === socket) {
        bots.delete(botId);
        broadcast({ type: 'bot_presence', botId, online: false });
      }
      for (const [requestId, p] of pending) {
        if (p.source === socket || p.target === socket) { clearTimeout(p.timer); pending.delete(requestId); }
      }
    });
  });

  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (socket.isAlive === false) { socket.terminate(); continue; }
      socket.isAlive = false;
      socket.ping();
    }
  }, 30000);
  heartbeat.unref?.();

  async function listen() {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
    const address = server.address();
    logger.info?.('[HENDY RELAY] listening on ' + address.port + route);
    return address;
  }
  async function close() {
    closing = true;
    clearInterval(heartbeat);
    for (const p of pending.values()) clearTimeout(p.timer);
    pending.clear();
    for (const socket of wss.clients) socket.close(1001, 'Server shutting down');
    devices.clear();
    bots.clear();
    await new Promise(resolve => server.close(() => resolve()));
  }
  return { server, wss, devices, bots, listen, close, snapshot };
}

async function startRelay() {
  const relay = createRelayServer();
  await relay.listen();
  const shutdown = async () => { try { await relay.close(); process.exit(0); } catch { process.exit(1); } };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  return relay;
}

if (require.main === module) {
  startRelay().catch(error => {
    process.stderr.write('[HENDY RELAY] ' + error.message + '\n');
    process.exit(1);
  });
}

module.exports = { createRelayServer, startRelay, parseAiRequest, ACTIONS };
