// Runs the app on this computer only, with the sample demos: npm run preview
// Everything goes in data-preview/, away from real demos. Delete that folder to start over.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../lib/app.mjs';

// For local checking only. Never use these on the Pi.
const PASSWORDS = { admin: 'preview-admin', visitor: 'preview-visitor' };

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PORT || 8090);
const { server, store, auth } = await createApp({ dataDir: path.join(root, 'data-preview') });

for (const role of Object.keys(PASSWORDS)) {
  if (!auth.hasPassword(role)) await auth.setPassword(role, PASSWORDS[role]);
}
if (!store.state.demos.length) {
  const samples = path.join(root, 'samples');
  for (const name of (await fs.readdir(samples)).sort()) {
    const html = await fs.readFile(path.join(samples, name));
    const demo = await store.add(name, html);
    const about = /<meta name="description" content="([^"]*)"/.exec(html.toString('utf8'));
    // The last sample stays off, to show what that looks like.
    await store.update(demo.id, { description: about?.[1] || '', enabled: !name.startsWith('6') });
  }
}

server.listen(port, '127.0.0.1', () => {
  console.log(`Showcase: http://localhost:${port}        password: ${PASSWORDS.visitor}`);
  console.log(`Admin:    http://localhost:${port}/admin  password: ${PASSWORDS.admin}`);
});
