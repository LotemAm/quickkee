import * as kdbxweb from 'kdbxweb';
import { CARD_FLAG_KEY, TOTP_KEYS, type HistoryField } from '../shared/entry';
import { formatBytes } from '../shared/bytes';
import { toMonthInput } from '../shared/expiry';

type Entry = kdbxweb.KdbxEntry;
const encoder = new TextEncoder();
const size = (value?: string) => value ? encoder.encode(value).byteLength : 0;
const text = (value?: kdbxweb.KdbxEntryField) =>
  value instanceof kdbxweb.ProtectedValue ? value.getText() : value ?? null;

// KDBX entry history size uses UTF-8 strings, decoded binaries and an allowance for metadata.
function historyBytes(entry: Entry) {
  let total = 128 + size(entry.overrideUrl) + size(entry.autoType.defaultSequence);
  for (const tag of entry.tags) total += size(tag);
  for (const { window, keystrokeSequence } of entry.autoType.items) total += size(window) + size(keystrokeSequence);
  for (const [key, item] of entry.customData ?? []) total += size(key) + size(item.value);
  for (const [key, value] of entry.fields) total += size(key) + (typeof value === 'string' ? size(value) : value.byteLength);
  for (const [key, binary] of entry.binaries) total += size(key) + ('hash' in binary ? binary.value : binary).byteLength;
  return total;
}

// kdbxweb's copyFrom (also used by pushHistory) omits these KDBX properties.
function copyMetadata(target: Entry, source: Entry) {
  target.customData = source.customData && structuredClone(source.customData);
  target.qualityCheck = source.qualityCheck;
}

export function snapshot(entry: Entry) {
  entry.pushHistory();
  copyMetadata(entry.history[entry.history.length - 1], entry);
}

export function trimHistory(entry: Entry, meta: kdbxweb.KdbxMeta): boolean {
  const maxItems = meta.historyMaxItems ?? -1;
  const maxSize = meta.historyMaxSize ?? -1;
  let drop = maxItems < 0 ? 0 : Math.max(0, entry.history.length - maxItems);
  if (maxSize >= 0) {
    let remaining = maxSize;
    for (let i = entry.history.length - 1; i >= drop; --i) {
      remaining -= historyBytes(entry.history[i]);
      if (remaining < 0) { drop = i + 1; break; }
    }
  }
  if (!drop) return false;
  entry.removeHistory(0, drop);
  return true;
}

export function restoreContent(entry: Entry, source: Entry) {
  // Keep the live identity, folder, creation and usage metadata. Only expiry belongs to the restored content.
  const { uuid, times } = entry;
  entry.copyFrom(source);
  copyMetadata(entry, source);
  entry.uuid = uuid;
  entry.times = times;
  times.expires = source.times.expires;
  times.expiryTime = source.times.expiryTime;
}

function attachments(entry: Entry) {
  return Array.from(entry.binaries, ([name, binary]) =>
    name + ' (' + formatBytes(('hash' in binary ? binary.value : binary).byteLength) + ')').join('\n') || null;
}

function sameAttachments(a: Entry, b: Entry) {
  if (a.binaries.size !== b.binaries.size) return false;
  for (const [name, binary] of a.binaries) {
    const other = b.binaries.get(name);
    if (!other) return false;
    if ('hash' in binary && 'hash' in other) {
      if (binary.hash !== other.hash) return false;
    } else if (binary !== other) {
      const bytes = (value: typeof binary) => {
        const content = 'hash' in value ? value.value : value;
        return content instanceof kdbxweb.ProtectedValue ? content.getBinary() : new Uint8Array(content);
      };
      const left = bytes(binary), right = bytes(other);
      if (left.length !== right.length || left.some((byte, i) => byte !== right[i])) return false;
    }
  }
  return true;
}

function expiry(entry: Entry) {
  const date = entry.times.expires && entry.times.expiryTime;
  if (!date) return null;
  return text(entry.fields.get(CARD_FLAG_KEY)) === '1' ? toMonthInput(date.getTime()) : date.toLocaleString();
}

/** The same comparison drives the list labels, the preview, and no-op restore detection. */
export function compareEntries(a: Entry, b: Entry): HistoryField[] {
  const rows: HistoryField[] = [];
  function add(label: string, previous: string | null, current: string | null, secret = false, changed = previous !== current) {
    if (previous !== null || current !== null || changed) rows.push({ label, previous, current, secret, changed });
  }
  const card = (e: Entry) => text(e.fields.get(CARD_FLAG_KEY)) === '1';
  const bothCards = card(a) && card(b);
  add('Type', card(a) ? 'Credit card' : 'Login', card(b) ? 'Credit card' : 'Login');
  const labels = new Map([['UserName', bothCards ? 'Card number' : 'Username'], ['Password', bothCards ? 'CVV' : 'Password']]);
  const keys = new Set(['Title', 'UserName', 'Password', 'URL', 'Notes', ...a.fields.keys(), ...b.fields.keys()]);
  for (const key of keys) {
    if (key === CARD_FLAG_KEY || TOTP_KEYS.includes(key)) continue;
    const left = a.fields.get(key), right = b.fields.get(key);
    const protectedLeft = left instanceof kdbxweb.ProtectedValue, protectedRight = right instanceof kdbxweb.ProtectedValue;
    const secret = protectedLeft || protectedRight || key === 'Password' || (key === 'UserName' && (card(a) || card(b)));
    const previous = text(left), current = text(right);
    add(labels.get(key) ?? key, previous, current, secret, previous !== current || protectedLeft !== protectedRight);
  }
  const otp = (e: Entry) => TOTP_KEYS.some(key => text(e.fields.get(key))) ? 'Configured' : null;
  add('Authenticator', otp(a), otp(b), false, TOTP_KEYS.some(key => text(a.fields.get(key)) !== text(b.fields.get(key))));
  add('Expiry', expiry(a), expiry(b), false,
    (a.times.expires ? a.times.expiryTime?.getTime() : null) !== (b.times.expires ? b.times.expiryTime?.getTime() : null));
  add('Attachments', attachments(a), attachments(b), false, !sameAttachments(a, b));
  add('Tags', a.tags.join(', ') || null, b.tags.join(', ') || null);
  add('URL override', a.overrideUrl || null, b.overrideUrl || null);
  const settings = (e: Entry) => [e.icon, e.customIcon?.id, e.bgColor, e.fgColor, e.qualityCheck, e.autoType, [...e.customData ?? []]];
  if (JSON.stringify(settings(a)) !== JSON.stringify(settings(b))) add('KeePass settings', null, null, false, true);
  return rows;
}
