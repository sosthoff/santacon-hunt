// SantaCon scavenger hunt — zero-dependency Node server (same API as the Cloudflare Worker).
// Run: node server.js   (Node 18+). Data is kept in data/db.json.
// Optional env: PORT (default 3000), DATA_DIR.
// Teams: POST /api/new {name} -> {code}; then /api/t/<code>/... is that team's game.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC = path.join(__dirname, 'public');

const ITEMS = require('./public/items.json');
const POINTS = {};
ITEMS.nice.forEach((_, i) => (POINTS['n' + i] = 5));
ITEMS.naughty.forEach((_, i) => (POINTS['x' + i] = 10));

// ---------- storage ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
let db = { teams: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch {}
db.teams ||= {};
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, DB_FILE);
  }, 100);
}

// ---------- helpers ----------
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
function newCode() {
  let s = '';
  while (s.length < 12) for (const b of crypto.randomBytes(16)) if (b < 248 && s.length < 12) s += ALPHABET[b % 31];
  return s;
}
const cleanName = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
const hashPin = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');
const key = name => name.trim().toLowerCase();
function score(checks) {
  let nice = 0, naughty = 0, done = 0;
  for (const id in checks) if (checks[id] && POINTS[id]) {
    done++; if (id[0] === 'n') nice += 5; else naughty += 10;
  }
  return { nice, naughty, total: nice + naughty, done };
}
function board(team) {
  return Object.values(team.players)
    .map(p => ({ name: p.name, ...score(p.checks) }))
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
}
function send(res, code, body, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 10000) req.destroy(); });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
function cookies(req) {
  return Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]));
}
function currentPlayer(req, team) {
  const t = cookies(req).sid;
  const k = t && team.sessions[t];
  return k ? team.players[k] : null;
}
const sessionCookie = (code, t, maxAge) => `sid=${t}; HttpOnly; Path=/api/t/${code}/; SameSite=Lax; Max-Age=${maxAge}`;
const NO_TEAM = { error: 'This team link doesn’t exist. Check the link, or start a new team.' };

// ---------- simple rate limit on joins ----------
const attempts = new Map();
function tooMany(ip) {
  const now = Date.now(), a = (attempts.get(ip) || []).filter(t => now - t < 60000);
  a.push(now); attempts.set(ip, a);
  return a.length > 15;
}

// ---------- routes ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/api/new' && req.method === 'POST') {
      const name = cleanName((await readBody(req)).name, 40);
      if (!name) return send(res, 400, { error: 'Give your team a name.' });
      let code; do code = newCode(); while (db.teams[code]);
      db.teams[code] = { name, created: Date.now(), players: {}, sessions: {} }; save();
      return send(res, 200, { code, name });
    }

    const tm = p.match(/^\/api\/t\/([^/]+)(\/.*)$/);
    if (tm) {
      const code = tm[1], route = tm[2], team = db.teams[code];
      if (!team) return send(res, 404, NO_TEAM);

      if (route === '/config' && req.method === 'GET') return send(res, 200, { name: team.name });
      if (route === '/board' && req.method === 'GET') return send(res, 200, board(team));

      if (route === '/join' && req.method === 'POST') {
        if (tooMany(req.socket.remoteAddress)) return send(res, 429, { error: 'Too many tries. Wait a minute.' });
        const { name = '', pin = '' } = await readBody(req);
        const n = cleanName(name, 30);
        if (!n) return send(res, 400, { error: 'Pick a name.' });
        if (!/^\d{4}$/.test(String(pin))) return send(res, 400, { error: 'PIN must be 4 digits.' });
        let pl = team.players[key(n)];
        if (pl) {
          if (hashPin(pin, pl.salt) !== pl.pin) return send(res, 401, { error: 'That name is taken and the PIN doesn’t match.' });
        } else {
          const salt = crypto.randomBytes(16).toString('hex');
          pl = team.players[key(n)] = { name: n, salt, pin: hashPin(pin, salt), checks: {}, created: Date.now() };
        }
        const t = crypto.randomBytes(24).toString('hex');
        team.sessions[t] = key(pl.name); save();
        return send(res, 200, { name: pl.name, checks: pl.checks }, { 'Set-Cookie': sessionCookie(code, t, 60 * 60 * 24 * 60) });
      }

      if (route === '/logout' && req.method === 'POST') {
        const t = cookies(req).sid; if (t) { delete team.sessions[t]; save(); }
        return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(code, '', 0) });
      }

      const pl = currentPlayer(req, team);
      if (route === '/me' && req.method === 'GET')
        return pl ? send(res, 200, { name: pl.name, checks: pl.checks }) : send(res, 401, { error: 'Not signed in' });

      if (route === '/check' && req.method === 'POST') {
        if (!pl) return send(res, 401, { error: 'Not signed in' });
        const { id, on } = await readBody(req);
        if (!POINTS[id]) return send(res, 400, { error: 'Unknown item' });
        if (on) pl.checks[id] = true; else delete pl.checks[id];
        save();
        return send(res, 200, { checks: pl.checks });
      }

      if (route === '/reset' && req.method === 'POST') {
        if (!pl) return send(res, 401, { error: 'Not signed in' });
        pl.checks = {}; save();
        return send(res, 200, { checks: pl.checks });
      }
      return send(res, 404, { error: 'Not found' });
    }
    if (p.startsWith('/api/')) return send(res, 404, { error: 'Not found' });

    // static files
    if (req.method !== 'GET') return send(res, 404, { error: 'Not found' });
    const file = path.normalize(path.join(PUBLIC, p === '/' ? 'index.html' : p));
    if (!file.startsWith(PUBLIC)) return send(res, 404, { error: 'Not found' });
    fs.readFile(file, (err, buf) => {
      if (err) return send(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(buf);
    });
  } catch (e) {
    send(res, 400, { error: 'Bad request' });
  }
});

server.listen(PORT, () => {
  console.log(`🎅 SantaCon hunt running at http://localhost:${PORT}`);
});
