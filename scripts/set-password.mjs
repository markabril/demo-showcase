import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Auth, MIN_LENGTH, ROLES } from '../lib/auth.mjs';

const role = process.argv[2];
if (!ROLES.includes(role)) {
  console.error('Usage: node scripts/set-password.mjs admin|visitor');
  process.exit(1);
}

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const auth = new Auth(process.env.DATA_DIR || path.join(root, 'data'));

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
const lines = rl[Symbol.asyncIterator]();
rl.on('SIGINT', () => process.exit(130));
async function ask(label) {
  process.stdout.write(label);
  // Hide what is typed.
  rl._writeToOutput = () => {};
  const { value, done } = await lines.next();
  process.stdout.write('\n');
  if (done) process.exit(130);
  return value;
}

try {
  const first = await ask(`New ${role} password (at least ${MIN_LENGTH[role]} characters, hidden as you type): `);
  const second = await ask('Type it again: ');
  if (first !== second) throw new Error('The two passwords do not match. Nothing was changed.');
  await auth.setPassword(role, first);
  console.log(`The ${role} password is set. Anyone signed in as ${role} has to sign in again.`);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  rl.close();
}
