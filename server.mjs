import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './lib/app.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.DATA_DIR || path.join(root, 'data');
const port = Number(process.env.PORT || 3343);
const host = process.env.HOST || '0.0.0.0';

const { server, auth } = await createApp({ dataDir });

for (const role of ['admin', 'visitor']) {
  if (!auth.hasPassword(role)) console.warn(`No ${role} password yet. Run: npm run password:${role}`);
}

server.listen(port, host, () => console.log(`Demo Showcase is running on http://${host}:${port}`));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
