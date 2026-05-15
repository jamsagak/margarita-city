const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const clients = new Map();
const LEVEL_SCORE = 1500;
let gameLevel = 'city';
let teamScore = 0;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/margarita-city') urlPath = '/';
  if (urlPath.startsWith('/margarita-city/')) urlPath = urlPath.slice('/margarita-city'.length);
  const filePath = path.join(ROOT, urlPath === '/' ? 'index_police.html' : urlPath);

  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
});

server.on('upgrade', (req, socket) => {
  if (req.headers.upgrade?.toLowerCase() !== 'websocket') {
    socket.destroy();
    return;
  }

  const key = req.headers['sec-websocket-key'];
  const accept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    '',
  ].join('\r\n'));

  const id = crypto.randomUUID().slice(0, 8);
  const client = { id, socket, player: null };
  clients.set(id, client);

  send(client, { type: 'welcome', id });
  send(client, {
    type: 'snapshot',
    players: [...clients.values()].filter(c => c.player).map(c => c.player),
    teamScore,
    level: gameLevel,
  });

  socket.on('data', chunk => {
    const messages = decodeFrames(chunk);
    for (const raw of messages) {
      try {
        handleMessage(client, JSON.parse(raw));
      } catch {
        // Ignore malformed packets from stale browser tabs.
      }
    }
  });

  socket.on('close', () => disconnect(id));
  socket.on('error', () => disconnect(id));
});

function handleMessage(client, msg) {
  if (msg.type === 'join') {
    client.player = {
      id: client.id,
      name: cleanName(msg.name),
      x: 0,
      y: 0,
      angle: 0,
      color: msg.color || '#ff69b4',
      char: msg.char || null,
      weapon: 'Pistola',
      vehicle: false,
      score: 0,
      updatedAt: Date.now(),
    };
    send(client, { type: 'joined', id: client.id });
    broadcast({ type: 'playerJoined', player: client.player }, client.id);
    return;
  }

  if (msg.type === 'state' && client.player) {
    Object.assign(client.player, {
      x: Number(msg.x) || 0,
      y: Number(msg.y) || 0,
      angle: Number(msg.angle) || 0,
      color: msg.color || client.player.color,
      char: msg.char || client.player.char,
      weapon: msg.weapon || client.player.weapon,
      vehicle: !!msg.vehicle,
      score: Math.max(0, Number(msg.score) || client.player.score || 0),
      updatedAt: Date.now(),
    });
    updateTeamScore();
    broadcast({ type: 'state', player: client.player }, client.id);
    return;
  }

  if (msg.type === 'shot' && client.player) {
    broadcast({
      type: 'shot',
      id: client.id,
      x: Number(msg.x) || client.player.x,
      y: Number(msg.y) || client.player.y,
      vx: Number(msg.vx) || 0,
      vy: Number(msg.vy) || 0,
      color: msg.color || '#ff0',
      weapon: msg.weapon || client.player.weapon,
    }, client.id);
  }
}

function disconnect(id) {
  if (!clients.has(id)) return;
  clients.delete(id);
  updateTeamScore();
  broadcast({ type: 'playerLeft', id });
}

function updateTeamScore() {
  const nextScore = [...clients.values()].reduce((sum, client) => sum + (client.player?.score || 0), 0);
  if (nextScore === teamScore) return;
  teamScore = nextScore;
  broadcast({ type: 'teamScore', teamScore, level: gameLevel });
  if (gameLevel === 'city' && teamScore >= LEVEL_SCORE) {
    gameLevel = 'zombie';
    broadcast({
      type: 'levelChange',
      level: gameLevel,
      teamScore,
      text: 'Por culpa de Irvin, que se comio una fruta podrida, el mundo se acabo. Margarita City esta llena de zombies.',
    });
  }
}

function cleanName(value) {
  return String(value || 'Jugador').trim().slice(0, 18) || 'Jugador';
}

function broadcast(msg, exceptId) {
  for (const client of clients.values()) {
    if (client.id !== exceptId) send(client, msg);
  }
}

function send(client, msg) {
  if (client.socket.destroyed) return;
  client.socket.write(encodeFrame(JSON.stringify(msg)));
}

function encodeFrame(text) {
  const payload = Buffer.from(text);
  const header = [];
  header.push(0x81);
  if (payload.length < 126) {
    header.push(payload.length);
  } else if (payload.length < 65536) {
    header.push(126, payload.length >> 8, payload.length & 255);
  } else {
    header.push(127, 0, 0, 0, 0, payload.length >>> 24, payload.length >>> 16, payload.length >>> 8, payload.length & 255);
  }
  return Buffer.concat([Buffer.from(header), payload]);
}

function decodeFrames(buffer) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const first = buffer[offset++];
    const second = buffer[offset++];
    const opcode = first & 0x0f;
    if (opcode === 0x8) return messages;

    let length = second & 0x7f;
    if (length === 126) {
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      length = Number(buffer.readBigUInt64BE(offset));
      offset += 8;
    }

    const masked = Boolean(second & 0x80);
    const mask = masked ? buffer.subarray(offset, offset + 4) : null;
    if (masked) offset += 4;

    const payload = buffer.subarray(offset, offset + length);
    offset += length;

    if (masked) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    }
    messages.push(payload.toString('utf8'));
  }
  return messages;
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Margarita City online en http://localhost:${PORT}`);
});
