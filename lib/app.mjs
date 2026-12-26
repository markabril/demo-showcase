import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { Auth, ROLES } from './auth.mjs';
import { InputError, Store } from './store.mjs';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const ASSETS = {
  '/assets/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/assets/public-sans.woff2': ['public-sans.woff2', 'font/woff2', 'public, max-age=604800'],
  '/assets/common.js': ['common.js', 'text/javascript; charset=utf-8'],
  '/assets/login.js': ['login.js', 'text/javascript; charset=utf-8'],
  '/assets/showcase.js': ['showcase.js', 'text/javascript; charset=utf-8'],
  '/assets/admin.js': ['admin.js', 'text/javascript; charset=utf-8'],
};
export const MAX_HTML = 10 * 1024 * 1024;
const MAX_JSON = 64 * 1024;

const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; " +
  "frame-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
// No allow-same-origin: a demo's scripts get their own empty origin, away from the dashboard.
const DEMO_CSP =
  "sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads; frame-ancestors 'self'";

// Sandboxed pages throw when touching storage or cookies, which would break many demos.
const STORAGE_SHIM = Buffer.from(
  `<script>(function(){function S(){var m=new Map();return{getItem:function(k){k=String(k);return m.has(k)?m.get(k):null},` +
    `setItem:function(k,v){m.set(String(k),String(v))},removeItem:function(k){m.delete(String(k))},clear:function(){m.clear()},` +
    `key:function(i){return Array.from(m.keys())[i]||null},get length(){return m.size}}}` +
    `["localStorage","sessionStorage"].forEach(function(n){try{window[n]}catch(e){Object.defineProperty(window,n,{value:S()})}});` +
    `try{document.cookie}catch(e){Object.defineProperty(document,"cookie",{get:function(){return""},set:function(){}})}` +
    `})();document.currentScript.remove()</script>`,
);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function cookies(req) {
  const jar = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0) jar[part.slice(0, at).trim()] = part.slice(at + 1).trim();
  }
  return jar;
}

/** Caller address for the login limit. Tunnel headers count only when the tunnel runs on this machine. */
function clientIp(req) {
  let ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (ip === '127.0.0.1' || ip === '::1') {
    // Only the last entry is written by the tunnel; earlier ones can be made up by the caller.
    const forwarded = (req.headers['x-forwarded-for'] || '').split(',').pop().trim();
    if (forwarded) ip = forwarded.replace(/^::ffff:/, '');
  }
  // One IPv6 customer usually owns a whole /64, so treat it as one caller.
  return ip.includes(':') ? ip.split('::')[0].split(':').slice(0, 4).join(':') : ip;
}

async function readBody(req, limit) {
  const tooBig = () => new HttpError(413, `That is too large. The limit is ${Math.round(limit / 1024 / 1024) || 1} MB.`);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    // Read past the limit without keeping it, so the browser gets the message and not a dropped connection.
    if (size <= limit) chunks.push(chunk);
    else if (size > limit * 5) break;
  }
  if (size > limit) throw tooBig();
  return Buffer.concat(chunks);
}

