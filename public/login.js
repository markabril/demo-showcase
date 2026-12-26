import { api } from './common.js';

// Shared by the visitor and admin sign-in pages.
const $ = (id) => document.getElementById(id);
const role = location.pathname === '/admin' ? 'admin' : 'visitor';
const button = $('form').querySelector('[type="submit"]');

function reveal(show) {
  $('password').type = show ? 'text' : 'password';
  $('reveal').textContent = show ? 'Hide' : 'Show';
  $('reveal').setAttribute('aria-label', show ? 'Hide password' : 'Show password');
}
$('reveal')?.addEventListener('click', () => reveal($('password').type === 'password'));

$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  button.disabled = true;
  $('error').textContent = '';
  try {
    await api('POST', '/api/login', { role, password: $('password').value });
  } catch (err) {
    $('error').textContent = err.message;
    button.disabled = false;
    $('password').select();
    return;
  }
  if (role === 'admin') {
    // Hide the password again, then let the big switch flip before the dashboard opens.
    reveal(false);
    document.body.classList.add('open');
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) await new Promise((done) => setTimeout(done, 450));
    location.reload();
    return;
  }
  const next = new URLSearchParams(location.search).get('next') || '';
  location.replace(/^\/d\/[0-9a-f]{12}$/.test(next) ? next : '/');
});
