import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { Auth, ROLES } from './auth.mjs';
import { InputError, Store, writeFileAtomic } from './store.mjs';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const read = (name) => fs.readFileSync(path.join(PUBLIC, name));
const digest = (...parts) => parts.reduce((hash, part) => hash.update(part), crypto.createHash('sha256')).digest('hex').slice(0, 10);
const JS = 'text/javascript; charset=utf-8';
// Read once at startup, so changing a file in public/ needs a restart.
const ASSETS = new Map(
  Object.entries({
    'style.css': 'text/css; charset=utf-8',
    'public-sans.woff2': 'font/woff2',
    'common.js': JS,
    'login.js': JS,
    'showcase.js': JS,
    'admin.js': JS,
  }).map(([name, type]) => [name, { type, body: read(name) }]),
);
// Part of every asset address. It changes with the files, so browsers and Cloudflare can keep them for a year.
const VERSION = digest(...[...ASSETS.values()].map((asset) => asset.body));
const PAGES = new Map(
  ['login.html', 'admin-login.html', 'showcase.html', 'admin.html'].map((name) => [
    name,
    read(name).toString('utf8').replaceAll('/assets/', `/assets/${VERSION}/`),
  ]),
);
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

const SHIM_VERSION = digest(STORAGE_SHIM);
const gzip = promisify(zlib.gzip);

// A demo's file name ends in a random part that changes whenever its page is replaced.
const pageVersion = (demo) => demo.file.slice(demo.id.length + 1, -'.html'.length);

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

  // Data goes inside the page, which saves a second trip to the server.
  const page = (res, name, data = null) =>
    send(
      res,
      200,
      PAGES.get(name).replace('__DATA__', () => JSON.stringify(data).replace(/</g, '\\u003c')),
      'text/html; charset=utf-8',
    );

  const showcaseData = (isAdmin) => ({
    online: store.state.online,
    admin: isAdmin,
    demos: store.state.demos
      .filter((d) => d.enabled)
      .map((d) => ({ id: d.id, title: d.title, description: d.description, v: pageVersion(d) })),
  });
  const adminData = () => ({ ...store.state, demos: store.state.demos.map((d) => ({ ...d, v: pageVersion(d) })) });

  // Each page is compressed once, on first view, to save the Pi's upload speed. Gives the compressed size.
  const packing = new Map();
  function pack(demo) {
    if (!packing.has(demo.file)) {
      const job = (async () => {
        const html = await fs.promises.readFile(store.pagePath(demo));
        const whole = Buffer.concat([html.subarray(0, demo.insertAt), STORAGE_SHIM, html.subarray(demo.insertAt)]);
        const data = await gzip(whole);
        await writeFileAtomic(store.packedPath(demo), data);
        return data.length;
      })();
      packing.set(demo.file, job);
      job.catch(() => packing.delete(demo.file));
    }
    return packing.get(demo.file);
  }

  function redirect(res, to) {
    res.writeHead(302, { Location: to, 'Cache-Control': 'no-store' });
    res.end();
  }

  function setCookie(req, res, role, value, maxAge) {
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `showcase_${role}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
  }

  async function serveDemo(req, res, demo, version) {
    // Weak, because Cloudflare and nginx may compress the page again on the way.
    const etag = `W/"${pageVersion(demo)}-${SHIM_VERSION}"`;
    const headers = {
      'Content-Type': demo.utf8 ? 'text/html; charset=utf-8' : 'text/html',
      'Content-Security-Policy': DEMO_CSP,
      // Previews name the exact version, so the browser may keep them. The plain link always asks first.
      'Cache-Control': version === pageVersion(demo) ? 'private, max-age=86400' : 'private, no-cache',
      Vary: 'Accept-Encoding',
      ETag: etag,
    };
    const known = (req.headers['if-none-match'] || '').split(',').map((tag) => tag.trim().replace(/^W\//, ''));
    if (known.includes(etag.slice(2))) {
      res.writeHead(304, headers);
      return res.end();
    }
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      let packed;
      try {
        const size = await pack(demo);
        packed = { size, handle: await fs.promises.open(store.packedPath(demo)) };
      } catch (err) {
        // A full disk or missing copy only costs speed; the page is sent uncompressed below.
        packing.delete(demo.file);
        console.warn(`Could not compress ${demo.file}: ${err.message}`);
      }
      if (packed) {
        try {
          res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip', 'Content-Length': packed.size });
          if (req.method === 'HEAD') return res.end();
          return await pipeline(packed.handle.createReadStream({ autoClose: false }), res);
        } finally {
          await packed.handle.close();
        }
      }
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

    if (route === 'GET /state') return send(res, 200, adminData());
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

    const [, version, name] = /^\/assets\/(?:([0-9a-f]{10})\/)?([^/]+)$/.exec(pathname) || [];
    if (reading && ASSETS.has(name)) {
      const { body, type } = ASSETS.get(name);
      // An address from before or after an update must not be stored with these contents.
      return send(res, 200, body, type, version === VERSION ? 'public, max-age=31536000, immutable' : 'no-store');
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
      return send(res, 200, showcaseData(isAdmin));
    }

    if (reading && pathname === '/admin') return isAdmin ? page(res, 'admin.html', adminData()) : page(res, 'admin-login.html');
    if (reading && pathname === '/') {
      if (!isVisitor) return page(res, 'login.html');
      // Without data the page asks for it, and shows visitors the offline message it gets back.
      return page(res, 'showcase.html', store.state.online || isAdmin ? showcaseData(isAdmin) : null);
    }

    const demoLink = /^\/d\/([0-9a-f]{12})$/.exec(pathname);
    if (reading && demoLink) {
      if (!isVisitor) return redirect(res, `/?next=${pathname}`);
      const demo = store.get(demoLink[1]);
      if (demo && (isAdmin || (demo.enabled && store.state.online))) return serveDemo(req, res, demo, url.searchParams.get('v'));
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
