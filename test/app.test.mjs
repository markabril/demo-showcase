import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { createApp, MAX_HTML } from '../lib/app.mjs';

const HTML = '<!doctype html><html><head><title>Caf&eacute; &amp; Co</title></head><body><h1>Hi</h1></body></html>';
const PASSWORDS = { admin: 'test-admin-password', visitor: 'test-visitor' };
const cleanup = [];
let app, base, dir, clock;

async function start(dataDir) {
  const created = await createApp({ dataDir, now: () => clock });
  await new Promise((resolve) => created.server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => {
    created.server.closeAllConnections?.();
    created.server.close();
  });
  base = `http://127.0.0.1:${created.server.address().port}`;
  return created;
}

beforeEach(async () => {
  clock = Date.now();
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'showcase-'));
  const made = dir;
  cleanup.push(() => fs.rm(made, { recursive: true, force: true }));
  app = await start(dir);
  for (const role of ['admin', 'visitor']) await app.auth.setPassword(role, PASSWORDS[role]);
});
after(async () => {
  for (const fn of cleanup) await fn();
});

function call(method, url, { cookie, body, headers = {} } = {}) {
  const raw = typeof body === 'string' || Buffer.isBuffer(body);
  return fetch(base + url, {
    method,
    redirect: 'manual',
    headers: { origin: base, ...(cookie && { cookie }), ...headers },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  });
}
const login = (role, password = PASSWORDS[role], headers) => call('POST', '/api/login', { body: { role, password }, headers });
const session = async (role) => (await login(role)).headers.get('set-cookie').split(';')[0];
async function upload(cookie, body = HTML, name = 'demo.html') {
  return (await call('POST', `/api/admin/demos?name=${encodeURIComponent(name)}`, { cookie, body })).json();
}
const listed = async (cookie) => (await (await call('GET', '/api/showcase', { cookie })).json()).demos;

test('signed-out callers get nothing', async () => {
  const demo = await upload(await session('admin'));
  assert.equal((await call('GET', '/api/showcase')).status, 401);
  assert.equal((await call('GET', '/api/admin/state')).status, 401);
  assert.equal((await call('POST', '/api/admin/demos?name=a.html', { body: HTML })).status, 401);
  const link = await call('GET', `/d/${demo.id}`);
  assert.equal(link.status, 302);
  assert.equal(link.headers.get('location'), `/?next=/d/${demo.id}`);
});

test('a visitor session cannot use the admin dashboard', async () => {
  const cookie = await session('visitor');
  assert.equal((await call('GET', '/api/admin/state', { cookie })).status, 401);
  const swapped = cookie.replace('showcase_visitor', 'showcase_admin');
  assert.equal((await call('GET', '/api/admin/state', { cookie: swapped })).status, 401);
});

test('switching a demo on and off controls both the card and the link', async () => {
  const admin = await session('admin');
  const visitor = await session('visitor');
  const demo = await upload(admin);
  assert.equal(demo.enabled, false);
  assert.deepEqual(await listed(visitor), []);
  assert.equal((await call('GET', `/d/${demo.id}`, { cookie: visitor })).status, 404);
  assert.equal((await call('GET', `/d/${demo.id}`, { cookie: admin })).status, 200);

  await call('PATCH', `/api/admin/demos/${demo.id}`, { cookie: admin, body: { enabled: true } });
  assert.equal((await listed(visitor)).length, 1);
  const open = await call('GET', `/d/${demo.id}`, { cookie: visitor });
  assert.equal(open.status, 200);

  await call('PATCH', `/api/admin/demos/${demo.id}`, { cookie: admin, body: { enabled: false } });
  const cached = await call('GET', `/d/${demo.id}`, { cookie: visitor, headers: { 'if-none-match': open.headers.get('etag') } });
  assert.equal(cached.status, 404);
});

test('the master switch hides everything from visitors but not the admin', async () => {
  const admin = await session('admin');
  const visitor = await session('visitor');
  const demo = await upload(admin);
  await call('PATCH', `/api/admin/demos/${demo.id}`, { cookie: admin, body: { enabled: true } });
  await call('PUT', '/api/admin/online', { cookie: admin, body: { online: false } });
  assert.equal((await call('GET', '/api/showcase', { cookie: visitor })).status, 503);
  assert.equal((await call('GET', `/d/${demo.id}`, { cookie: visitor })).status, 404);
  assert.equal((await call('GET', `/d/${demo.id}`, { cookie: admin })).status, 200);
});