async function readJson(req) {
  let value;
  try {
    value = JSON.parse((await readBody(req, MAX_JSON)).toString('utf8'));
  } catch (err) {
    if (err instanceof HttpError) throw err;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Invalid request.');
  return value;
}

export async function createApp({ dataDir, now }) {
  const store = await new Store(dataDir).load();
  const auth = new Auth(dataDir, now);

  function send(res, status, body, type = 'application/json; charset=utf-8', cache = 'no-store') {
    const data = type.startsWith('application/json') ? JSON.stringify(body) : body;
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': cache, 'Content-Security-Policy': PAGE_CSP });
    res.end(data);
  }

  const page = (res, name, status = 200) =>
    send(res, status, fs.readFileSync(path.join(PUBLIC, name)), 'text/html; charset=utf-8');

  function redirect(res, to) {
    res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' });
    res.end();
  }

  function setCookie(req, res, role, value, maxAge) {
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `showcase_${role}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
  }

  async function serveDemo(req, res, demo) {
    const etag = `"${demo.file}"`;
    const headers = {
      'Content-Type': demo.utf8 ? 'text/html; charset=utf-8' : 'text/html',
      'Content-Security-Policy': DEMO_CSP,
      'Cache-Control': 'private, no-cache',
      ETag: etag,
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    const handle = await fs.promises.open(store.pagePath(demo));
    try {
      res.writeHead(200, { ...headers, 'Content-Length': demo.size + STORAGE_SHIM.length });
      if (req.method === 'HEAD') return res.end();
      await pipeline(async function* () {
        if (demo.insertAt) yield* handle.createReadStream({ start: 0, end: demo.insertAt - 1, autoClose: false });
        yield STORAGE_SHIM;
        yield* handle.createReadStream({ start: demo.insertAt, autoClose: false });
      }, res);
    } finally {
      await handle.close();
    }
  }

  async function adminApi(req, res, url) {
    const route = `${req.method} ${url.pathname.slice('/api/admin'.length)}`;
    const fileName = url.searchParams.get('name') || '';
    const found = (demo) => {
      if (!demo) throw new HttpError(404, 'That demo no longer exists.');
      return demo;
    };

    if (route === 'GET /state') return send(res, 200, store.state);
    if (route === 'POST /demos') return send(res, 201, await store.add(fileName, await readBody(req, MAX_HTML)));
    if (route === 'PUT /order') {
      await store.reorder((await readJson(req)).ids);
      return send(res, 200, { ok: true });
    }
    if (route === 'PUT /online') {
      await store.setOnline((await readJson(req)).online);
      return send(res, 200, { ok: true });
    }

    const match = /^(PATCH|DELETE|PUT) \/demos\/([0-9a-f]{12})(\/file)?$/.exec(route);
    if (match) {
      const [, method, id, file] = match;
      if (method === 'PATCH' && !file) return send(res, 200, found(await store.update(id, await readJson(req))));
      if (method === 'DELETE' && !file) return send(res, 200, found(await store.remove(id)));
      if (method === 'PUT' && file) {
        return send(res, 200, found(await store.replace(id, fileName, await readBody(req, MAX_HTML))));
      }
    }
    throw new HttpError(404, 'Not found.');
  }

  async function handle(req, res) {
    let url;
    try {
      url = new URL(`http://localhost${req.url}`);
    } catch {
      throw new HttpError(400, 'Invalid address.');
    }
    const { pathname } = url;
    const reading = req.method === 'GET' || req.method === 'HEAD';

    // Changes must come from our own pages. Sandboxed demos send "Origin: null" and stop here.
    if (!reading) {
      let origin = '';
      try {
        origin = new URL(req.headers.origin).host;
      } catch {}
      if (!origin || origin !== req.headers.host) throw new HttpError(403, 'Request blocked.');
    }

    if (reading && ASSETS[pathname]) {
      const [file, type, cache] = ASSETS[pathname];
      return send(res, 200, fs.readFileSync(path.join(PUBLIC, file)), type, cache);
    }
    if (reading && pathname === '/robots.txt') return send(res, 200, 'User-agent: *\nDisallow: /\n', 'text/plain');

    const jar = cookies(req);
    const isAdmin = auth.verify('admin', jar.showcase_admin);
    const isVisitor = isAdmin || auth.verify('visitor', jar.showcase_visitor);

    if (pathname === '/api/login' && req.method === 'POST') {
      const { role, password } = await readJson(req);
      if (!ROLES.includes(role) || typeof password !== 'string') throw new HttpError(400, 'Invalid request.');
      const result = await auth.login(role, password, clientIp(req));
      if (result.retryAfter) {
        res.setHeader('Retry-After', result.retryAfter);
        throw new HttpError(429, `Too many attempts. Try again in ${Math.ceil(result.retryAfter / 60)} minutes.`);
      }
      if (result.notSet) throw new HttpError(503, 'No password has been set on the server yet.');
      if (!result.ok) throw new HttpError(401, 'That password is not right.');
      const session = auth.issue(role);
      setCookie(req, res, role, session.value, session.maxAge);
      return send(res, 200, { ok: true });
    }
    if (pathname === '/api/logout' && req.method === 'POST') {
      const { role } = await readJson(req);
      if (!ROLES.includes(role)) throw new HttpError(400, 'Invalid request.');
      setCookie(req, res, role, '', 0);
      return send(res, 200, { ok: true });
    }
    if (pathname.startsWith('/api/admin/')) {
      if (!isAdmin) throw new HttpError(401, 'Sign in again to continue.');
      return adminApi(req, res, url);
    }
    if (reading && pathname === '/api/showcase') {
      if (!isVisitor) throw new HttpError(401, 'Sign in again to continue.');
      if (!store.state.online && !isAdmin) throw new HttpError(503, 'The showcase is offline right now.');
      const demos = store.state.demos.filter((d) => d.enabled).map(({ id, title, description }) => ({ id, title, description }));
      return send(res, 200, { online: store.state.online, admin: isAdmin, demos });
    }

    if (reading && pathname === '/admin') return page(res, isAdmin ? 'admin.html' : 'admin-login.html');
    if (reading && pathname === '/') return page(res, isVisitor ? 'showcase.html' : 'login.html');

    const demoLink = /^\/d\/([0-9a-f]{12})$/.exec(pathname);
    if (reading && demoLink) {
      if (!isVisitor) return redirect(res, `/?next=${pathname}`);
      const demo = store.get(demoLink[1]);
      if (demo && (isAdmin || (demo.enabled && store.state.online))) return serveDemo(req, res, demo);
      return send(res, 404, 'This demo is not available.', 'text/plain; charset=utf-8');
    }
    throw new HttpError(404, 'Not found.');
  }

  const server = http.createServer((req, res) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    handle(req, res).catch((err) => {
      const status = err.status || (err instanceof InputError ? 400 : 500);
      if (status === 500 && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error(err);
      if (res.headersSent) return res.destroy();
      send(res, status, { error: status === 500 ? 'Something went wrong on the server.' : err.message });
    });
  });

  return { server, store, auth };
}
