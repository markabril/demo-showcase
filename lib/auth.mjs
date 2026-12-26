import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { writeFileAtomic } from './store.mjs';

const scrypt = promisify(crypto.scrypt);

export const ROLES = ['admin', 'visitor'];
export const MIN_LENGTH = { admin: 12, visitor: 8 };
const SESSION_MS = { admin: 7 * 86400_000, visitor: 30 * 86400_000 };
const MAX_FAILURES = 5;
const BLOCK_MS = 15 * 60_000;

/** Passwords and signed sessions, kept in data/config.json. */
export class Auth {
  constructor(dataDir, now = Date.now) {
    this.file = path.join(dataDir, 'config.json');
    this.now = now;
    this.failures = new Map();
  }

  // Read each time, so a password changed from the command line applies at once.
  config() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return {};
      throw err;
    }
  }

  hasPassword(role) {
    return Boolean(this.config()[role]);
  }

  async setPassword(role, password) {
    if (!ROLES.includes(role)) throw new Error(`Unknown role: ${role}`);
    if (password.length < MIN_LENGTH[role]) {
      throw new Error(`The ${role} password needs at least ${MIN_LENGTH[role]} characters.`);
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = (await scrypt(password, salt, 32)).toString('hex');
    const config = this.config();
    config.secret ||= crypto.randomBytes(32).toString('hex');
    config[role] = { salt, hash };
    await writeFileAtomic(this.file, JSON.stringify(config, null, 2), 0o600);
  }

  /** Returns { ok } or { ok: false, retryAfter } when the caller is blocked. */
  async login(role, password, ip) {
    const key = `${role}|${ip}`;
    const now = this.now();
    let entry = this.failures.get(key);
    if (!entry || entry.until <= now) entry = { count: 0, until: now + BLOCK_MS };
    if (entry.count >= MAX_FAILURES) {
      return { ok: false, retryAfter: Math.ceil((entry.until - now) / 1000) };
    }
    // Count before checking, so parallel guesses can't slip past the limit.
    entry.count += 1;
    this.failures.set(key, entry);
    if (this.failures.size > 5000) {
      for (const [k, v] of this.failures) if (v.until <= now) this.failures.delete(k);
    }

    const stored = this.config()[role];
    if (!stored) return { ok: false, notSet: true };
    const hash = await scrypt(password, stored.salt, 32);
    if (!crypto.timingSafeEqual(hash, Buffer.from(stored.hash, 'hex'))) return { ok: false };
    this.failures.delete(key);
    return { ok: true };
  }

  // The password hash is part of the signature: a new password ends old sessions.
  #sign(role, expires, config) {
    return crypto
      .createHmac('sha256', config.secret)
      .update(`${role}.${expires}.${config[role].hash}`)
      .digest('hex');
  }

  issue(role) {
    const expires = this.now() + SESSION_MS[role];
    return { value: `${expires}.${this.#sign(role, expires, this.config())}`, maxAge: SESSION_MS[role] / 1000 };
  }

  verify(role, value) {
    const match = /^(\d{1,16})\.([0-9a-f]{64})$/.exec(value || '');
    if (!match || Number(match[1]) <= this.now()) return false;
    const config = this.config();
    if (!config.secret || !config[role]) return false;
    const expected = this.#sign(role, match[1], config);
    return crypto.timingSafeEqual(Buffer.from(match[2]), Buffer.from(expected));
  }
}