test('demos are sandboxed and served whole', async () => {
  const admin = await session('admin');
  for (const body of [HTML, '<div>caf\u00e9 fragment</div>', '<!doctype html><header>x</header>']) {
    const demo = await upload(admin, body);
    const res = await call('GET', `/d/${demo.id}`, { cookie: admin });
    const csp = res.headers.get('content-security-policy');
    assert.match(csp, /sandbox allow-scripts/);
    assert.doesNotMatch(csp, /allow-same-origin/);
    const text = await res.text();
    assert.equal(text.replace(/<script>\(function\(\)\{function S[\s\S]*?<\/script>/, ''), body);
    if (body.startsWith('<!doctype')) assert.ok(text.startsWith('<!doctype'));
  }
});

test('demos are compressed once, and an unchanged demo is not sent again', async () => {
  const admin = await session('admin');
  const demo = await upload(admin, HTML.replace('Hi', 'Hi '.repeat(5000)));
  const plain = await call('GET', `/d/${demo.id}`, { cookie: admin, headers: { 'accept-encoding': 'identity' } });
  const packed = await call('GET', `/d/${demo.id}`, { cookie: admin, headers: { 'accept-encoding': 'gzip, br' } });
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal(packed.headers.get('content-encoding'), 'gzip');
  assert.ok(Number(packed.headers.get('content-length')) < Number(plain.headers.get('content-length')) / 5);
  assert.equal(await packed.text(), await plain.text());
  const etag = packed.headers.get('etag');
  for (const tag of [etag, etag.replace('W/', ''), `"x", ${etag}`]) {
    assert.equal((await call('GET', `/d/${demo.id}`, { cookie: admin, headers: { 'if-none-match': tag } })).status, 304);
  }
  await call('DELETE', `/api/admin/demos/${demo.id}`, { cookie: admin });
  assert.deepEqual(await fs.readdir(path.join(dir, 'packed')), []);
});

test('only addresses with the right version may be kept by the browser', async () => {
  const admin = await session('admin');
  const demo = await upload(admin, '<title></script><script>alert(1)</title><p>__DATA__</p>');
  const html = await (await call('GET', '/admin', { cookie: admin })).text();
  const cacheOf = async (url, cookie) => (await call('GET', url, { cookie })).headers.get('cache-control');
  const css = /href="(\/assets\/[0-9a-f]{10}\/style\.css)"/.exec(html)[1];
  assert.match(await cacheOf(css), /immutable/);
  assert.equal(await cacheOf('/assets/style.css'), 'no-store');
  assert.equal(await cacheOf('/assets/0000000000/style.css'), 'no-store');

  const data = JSON.parse(/<script id="data"[^>]*>(.*?)<\/script>/.exec(html)[1]);
  assert.equal(data.demos[0].title, demo.title);
  const { v } = data.demos[0];
  assert.match(await cacheOf(`/d/${demo.id}?v=${v}`, admin), /private, max-age/);
  assert.equal(await cacheOf(`/d/${demo.id}?v=old`, admin), 'private, no-cache');
  assert.equal(await cacheOf(`/d/${demo.id}`, admin), 'private, no-cache');
  assert.equal((await call('GET', `/d/${demo.id}?v=${v}`)).status, 302);
  assert.equal((await call('GET', `/d/${demo.id}?v=${v}`, { cookie: await session('visitor') })).status, 404);
});

test('pages carry no demo details for people who may not see them', async () => {
  const admin = await session('admin');
  const visitor = await session('visitor');
  await upload(admin, '<title>Secret draft</title><p>x</p>');
  const body = async (url, cookie) => (await call('GET', url, { cookie })).text();
  for (const [url, cookie] of [['/'], ['/admin'], ['/', visitor], ['/admin', visitor]]) {
    assert.doesNotMatch(await body(url, cookie), /Secret draft/);
  }
  assert.match(await body('/admin', admin), /Secret draft/);
  await call('PUT', '/api/admin/online', { cookie: admin, body: { online: false } });
  assert.match(await body('/', visitor), /<script id="data"[^>]*>null</);
});

test('changes from another origin, or a sandboxed demo, are refused', async () => {
  const cookie = await session('admin');
  for (const origin of ['null', 'https://evil.example']) {
    const res = await call('PUT', '/api/admin/online', { cookie, body: { online: false }, headers: { origin } });
    assert.equal(res.status, 403);
  }
  assert.equal(app.store.state.online, true);
});

test('five wrong passwords block the caller, and only that caller', async () => {
  const from = (ip) => ({ 'x-forwarded-for': ip });
  const tries = await Promise.all(
    Array.from({ length: 8 }, (_, n) =>
      login('admin', 'wrong', { 'x-forwarded-for': `1.1.1.${n}, 9.9.9.9`, 'cf-connecting-ip': `1.1.1.${n}` }),
    ),
  );
  assert.equal(tries.filter((r) => r.status === 401).length, 5);
  assert.equal(tries.filter((r) => r.status === 429).length, 3);
  assert.equal((await login('admin', PASSWORDS.admin, from('9.9.9.9'))).status, 429);
  assert.equal((await login('admin', PASSWORDS.admin, from('8.8.8.8'))).status, 200);
  clock += 16 * 60_000;
  assert.equal((await login('admin', PASSWORDS.admin, from('9.9.9.9'))).status, 200);
});

test('sessions end when they expire or the password changes', async () => {
  const cookie = await session('admin');
  assert.equal((await call('GET', '/api/admin/state', { cookie })).status, 200);
  await app.auth.setPassword('admin', 'another-test-password');
  assert.equal((await call('GET', '/api/admin/state', { cookie })).status, 401);
  const visitor = await session('visitor');
  clock += 31 * 86400_000;
  assert.equal((await call('GET', '/api/showcase', { cookie: visitor })).status, 401);
});

test('bad uploads are refused with a reason', async () => {
  const cookie = await session('admin');
  const send = (name, body) => call('POST', `/api/admin/demos?name=${name}`, { cookie, body });
  assert.equal((await send('photo.png', HTML)).status, 400);
  assert.equal((await send('empty.html', '')).status, 400);
  assert.equal((await send('text.html', 'just words')).status, 400);
  assert.equal((await send('huge.html', Buffer.alloc(MAX_HTML + 1, 'a'))).status, 413);
  assert.equal(app.store.state.demos.length, 0);
});

test('title comes from the page, or the file name without one', async () => {
  const cookie = await session('admin');
  assert.equal((await upload(cookie, '<title>Bread &amp; Butter</title><h1>x</h1>')).title, 'Bread & Butter');
  assert.equal((await upload(cookie, '<h1>x</h1>', 'coffee-shop_v2.html')).title, 'coffee shop v2');
});

test('replace keeps the link and details; delete removes the page file', async () => {
  const cookie = await session('admin');
  const demo = await upload(cookie);
  await call('PATCH', `/api/admin/demos/${demo.id}`, { cookie, body: { title: 'Mine', enabled: true } });
  const swapped = await (await call('PUT', `/api/admin/demos/${demo.id}/file?name=new.html`, { cookie, body: '<h1>New</h1>' })).json();
  assert.equal(swapped.title, 'Mine');
  assert.equal(swapped.enabled, true);
  assert.match(await (await call('GET', `/d/${demo.id}`, { cookie })).text(), /<h1>New<\/h1>/);
  assert.equal((await fs.readdir(path.join(dir, 'pages'))).length, 1);
  await call('DELETE', `/api/admin/demos/${demo.id}`, { cookie });
  assert.equal((await fs.readdir(path.join(dir, 'pages'))).length, 0);
});

test('many uploads at once, reordering and a restart all keep the list intact', async () => {
  const cookie = await session('admin');
  await Promise.all(['a', 'b', 'c', 'd'].map((n) => upload(cookie, `<title>${n}</title><p>x</p>`)));
  const ids = app.store.state.demos.map((d) => d.id).reverse();
  assert.equal(ids.length, 4);
  assert.equal((await call('PUT', '/api/admin/order', { cookie, body: { ids } })).status, 200);
  assert.equal((await call('PUT', '/api/admin/order', { cookie, body: { ids: ids.slice(1) } })).status, 400);
  const again = await start(dir);
  assert.deepEqual(again.store.state.demos.map((d) => d.id), ids);
});

test('odd paths do not reach files or crash the server', async () => {
  const cookie = await session('admin');
  for (const url of ['/assets/../data/config.json', '/d/..%2f..%2fconfig.json', '//', '/%', '/data/config.json']) {
    assert.ok([404, 400].includes((await call('GET', url, { cookie })).status), url);
  }
});
