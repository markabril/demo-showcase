import { api, el, pageData, preview, signOut } from './common.js';

const $ = (id) => document.getElementById(id);
const MAX_HTML = 10 * 1024 * 1024;
let state = { online: true, demos: [] };
let selected = location.hash.slice(1);
let hideTimer;

function say(text, bad = false) {
  clearTimeout(hideTimer);
  $('status').textContent = text;
  $('status').classList.toggle('error', bad);
  $('status').hidden = !text;
  // Problems stay until the next message.
  if (!bad) hideTimer = setTimeout(() => ($('status').hidden = true), 6000);
}

// Runs a change and reports the result. A failure is explained and gives undefined.
async function attempt(work, done) {
  try {
    const result = await work();
    if (done) say(done);
    return result ?? true;
  } catch (err) {
    if (err.status === 401) location.reload();
    else say(err.message, true);
  }
}

const demoUrl = (demo) => `/api/admin/demos/${demo.id}`;
const current = () => state.demos.find((demo) => demo.id === selected);
const entryButton = (id) => $('list').querySelector(`[data-id="${id}"] button`);

function drawMaster() {
  const count = state.demos.filter((demo) => demo.enabled).length;
  $('online').checked = state.online;
  $('online').disabled = false;
  $('online-label').textContent = state.online ? 'Showcase is online' : 'Showcase is offline';
  $('online-help').textContent = state.online
    ? `Visitors can see ${count} of ${state.demos.length} ${state.demos.length === 1 ? 'demo' : 'demos'}`
    : 'Visitors see an offline message';
}

function entry(demo) {
  const toggle = el('input', { type: 'checkbox', role: 'switch', checked: demo.enabled, 'aria-label': `Show ${demo.title} to visitors` });
  toggle.addEventListener('change', async () => {
    const enabled = toggle.checked;
    toggle.disabled = true;
    const saved = await attempt(
      () => api('PATCH', demoUrl(demo), { enabled }),
      `${demo.title} is ${enabled ? 'on' : 'off'}.`,
    );
    toggle.disabled = false;
    if (!saved) return void (toggle.checked = !enabled);
    demo.enabled = enabled;
    item.classList.toggle('off', !enabled);
    drawNotes();
    if (demo.id === selected) $('stage').classList.toggle('off', !enabled);
    drawMaster();
  });
  const pick = el('button', { type: 'button' }, preview(demo), el('span', {}, el('b', {}, demo.title), el('small')));
  pick.addEventListener('click', () => select(demo.id, true));
  const item = el('li', { className: demo.enabled ? 'entry' : 'entry off', 'data-id': demo.id }, pick, toggle);
  return item;
}

// The first demo that is on leads the showcase.
function drawNotes() {
  const lead = state.demos.find((demo) => demo.enabled);
  state.demos.forEach((demo, i) => {
    $('list').children[i].querySelector('small').textContent = !demo.enabled ? 'Off' : demo === lead ? 'On, shown largest' : 'On';
  });
}

function markSelected() {
  for (const item of $('list').children) {
    const isCurrent = item.dataset.id === selected;
    item.toggleAttribute('data-current', isCurrent);
    if (isCurrent) item.firstChild.setAttribute('aria-current', 'true');
    else item.firstChild.removeAttribute('aria-current');
  }
  const index = state.demos.findIndex((demo) => demo.id === selected);
  $('up').disabled = index <= 0;
  $('down').disabled = index < 0 || index === state.demos.length - 1;
}

function drawList() {
  drawMaster();
  $('list').replaceChildren(...state.demos.map(entry));
  drawNotes();
  markSelected();
}

function drawDetail() {
  const demo = current();
  $('detail').hidden = !demo;
  $('empty').hidden = Boolean(demo);
  if (!demo) return;
  $('stage').replaceChildren(preview(demo));
  $('stage').classList.toggle('off', !demo.enabled);
  $('title').value = demo.title;
  $('description').value = demo.description;
  $('open').href = `/d/${demo.id}`;
}

function select(id, picked = false) {
  selected = id;
  history.replaceState(null, '', id ? `#${id}` : location.pathname);
  markSelected();
  drawDetail();
  // Phones show the list or one demo, not both.
  if (picked && matchMedia('(max-width: 810px)').matches) {
    document.body.classList.add('picked');
    scrollTo(0, 0);
    $('back').focus();
  }
}

function showList() {
  document.body.classList.remove('picked');
  entryButton(selected)?.focus();
}
$('back').addEventListener('click', showList);

