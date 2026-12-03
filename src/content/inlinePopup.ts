import type { EntrySummary } from '../shared/entry';
import { loadSettings } from '../shared/settings';
import { isVisiblyRendered } from './detect';
import { resolvesDark, shadowPalette } from './shadowPalette';

type EntryStub = Pick<EntrySummary, 'id' | 'title' | 'username'>
  & Partial<Pick<EntrySummary, 'hasTotp' | 'totpPeriod'>>;

let host: HTMLElement | null = null;
let root: ShadowRoot | null = null;
let activeIndex = 0;
let currentEntries: EntryStub[] = [];
let currentField: HTMLElement | null = null;
let currentOnSelect: ((e: EntryStub) => void) | null = null;
let rows: HTMLElement[] = [];
let keydownBound = false;
let dark = false;
// Settings are read only once a picker is actually shown, so ordinary frames do no storage I/O.
let themeLoaded = false;
let progressTimer: ReturnType<typeof setInterval> | null = null;

function updateProgressBars(): void {
  const shadow = root;
  if (!shadow) return;
  shadow.querySelectorAll<HTMLElement>('.bar[data-period]').forEach(bar => {
    const period = Number(bar.dataset.period);
    if (!period) return;
    const periodMs = period * 1000;
    const remainingMs = periodMs - (Date.now() % periodMs);
    bar.setAttribute('aria-valuenow', String(Math.max(1, Math.ceil(remainingMs / 1000))));
    const fill = bar.firstElementChild as HTMLElement | null;
    if (fill) fill.style.width = `${(remainingMs / periodMs) * 100}%`;
  });
}

const MIN_VISIBLE_PX = 4;

/** A row may be selected only if the user can actually see the picker there:
 * host attached and rendered, no ancestor transparent, at least a 4px-by-4px slice
 * of the row inside the viewport, and the host is the topmost element at the
 * center of that visible slice. */
