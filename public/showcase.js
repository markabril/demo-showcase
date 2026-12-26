import { api, el, pageData, preview, signOut } from './common.js';

const $ = (id) => document.getElementById(id);
const say = (text) => {
  $('notice').textContent = text;
  $('notice').hidden = false;
};

$('sign-out').addEventListener('click', () => signOut('visitor').catch((err) => say(err.message)));

function work(demo) {
  const link = el('a', { href: `/d/${demo.id}`, target: '_blank', rel: 'noopener' }, demo.title);
  const about = demo.description ? [el('p', {}, demo.description)] : [];
  return el('li', { className: 'work', id: demo.id }, preview(demo), el('h2', {}, link), ...about);
}

// Marks the demos on screen in the side index.
function followScroll(works, links) {
  const linkFor = new Map(works.map((item, i) => [item, links[i]]));
  const watcher = new IntersectionObserver(
    (entries) => entries.forEach((entry) => linkFor.get(entry.target).classList.toggle('seen', entry.intersectionRatio >= 0.6)),
    { threshold: [0, 0.6] },
  );
  works.forEach((item) => watcher.observe(item));
}

try {
  const { online, admin, demos } = pageData() ?? (await api('GET', '/api/showcase'));
  // Admins sign out from the dashboard; here the button would only end a visitor session.
  $('sign-out').hidden = admin;
  if (!online) say('The showcase is offline. Only you can see this page, because you are signed in as admin.');
  else if (!demos.length) say('There are no demos to show yet. Check back soon.');
  const works = demos.map(work);
  const links = demos.map((demo) => el('a', { href: `#${demo.id}` }, demo.title));
  $('works').append(...works);
  $('index').append(...links);
  if (works.length) followScroll(works, links);
} catch (err) {
  if (err.status === 401) location.reload();
  else say(err.message);
}