async function load(data) {
  state = data ?? (await api('GET', '/api/admin/state'));
  if (!current()) selected = state.demos[0]?.id || '';
  drawList();
  select(selected);
}

for (const key of ['title', 'description']) {
  $(key).addEventListener('change', async () => {
    const demo = current();
    const typed = $(key).value;
    // On failure the typed text stays in place, ready to try again.
    const saved = await attempt(() => api('PATCH', demoUrl(demo), { [key]: typed }), 'Saved.');
    if (!saved) return;
    demo[key] = saved[key];
    if (selected === demo.id && $(key).value === typed) $(key).value = saved[key];
    const focused = document.activeElement?.closest?.('.entry')?.dataset.id;
    drawList();
    if (focused) entryButton(focused)?.focus();
  });
}

for (const [id, step] of [['up', -1], ['down', 1]]) {
  $(id).addEventListener('click', async () => {
    const index = state.demos.findIndex((demo) => demo.id === selected);
    const order = [...state.demos];
    order.splice(index + step, 0, ...order.splice(index, 1));
    $('up').disabled = $('down').disabled = true;
    const saved = await attempt(() => api('PUT', '/api/admin/order', { ids: order.map((demo) => demo.id) }), 'Order saved.');
    if (saved) {
      state.demos = order;
      drawList();
      entryButton(selected)?.scrollIntoView({ block: 'nearest' });
    } else markSelected();
    ($(id).disabled ? $(id === 'up' ? 'down' : 'up') : $(id)).focus();
  });
}

$('replace').addEventListener('change', async () => {
  const demo = current();
  const [file] = $('replace').files;
  $('replace').value = '';
  if (!file) return;
  const saved = await attempt(() => {
    checkSize(file);
    return api('PUT', `${demoUrl(demo)}/file?name=${encodeURIComponent(file.name)}`, file);
  }, `${demo.title} now uses ${file.name}.`);
  if (saved) await attempt(load);
});

$('delete').addEventListener('click', () => {
  const demo = current();
  $('confirm-title').textContent = `Delete ${demo.title}?`;
  $('confirm').returnValue = '';
  $('confirm').onclose = async () => {
    if ($('confirm').returnValue !== 'delete') return;
    const index = state.demos.indexOf(demo);
    if (!(await attempt(() => api('DELETE', demoUrl(demo)), `${demo.title} was deleted.`))) return;
    selected = (state.demos[index + 1] || state.demos[index - 1])?.id || '';
    await attempt(load);
    showList();
  };
  $('confirm').showModal();
});

function checkSize(file) {
  if (file.size > MAX_HTML) throw new Error('It is larger than 10 MB.');
}

async function addFiles(files) {
  const failed = [];
  let added = 0;
  for (const file of files) {
    say(`Adding ${file.name}…`);
    try {
      checkSize(file);
      const demo = await api('POST', `/api/admin/demos?name=${encodeURIComponent(file.name)}`, file);
      if (!added) selected = demo.id;
      added += 1;
    } catch (err) {
      if (err.status === 401) return location.reload();
      failed.push(`${file.name} was not added. ${err.message}`);
    }
  }
  if (added) {
    await attempt(load);
    entryButton(selected)?.scrollIntoView({ block: 'nearest' });
  }
  const good = added ? `${added} ${added === 1 ? 'demo' : 'demos'} added. Switch on when ready.` : '';
  say([good, ...failed].filter(Boolean).join(' '), failed.length > 0);
}

$('files').addEventListener('change', async () => {
  const files = [...$('files').files];
  $('files').value = '';
  if (files.length) await addFiles(files);
});

addEventListener('dragover', (event) => {
  event.preventDefault();
  document.body.classList.add('dragging');
});
addEventListener('dragleave', (event) => {
  if (!event.relatedTarget) document.body.classList.remove('dragging');
});
addEventListener('drop', (event) => {
  event.preventDefault();
  document.body.classList.remove('dragging');
  if (event.dataTransfer.files.length) addFiles([...event.dataTransfer.files]);
});

$('online').addEventListener('change', async () => {
  const online = $('online').checked;
  const saved = await attempt(() => api('PUT', '/api/admin/online', { online }), `The showcase is ${online ? 'online' : 'offline'}.`);
  if (saved) state.online = online;
  drawMaster();
});

$('sign-out').addEventListener('click', () => attempt(() => signOut('admin')));

attempt(() => load(pageData()));