export function isPresentedToUser(pickerHost: HTMLElement, row: HTMLElement): boolean {
  const doc = pickerHost.ownerDocument;
  const view = doc.defaultView;
  if (!view || !pickerHost.isConnected || pickerHost.style.display === 'none') return false;
  if (!isVisiblyRendered(pickerHost)) return false;
  for (let el: Element | null = pickerHost; el; el = el.parentElement) {
    if (Number(view.getComputedStyle(el).opacity) < 1) return false;
  }
  if (typeof pickerHost.checkVisibility === 'function' &&
      !pickerHost.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false;
  // A row partly clipped (e.g. by a small iframe) is still visible; require a usable visible
  // slice and hit-test at its center rather than at the row's full center.
  const rect = row.getBoundingClientRect();
  const left = Math.max(rect.left, 0), right = Math.min(rect.left + rect.width, view.innerWidth);
  const top = Math.max(rect.top, 0), bottom = Math.min(rect.top + rect.height, view.innerHeight);
  if (right - left < MIN_VISIBLE_PX || bottom - top < MIN_VISIBLE_PX) return false;
  const x = (left + right) / 2, y = (top + bottom) / 2;
  return typeof doc.elementFromPoint === 'function' && doc.elementFromPoint(x, y) === pickerHost;
}

function ensureHost(): ShadowRoot {
  if (!host) {
    host = document.createElement('div');
    host.setAttribute('data-quickkee-popup', 'true');
    host.style.cssText = 'position:absolute;z-index:2147483647;display:none';
    root = host.attachShadow({ mode: 'closed' });
    document.body.appendChild(host);
  }
  return root!;
}

function render(shadow: ShadowRoot): void {
  const c = shadowPalette(dark);

  shadow.replaceChildren();
  rows = [];

  const style = document.createElement('style');
  style.textContent = `
    .p{background:${c.bg};border:1px solid ${c.border};border-radius:6px;
       box-shadow:${c.shadow};overflow:hidden;
       font:13px/1.4 system-ui,-apple-system,sans-serif;color:${c.text}}
    .h{padding:5px 10px;font-size:11px;color:${c.muted};border-bottom:1px solid ${c.border}}
    .e{padding:7px 10px;cursor:pointer;border-bottom:1px solid ${c.border}}
    .e:last-child{border-bottom:none}
    .e:hover,.e.active{background:${c.hover}}
    .t{font-weight:500}
    .u{font-size:11px;color:${c.muted};margin-top:1px}
    .bar{height:3px;margin-top:5px;background:${c.hover};border-radius:999px;overflow:hidden}
    .bar>span{display:block;height:100%;background:${c.text};border-radius:999px}
  `;

  const panel = document.createElement('div');
  panel.className = 'p';

  const header = document.createElement('div');
  header.className = 'h';
  header.textContent = 'QuickKee';
  panel.appendChild(header);

  currentEntries.forEach((e, i) => {
    const row = document.createElement('div');
    row.className = i === activeIndex ? 'e active' : 'e';

    const title = document.createElement('div');
    title.className = 't';
    title.textContent = e.title;

    const username = document.createElement('div');
    username.className = 'u';
    username.textContent = e.username;

    row.appendChild(title);
    row.appendChild(username);
    if (e.hasTotp && e.totpPeriod) {
      const periodMs = e.totpPeriod * 1000;
      const remainingMs = periodMs - (Date.now() % periodMs);
      const bar = document.createElement('div');
      bar.className = 'bar';
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-label', 'TOTP time remaining');
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', String(e.totpPeriod));
      bar.setAttribute('aria-valuenow', String(Math.max(1, Math.ceil(remainingMs / 1000))));
      bar.dataset.period = String(e.totpPeriod);
      const fill = document.createElement('span');
      fill.style.width = `${(remainingMs / periodMs) * 100}%`;
      bar.appendChild(fill); row.appendChild(bar);
    }
    row.addEventListener('mousedown', ev => {
      if (!ev.isTrusted) return;
      ev.preventDefault();
      select(i);
    });

    rows.push(row);
    panel.appendChild(row);
  });

  shadow.appendChild(style);
  shadow.appendChild(panel);
}

function select(i: number): void {
  const entry = currentEntries[i];
  const onSelect = currentOnSelect;
  const row = rows[i];
  const presented = !!host && !!row && isPresentedToUser(host, row);
  hidePopup();
  if (presented && entry && onSelect) onSelect(entry);
}

function onKeydown(ev: KeyboardEvent): void {
  if (!ev.isTrusted || !host || host.style.display === 'none' || currentEntries.length === 0) return;
  if (!currentField || document.activeElement !== currentField) return;
  if (ev.key === 'ArrowDown') {
    ev.preventDefault();
    activeIndex = (activeIndex + 1) % currentEntries.length;
    render(root!);
  } else if (ev.key === 'ArrowUp') {
    ev.preventDefault();
    activeIndex = (activeIndex - 1 + currentEntries.length) % currentEntries.length;
    render(root!);
  } else if (ev.key === 'Enter') {
    ev.preventDefault();
    select(activeIndex);
  } else if (ev.key === 'Escape') {
    ev.preventDefault();
    const field = currentField;
    hidePopup();
    field?.focus();
  }
}

// A field near the bottom of a small viewport (e.g. a payment iframe) would push the picker
// out of view, where isPresentedToUser rightly refuses selections. Open it above the field
// instead when it does not fit below and there is more room above.
function placeAboveIfClipped(fieldRect: DOMRect): void {
  if (!host) return;
  const height = host.offsetHeight;
  const roomBelow = window.innerHeight - fieldRect.bottom - 2;
  const roomAbove = fieldRect.top - 2;
  if (height <= roomBelow || roomAbove <= roomBelow) return;
  host.style.top = `${fieldRect.top + window.scrollY - 2 - height}px`;
}

export function showPopup(field: HTMLElement, entries: EntryStub[], onSelect: (e: EntryStub) => void): void {
  const shadow = ensureHost();
  const rect = field.getBoundingClientRect();
  host!.style.cssText =
    `position:absolute;z-index:2147483647;` +
    `top:${rect.bottom + window.scrollY + 2}px;` +
    `left:${rect.left + window.scrollX}px;` +
    `min-width:${rect.width}px`;

  currentEntries = entries;
  currentField = field;
  currentOnSelect = onSelect;
  activeIndex = 0;
  render(shadow);
  placeAboveIfClipped(rect);
  if (!themeLoaded) {
    themeLoaded = true;
    // The first picker may paint in the light palette for one frame, then re-render.
    void loadSettings().then(s => {
      dark = resolvesDark(s.theme);
      if (root && currentEntries.length) render(root);
    }).catch(() => {});
  }

  if (progressTimer) clearInterval(progressTimer);
  progressTimer = entries.some(entry => entry.hasTotp && entry.totpPeriod)
    ? setInterval(updateProgressBars, 250)
    : null;

  if (!keydownBound) { document.addEventListener('keydown', onKeydown, true); keydownBound = true; }
}

export function hidePopup(): void {
  if (host) host.style.display = 'none';
  root?.replaceChildren();
  rows = [];
  currentEntries = [];
  currentOnSelect = null;
  currentField = null;
  activeIndex = 0;
  if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
  if (keydownBound) {
    document.removeEventListener('keydown', onKeydown, true);
    keydownBound = false;
  }
}
