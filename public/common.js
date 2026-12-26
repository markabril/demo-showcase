export async function api(method, url, body) {
  const isFile = body instanceof Blob;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body === undefined || isFile ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined || isFile ? body : JSON.stringify(body),
    });
  } catch {
    throw new Error('Could not reach the server. Check your connection and try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data.error || `The server answered with an error (${res.status}).`);
    error.status = res.status;
    throw error;
  }
  return data;
}

// The first set of data arrives inside the page. It is null when the server has something to explain.
export const pageData = () => JSON.parse(document.getElementById('data').textContent);

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.includes('-') || key === 'role') node.setAttribute(key, value);
    else node[key] = value;
  }
  node.append(...children);
  return node;
}

// Demos are drawn at desktop width, then scaled down to fit the card.
const VIEW_WIDTH = 1280;
const resizer = new ResizeObserver((entries) => {
  for (const { target, contentRect } of entries) {
    target.firstChild.style.transform = `scale(${contentRect.width / VIEW_WIDTH})`;
  }
});

export function preview(demo) {
  const frame = el('iframe', {
    loading: 'lazy',
    src: `/d/${demo.id}?v=${demo.v}`,
    title: `Preview of ${demo.title}`,
    tabIndex: -1,
    scrolling: 'no',
    'aria-hidden': 'true',
  });
  frame.setAttribute('sandbox', 'allow-scripts');
  const box = el('div', { className: 'preview' }, frame);
  resizer.observe(box);
  return box;
}

export async function signOut(role) {
  await api('POST', '/api/logout', { role });
  location.reload();
}
