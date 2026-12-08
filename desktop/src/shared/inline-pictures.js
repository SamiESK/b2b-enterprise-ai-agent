import { openImageLightbox } from './image-lightbox.js';

const SHOWN_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

const SAVE_ICON = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/></svg>';
const COPY_ICON = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';
const GONE_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m3 16 5-5 4 4"/><path d="m4 4 16 16"/></svg>';

export const GONE_TEXT = 'This picture is no longer kept. Ask again to make a new one.';
export const FAILED_TEXT = 'This picture could not be loaded.';

function _list(pictures) {
  const seen = new Set();
  const out = [];
  for (const p of Array.isArray(pictures) ? pictures : []) {
    if (!p || typeof p.id !== 'string' || !p.id || seen.has(p.id)) continue;
    seen.add(p.id);
    out.push(p);
  }
  return out;
}

function _title(picture) {
  if (picture.alt) return String(picture.alt);
  return String(picture.name || 'Picture').replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ').trim() || 'Picture';
}

function _button(label, icon, run) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'qm-picture-btn';
  const set = (text) => { btn.innerHTML = `${icon}<span></span>`; btn.lastChild.textContent = text; };
  set(label);
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (btn.disabled) return;
    btn.disabled = true;
    let text = label;
    try { text = await run(); } catch { text = label; }
    btn.disabled = false;
    set(text || label);
  });
  return btn;
}

function _placeholder(fig, picture, api, gone) {
  fig.className = 'qm-picture qm-picture--gone';
  fig.replaceChildren();
  const box = document.createElement('div');
  box.className = 'qm-picture-gone';
  box.setAttribute('role', 'img');
  box.setAttribute('aria-label', `${_title(picture)}: ${gone ? GONE_TEXT : FAILED_TEXT}`);
  const icon = document.createElement('span');
  icon.className = 'qm-picture-gone-icon';
  icon.innerHTML = GONE_ICON;
  const text = document.createElement('div');
  text.className = 'qm-picture-gone-text';
  const name = document.createElement('div');
  name.className = 'qm-picture-name';
  name.textContent = picture.name || 'Picture';
  const why = document.createElement('div');
  why.className = 'qm-picture-why';
  why.textContent = gone ? GONE_TEXT : FAILED_TEXT;
  text.appendChild(name);
  text.appendChild(why);
  box.appendChild(icon);
  box.appendChild(text);
  if (!gone) {
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'qm-picture-btn qm-picture-retry';
    retry.textContent = 'Try again';
    retry.addEventListener('click', () => { _load(fig, picture, api); });
    box.appendChild(retry);
  }
  fig.appendChild(box);
}

function _show(fig, picture, file, api) {
  const name = file.name || picture.name || 'picture.png';
  const url = `data:${file.mime};base64,${file.base64}`;
  fig.className = 'qm-picture';
  fig.replaceChildren();
  const img = document.createElement('img');
  img.className = 'qm-picture-img';
  img.alt = _title(picture);
  img.title = 'Click to open larger';
  img.src = url;
  img.addEventListener('click', () => openImageLightbox(url));
  img.addEventListener('error', () => _placeholder(fig, picture, api, false));
  const bar = document.createElement('figcaption');
  bar.className = 'qm-picture-bar';
  const label = document.createElement('span');
  label.className = 'qm-picture-name';
  label.textContent = name;
  const acts = document.createElement('span');
  acts.className = 'qm-picture-acts';
  acts.appendChild(_button('Save', SAVE_ICON, async () => {
    const r = await api.downloadFile(name, file.base64);
    return r && r.path ? 'Saved' : 'Not saved';
  }));
  acts.appendChild(_button('Copy', COPY_ICON, async () => {
    const r = await api.copyPicture(file.base64);
    return r && r.ok ? 'Copied' : 'Not copied';
  }));
  bar.appendChild(label);
  bar.appendChild(acts);
  fig.appendChild(img);
  fig.appendChild(bar);
}

async function _load(fig, picture, api) {
  fig.className = 'qm-picture qm-picture--loading';
  fig.replaceChildren();
  const wait = document.createElement('div');
  wait.className = 'qm-picture-wait';
  wait.textContent = 'Loading the picture…';
  fig.appendChild(wait);
  let got = null;
  try { got = await api.fetchPicture(picture.id); } catch { got = null; }
  if (got && got.ok && got.base64 && SHOWN_TYPES.has(got.mime)) _show(fig, picture, got, api);
  else _placeholder(fig, picture, api, !!(got && got.gone));
  try { if (typeof api.onSettled === 'function') api.onSettled(fig); } catch {}
}

function _figure(picture, api) {
  const fig = document.createElement('figure');
  fig.dataset.pictureId = picture.id;
  _load(fig, picture, api);
  return fig;
}

export function buildPictures(pictures, api) {
  const wrap = document.createElement('div');
  wrap.className = 'qm-pictures';
  for (const p of _list(pictures)) wrap.appendChild(_figure(p, api));
  return wrap;
}

export function placePictures(host, pictures, api, { after = null } = {}) {
  const list = _list(pictures);
  if (!host || !list.length) return null;
  let wrap = host.querySelector('.qm-pictures');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'qm-pictures';
    if (after && after.parentElement === host) host.insertBefore(wrap, after.nextSibling);
    else host.appendChild(wrap);
  }
  for (const p of list) {
    if ([...wrap.children].some((el) => el.dataset.pictureId === p.id)) continue;
    wrap.appendChild(_figure(p, api));
  }
  return wrap;
}

export function coversFile(host, file) {
  const ids = file && Array.isArray(file.pictureIds) ? file.pictureIds : [];
  if (!host || !ids.length) return false;
  const shown = new Set([...host.querySelectorAll('.qm-pictures [data-picture-id]')].map((el) => el.dataset.pictureId));
  return ids.every((id) => shown.has(id));
}
