import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export class InputError extends Error {}

/** Write, flush, then rename, so a power cut never leaves a half-written file. */
export async function writeFileAtomic(file, data, mode = 0o644) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const handle = await fs.open(temp, 'w', mode);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temp, file);
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '\u2013', mdash: '\u2014' };

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]+);/gi, (whole, code) => {
    if (code[0] !== '#') return ENTITIES[code.toLowerCase()] ?? whole;
    const point = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return point <= 0x10ffff ? String.fromCodePoint(point) : whole;
  });
}

const clean = (text, max) => String(text).replace(/\s+/g, ' ').trim().slice(0, max);

function inspectHtml(buffer, fileName) {
  // latin1 maps one byte to one character, so indexes below are byte offsets.
  const raw = buffer.toString('latin1');
  if (!/<(!doctype|html|head|body|div|main|section|style|h1|p)\b/i.test(raw)) {
    throw new InputError('That file does not look like an HTML page.');
  }
  let utf8 = true;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    utf8 = false;
  }
  const anchor = /<head(\s[^>]*)?>/i.exec(raw) || /<html(\s[^>]*)?>/i.exec(raw) || /<!doctype[^>]*>/i.exec(raw);
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(buffer.toString(utf8 ? 'utf8' : 'latin1'));
  const title =
    (titleTag && clean(decodeEntities(titleTag[1]), 120)) ||
    clean(fileName.replace(/\.html?$/i, '').replace(/[-_]+/g, ' '), 120) ||
    'Untitled demo';
  return { title, utf8, insertAt: anchor ? anchor.index + anchor[0].length : 0, size: buffer.length };
}

function checkFileName(fileName) {
  if (!/\.html?$/i.test(fileName)) throw new InputError('Only .html files can be added.');
}

/** Demo list in data/demos.json, pages in data/pages/. */
export class Store {
  #queue = Promise.resolve();

  constructor(dataDir) {
    this.index = path.join(dataDir, 'demos.json');
    this.pages = path.join(dataDir, 'pages');
    this.packed = path.join(dataDir, 'packed');
    this.state = { online: true, demos: [] };
  }

  async load() {
    await fs.mkdir(this.pages, { recursive: true });
    // Compressed copies are made again as needed, so an app update never serves old ones.
    await fs.rm(this.packed, { recursive: true, force: true });
    try {
      this.state = JSON.parse(await fs.readFile(this.index, 'utf8'));
    } catch (err) {
      // A damaged index stops startup instead of being overwritten with an empty one.
      if (err.code !== 'ENOENT') throw new Error(`Could not read ${this.index}: ${err.message}`);
    }
    return this;
  }

  get(id) {
    return this.state.demos.find((demo) => demo.id === id);
  }

  pagePath(demo) {
    return path.join(this.pages, demo.file);
  }

  packedPath(demo) {
    return path.join(this.packed, `${demo.file}.gz`);
  }

  // One change at a time; memory is only updated once the change is on disk.
  #change(fn) {
    const run = this.#queue.then(async () => {
      const draft = structuredClone(this.state);
      const result = await fn(draft);
      await writeFileAtomic(this.index, JSON.stringify(draft, null, 2));
      this.state = draft;
      return result;
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  async #savePage(id, buffer) {
    const file = `${id}-${crypto.randomBytes(4).toString('hex')}.html`;
    await writeFileAtomic(path.join(this.pages, file), buffer);
    return file;
  }

  async #removePage(file) {
    await fs.unlink(path.join(this.pages, file)).catch(() => {});
    await fs.unlink(this.packedPath({ file })).catch(() => {});
  }

  add(fileName, buffer) {
    checkFileName(fileName);
    const info = inspectHtml(buffer, fileName);
    return this.#change(async (draft) => {
      const id = crypto.randomBytes(6).toString('hex');
      const file = await this.#savePage(id, buffer);
      const demo = { id, description: '', enabled: false, ...info, file, updatedAt: Date.now() };
      draft.demos.push(demo);
      return demo;
    });
  }

  /** Swap the page but keep its title, description, link and switch position. */
  async replace(id, fileName, buffer) {
    checkFileName(fileName);
    const { title, ...info } = inspectHtml(buffer, fileName);
    let old;
    const demo = await this.#change(async (draft) => {
      const found = draft.demos.find((d) => d.id === id);
      if (!found) return null;
      old = found.file;
      return Object.assign(found, info, { file: await this.#savePage(id, buffer), updatedAt: Date.now() });
    });
    if (old) await this.#removePage(old);
    return demo;
  }

  async update(id, patch) {
    const next = {};
    if ('title' in patch) {
      next.title = clean(patch.title, 120);
      if (!next.title) throw new InputError('The title cannot be empty.');
    }
    if ('description' in patch) next.description = clean(patch.description, 300);
    if ('enabled' in patch) {
      if (typeof patch.enabled !== 'boolean') throw new InputError('enabled must be true or false.');
      next.enabled = patch.enabled;
    }
    return this.#change((draft) => {
      const found = draft.demos.find((d) => d.id === id);
      return found ? Object.assign(found, next) : null;
    });
  }

  async remove(id) {
    const gone = await this.#change((draft) => {
      const at = draft.demos.findIndex((d) => d.id === id);
      return at < 0 ? null : draft.demos.splice(at, 1)[0];
    });
    if (gone) await this.#removePage(gone.file);
    return gone;
  }

  reorder(ids) {
    return this.#change((draft) => {
      const byId = new Map(draft.demos.map((d) => [d.id, d]));
      if (!Array.isArray(ids) || ids.length !== byId.size || new Set(ids).size !== ids.length || !ids.every((id) => byId.has(id))) {
        throw new InputError('The list changed. Reload the page and try again.');
      }
      draft.demos = ids.map((id) => byId.get(id));
    });
  }

  setOnline(online) {
    if (typeof online !== 'boolean') throw new InputError('online must be true or false.');
    return this.#change((draft) => {
      draft.online = online;
    });
  }
}
