// SantaCon scavenger hunt — Cloudflare Worker + Durable Objects.
// Static files in /public are served by Workers Assets. Each team is its own Durable Object,
// named by a secret 12-character team code that only travels in the team's invite link.
//   POST /api/new            {name}  -> creates a team, returns {code, name}
//   /api/t/<code>/...                -> that team's game (config, board, join, me, check, reset, logout)
// Without the code you can't see a team's scoreboard or join it.
import { DurableObject } from 'cloudflare:workers';
import ITEMS from '../public/items.json';

const POINTS = {};
ITEMS.nice.forEach((_, i) => (POINTS['n' + i] = 5));
ITEMS.naughty.forEach((_, i) => (POINTS['x' + i] = 10));

const CODE_RE = /^[a-z0-9]{12}$/;
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o, 1/l/i lookalikes
function newCode() {
  let s = '';
  while (s.length < 12) for (const b of crypto.getRandomValues(new Uint8Array(16)))
    if (b < 248 && s.length < 12) s += ALPHABET[b % 31]; // 248 = 31 * 8, keeps it unbiased
  return s;
}

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const randHex = n => hex(crypto.getRandomValues(new Uint8Array(n)));
async function hashPin(pin, salt) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(String(pin)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: 100000 }, k, 256);
  return hex(bits);
}
function score(checks) {
  let nice = 0, naughty = 0, done = 0;
  for (const id in checks) if (checks[id] && POINTS[id]) { done++; if (id[0] === 'n') nice += 5; else naughty += 10; }
  return { nice, naughty, total: nice + naughty, done };
}
const json = (code, body, headers = {}) =>
  new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
const cookieOf = req => Object.fromEntries((req.headers.get('Cookie') || '').split(';').map(c => c.trim().split('=')).filter(p => p[0]));
// Scoped to this team's API path, so being signed in to one team never leaks into another.
const sessionCookie = (team, t, maxAge, secure) => `sid=${t}; HttpOnly; Path=/api/t/${team}/; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
async function body(req) { try { return await req.json(); } catch { return {}; } }
const cleanName = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);

export class Game extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.attempts = new Map(); }

  async player(req) {
    const t = cookieOf(req).sid;
    if (!t) return null;
    const k = await this.ctx.storage.get('s:' + t);
    if (!k) return null;
    const p = await this.ctx.storage.get('p:' + k);
    return p ? { key: k, p } : null;
  }

  tooMany(ip) {
    const now = Date.now(), a = (this.attempts.get(ip) || []).filter(t => now - t < 60000);
    a.push(now); this.attempts.set(ip, a);
    return a.length > 15;
  }

  async fetch(req) {
    const url = new URL(req.url), m = req.method;
    const secure = url.protocol === 'https:';

    // Internal: called once by the Worker when a team is created.
    if (url.pathname === '/setup') {
      if (await this.ctx.storage.get('meta')) return json(409, { error: 'exists' });
      const { name } = await body(req);
      await this.ctx.storage.put('meta', { name, created: Date.now() });
      return json(200, { name });
    }

    const [, team, path] = url.pathname.match(/^\/api\/t\/([a-z0-9]+)(\/.*)$/) || [];
    const meta = team && await this.ctx.storage.get('meta');
    if (!meta) return json(404, { error: 'This team link doesn’t exist. Check the link, or start a new team.' });

    if (path === '/config' && m === 'GET') return json(200, { name: meta.name });

    if (path === '/board' && m === 'GET') {
      const all = await this.ctx.storage.list({ prefix: 'p:' });
      const list = [...all.values()].map(p => ({ name: p.name, ...score(p.checks) }))
        .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
      return json(200, list);
    }

    if (path === '/join' && m === 'POST') {
      if (this.tooMany(req.headers.get('CF-Connecting-IP') || 'x')) return json(429, { error: 'Too many tries. Wait a minute.' });
      const { name = '', pin = '' } = await body(req);
      const n = cleanName(name, 30);
      if (!n) return json(400, { error: 'Pick a name.' });
      if (!/^\d{4}$/.test(String(pin))) return json(400, { error: 'PIN must be 4 digits.' });
      const k = n.toLowerCase();
      let p = await this.ctx.storage.get('p:' + k);
      if (p) {
        if ((await hashPin(pin, p.salt)) !== p.pin) return json(401, { error: 'That name is taken and the PIN doesn’t match.' });
      } else {
        const salt = randHex(16);
        p = { name: n, salt, pin: await hashPin(pin, salt), checks: {}, created: Date.now() };
        await this.ctx.storage.put('p:' + k, p);
      }
      const t = randHex(24);
      await this.ctx.storage.put('s:' + t, k);
      return json(200, { name: p.name, checks: p.checks }, { 'Set-Cookie': sessionCookie(team, t, 60 * 60 * 24 * 60, secure) });
    }

    if (path === '/logout' && m === 'POST') {
      const t = cookieOf(req).sid;
      if (t) await this.ctx.storage.delete('s:' + t);
      return json(200, { ok: true }, { 'Set-Cookie': sessionCookie(team, '', 0, secure) });
    }

    const me = await this.player(req);
    if (path === '/me' && m === 'GET') return me ? json(200, { name: me.p.name, checks: me.p.checks }) : json(401, { error: 'Not signed in' });

    if (path === '/check' && m === 'POST') {
      if (!me) return json(401, { error: 'Not signed in' });
      const { id, on } = await body(req);
      if (!POINTS[id]) return json(400, { error: 'Unknown item' });
      if (on) me.p.checks[id] = true; else delete me.p.checks[id];
      await this.ctx.storage.put('p:' + me.key, me.p);
      return json(200, { checks: me.p.checks });
    }

    if (path === '/reset' && m === 'POST') {
      if (!me) return json(401, { error: 'Not signed in' });
      me.p.checks = {};
      await this.ctx.storage.put('p:' + me.key, me.p);
      return json(200, { checks: me.p.checks });
    }

    return json(404, { error: 'Not found' });
  }
}

const team = (env, code) => env.GAME.get(env.GAME.idFromName('team:' + code));

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    if (url.pathname === '/api/new' && req.method === 'POST') {
      const name = cleanName((await body(req)).name, 40);
      if (!name) return json(400, { error: 'Give your team a name.' });
      for (let i = 0; i < 3; i++) {
        const code = newCode();
        const r = await team(env, code).fetch('https://do/setup', { method: 'POST', body: JSON.stringify({ name }) });
        if (r.ok) return json(200, { code, name });
      }
      return json(500, { error: 'Couldn’t create the team. Try again.' });
    }

    const m = url.pathname.match(/^\/api\/t\/([^/]+)\//);
    if (m) {
      if (!CODE_RE.test(m[1])) return json(404, { error: 'This team link doesn’t exist. Check the link, or start a new team.' });
      return team(env, m[1]).fetch(req);
    }
    if (url.pathname.startsWith('/api/')) return json(404, { error: 'Not found' });

    return env.ASSETS.fetch(req);
  },
};
