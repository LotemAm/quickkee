import type { PwGenOpts } from './pwgen';
import type { TotpConfig } from '../background/totp';

export type DraftSubmission =
  | { status: 'creating' | 'unknown'; sessionKey: string }
  | { status: 'created' | 'saved'; sessionKey: string; entryId: string };

export interface CreateDraft {
  url: string;
  title: string;
  username: string;
  password: string;
  groupId: string;
  entryUrl: string;
  opts: PwGenOpts;
  savedAt: number;
  totp?: TotpConfig | null;
  submission?: DraftSubmission;
}

// One storage.session key per draft, so a keystroke is a single small write.
const PREFIX = 'createDraft:';
const LEGACY_KEY = 'createDraft';
export const DRAFT_TTL_MS = 10 * 60 * 1000;

const keyFor = (url: string) => PREFIX + url;
const isDraftKey = (key: string) => key.startsWith(PREFIX);

function isFresh(d: CreateDraft, now = Date.now()): boolean {
  return now - d.savedAt <= DRAFT_TTL_MS;
}

async function pruneExpiredDrafts(): Promise<void> {
  const area = chrome.storage.session;
  // Without getKeys the only enumeration is get(null), which would also hand the popup
  // the OAuth state and tokens kept in session storage. Skip the sweep instead.
  if (typeof area.getKeys !== 'function') return;
  try {
    const keys = (await area.getKeys()).filter(isDraftKey);
    if (!keys.length) return;
    const drafts = await area.get<Record<string, CreateDraft>>(keys);
    const stale = Object.keys(drafts).filter(key => !isFresh(drafts[key]));
    if (stale.length) await area.remove(stale);
  } catch {
    // Best effort: expired drafts are never returned, and locking removes them all.
  }
}

export async function loadDraft(url: string): Promise<CreateDraft | null> {
  const key = keyFor(url);
  const d = (await chrome.storage.session.get<Record<string, CreateDraft>>(key))[key];
  const draft = d && isFresh(d) ? d : null;
  void pruneExpiredDrafts();
  return draft;
}

export async function saveDraft(d: CreateDraft, isAlive: () => boolean = () => true): Promise<void> {
  if (!isAlive()) return;
  await chrome.storage.session.set({ [keyFor(d.url)]: { ...d, savedAt: Date.now() } });
}

export async function clearDraft(url: string, isAlive: () => boolean = () => true): Promise<void> {
  if (!isAlive()) return;
  await chrome.storage.session.remove(keyFor(url));
}

export async function clearAllDrafts(): Promise<void> {
  const area = chrome.storage.session;
  // The get(null) fallback only runs in the service worker, which already holds all session data.
  const keys = typeof area.getKeys === 'function' ? await area.getKeys() : Object.keys(await area.get(null));
  await area.remove([LEGACY_KEY, ...keys.filter(isDraftKey)]);
}
