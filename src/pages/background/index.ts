import { Vault } from '../../background/vault';
import { AutoLock } from '../../background/autolock';
import { updateIconForTab } from '../../background/icon';
import { shouldWarnCertError } from '../../background/certwarn';
import type { Request } from '../../shared/messages';
import { retryPending } from '../../background/sync';
import type { DbSource } from '../../shared/dbSource';
import { clearAllDrafts } from '../../shared/createDraft';
import { makeRouter, depsFor, CLIPBOARD_CLEAR_ALARM, type SwContext } from './router';
import { registerTestCommands } from './testCommands';
import { CredentialCaptureStore } from '../../background/credentialCaptureStore';
import { createVaultStatusPublisher } from '../../background/vaultStatus';
import { openWelcomeOnInstall } from '../../background/welcome';
import {
  GOOGLE_HOSTED_CALLBACK_MESSAGE,
  handleHostedGoogleOAuthMessage,
} from '../../background/sources/googleOAuth';

const vault = new Vault();
const credentialCaptures = new CredentialCaptureStore();
let handle: FileSystemFileHandle | null = null;
const autolock = new AutoLock(() => doLock());

chrome.runtime.onInstalled.addListener(openWelcomeOnInstall);

let pendingClipboardHash: string | null = null;
// Bumped by every schedule/cancel so an in-flight clear can tell a newer copy replaced its hash.
let clipboardEpoch = 0;

async function persistPendingClipboardHash(hash: string | null): Promise<void> {
  clipboardEpoch++;
  pendingClipboardHash = hash;
  try {
    if (hash === null) await chrome.storage.session.remove('qkClipHash');
    else await chrome.storage.session.set({ qkClipHash: hash });
  } catch { /* storage.session may be unavailable in some test/dev contexts */ }
}

async function readPendingClipboardHash(): Promise<string | null> {
  if (pendingClipboardHash !== null) return pendingClipboardHash;
  try {
    const { qkClipHash } = await chrome.storage.session.get('qkClipHash');
    return typeof qkClipHash === 'string' ? qkClipHash : null;
  } catch { return null; }
}

async function ensureOffscreen(): Promise<void> {
  const has = await chrome.offscreen.hasDocument?.();
  if (has) return;
  await chrome.offscreen.createDocument({
    url: chrome.runtime.getURL('src/pages/offscreen/index.html'),
    reasons: [chrome.offscreen.Reason.CLIPBOARD],
    justification: 'Clear copied password from the clipboard after the configured timeout',
  });
}

async function runClipboardClear(): Promise<void> {
  const epoch = clipboardEpoch;
  const textHash = await readPendingClipboardHash();
  if (!textHash) return;
  try {
    await ensureOffscreen();
    await chrome.runtime.sendMessage({ __qkOffscreen: true, cmd: 'clearIfMatch', textHash });
  } catch { /* offscreen document unavailable; nothing more we can do */ }
  finally {
    await chrome.offscreen.closeDocument?.().catch(() => {});
    if (clipboardEpoch === epoch) await persistPendingClipboardHash(null);
  }
}

let currentSource: DbSource | null = null;
// Set when a background retry found the cloud account needs signing in again. Compared by
// identity with currentSource, so locking or opening another vault (a new source object)
// clears it implicitly; retries stay off until the user reconnects or saves successfully.
let reconnectSource: DbSource | null = null;
const onlineNow = () => (typeof navigator !== 'undefined' ? navigator.onLine : true);

// Tracks tabs with an active cert-warning badge so match-count updates don't overwrite them.
const warnedTabs = new Set<number>();
const vaultStatus = createVaultStatusPublisher(() => ({
  generation: vault.lifecycleGeneration, locked: !vault.isOpen(), dbName: handle?.name, dirty: vault.dirty,
}));
chrome.runtime.onConnect.addListener(vaultStatus.connect);

function doLock(reason?: 'startup') {
  const wasOpen = vault.isOpen();
  vault.lock(); handle = null; currentSource = null; reconnectSource = null; autolock.disarm();
  vaultStatus.publish(); syncKeepalive();
  // Drafts and captures in storage.session can outlive a worker that died without onSuspend,
  // so always clear them. Icons only change when this worker had a vault open (or on browser
  // start, to reset badges that survived); an idle worker suspending skips the per-tab refresh.
  void clearAllDrafts(); void credentialCaptures.clearAll();
  if (wasOpen || reason === 'startup') void refreshAllIcons();
}

// Push "a save/update prompt is waiting" to the tab's top frame instead of having every page
// load poll for one. The content script still fetches the prompt via getPendingCredentialPrompt,
// which re-checks sender authority; this message is only a hint.
const PROMPT_READY = 'credentialPromptReady';
function notifyCredentialPrompt(tabId: number, attempt = 0): void {
  void chrome.tabs.sendMessage(tabId, { type: PROMPT_READY }, { frameId: 0 }).catch(() => {
    // Receiver not ready yet (content scripts run at document_idle) — retry twice.
    if (attempt < 2) setTimeout(() => notifyCredentialPrompt(tabId, attempt + 1), attempt === 0 ? 500 : 1_000);
  });
}

const ctx: SwContext = {
  vault,
  credentialCaptures,
  autolock,
  getHandle: () => handle,
  setHandle: h => { handle = h; },
  getCurrentSource: () => currentSource,
  setCurrentSource: s => { currentSource = s; },
  doLock,
  refreshAllIcons,
  online: onlineNow,
  persistPendingClipboardHash,
  publishStatus: () => { vaultStatus.publish(); syncKeepalive(); },
  notifyCredentialPrompt,
  markReconnectNeeded: s => { reconnectSource = s; },
  clearReconnectNeeded: () => { reconnectSource = null; },
  needsReconnect: () => reconnectSource !== null && reconnectSource === currentSource,
};

const handle_ = makeRouter(ctx);

chrome.runtime.onMessage.addListener((req: Request, sender, sendResponse) => {
  if ((req as unknown as { __qk?: string }).__qk === 'test') return false;
  if ((req as unknown as { __qkOffscreen?: boolean }).__qkOffscreen) return false;
  handle_(req, sender).then(sendResponse).catch(e => sendResponse({ ok: false, error: String(e) }));
  return true; // async
});

chrome.runtime.onMessageExternal.addListener((message: unknown, sender, sendResponse) => {
  if (typeof message !== 'object' || message === null
    || (message as { type?: unknown }).type !== GOOGLE_HOSTED_CALLBACK_MESSAGE) return false;
  handleHostedGoogleOAuthMessage(message, sender).then(response => {
    sendResponse(response);
    if (response.close && sender.tab?.id != null) {
      setTimeout(() => { void chrome.tabs.remove(sender.tab!.id!).catch(() => {}); }, 150);
    }
  }).catch(() => sendResponse({ ok: false, close: false, error: 'authRequired' }));
  return true;
});

// keepalive: alarm heartbeat keeps the SW from idling out while unlocked.
// 0.5 is Chrome's documented floor for periodInMinutes (30s, since Chrome 120); values
// below it are silently clamped up with a console warning, so state the real value instead
// of relying on that clamp. Whether this alarm cadence is actually sufficient to outrun the
// SW's 30s idle-eviction deadline is unconfirmed.
// The alarm exists only while a vault is open: a locked worker has nothing to keep alive,
// and an always-on alarm would wake it every 30 s forever.
const KEEPALIVE_ALARM = 'keepalive';
let keepaliveArmed = false;
function syncKeepalive(): void {
  const want = vault.isOpen();
  if (want === keepaliveArmed) return;
  keepaliveArmed = want;
  if (want) void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
  else void chrome.alarms.clear(KEEPALIVE_ALARM);
}
// Alarms outlive the worker; the vault (in memory) does not, so drop any alarm a previous
// worker instance left behind. The vault is never open at startup.
void chrome.alarms.clear(KEEPALIVE_ALARM);

// retry deferred cloud uploads when connectivity returns or on the keepalive tick
async function tryRetry() {
  const source = currentSource;
  const session = vault.lifecycleGeneration;
  if (source?.kind !== 'cloud' || !onlineNow() || reconnectSource === source) return;
  try {
    // 'background': this path must never open a sign-in window or tab.
    const outcome = await retryPending(source, depsFor(ctx, source, 'background'));
    if (outcome?.authRequired && source === currentSource && session === vault.lifecycleGeneration) reconnectSource = source;
  } catch { /* stays pending */ }
  finally {
    if (source === currentSource && session === vault.lifecycleGeneration) vaultStatus.publish();
  }
}
if (typeof self !== 'undefined' && 'addEventListener' in self) self.addEventListener('online', () => void tryRetry());
chrome.alarms.onAlarm.addListener(a => {
  switch (a.name) {
    case 'keepalive':
      if (vault.isOpen()) void chrome.runtime.getPlatformInfo(); // keepalive heartbeat (preserve MVP behavior)
      void tryRetry();
      break;
    case CLIPBOARD_CLEAR_ALARM:
      void runClipboardClear();
      break;
  }
});

// lock on browser close / SW suspend
chrome.runtime.onSuspend.addListener(() => doLock());
chrome.runtime.onStartup.addListener(() => doLock('startup'));

// per-tab icon
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === 'complete' && vault.isOpen()) {
    // A staged capture survives the post-submit navigation; tell the new page to show its prompt.
    // Locked: no capture work at all (doLock already cleared captures).
    void credentialCaptures.hasPendingForTab(tabId).then(has => { if (has) notifyCredentialPrompt(tabId); }).catch(() => {});
  }
  if (info.status === 'complete' && tab.url) {
    if (warnedTabs.has(tabId)) return; // cert warning badge takes priority
    void updateIconForTab(tabId, tab.url, vault);
  }
});
chrome.tabs.onRemoved.addListener(tabId => {
  removeWarnedTab(tabId);
  void credentialCaptures.clearTab(tabId);
});
// Counting matches is the expensive part, so the burst after unlock counts each distinct URL
// once and yields between chunks to let other worker events run.
const ICON_BATCH = 8;
async function refreshAllIcons() {
  const tabs = (await chrome.tabs.query({})).filter(t => t.id && t.url && !warnedTabs.has(t.id));
  let counts = new Map<string, number>();
  let stamp = '';
  const cached = {
    isOpen: () => vault.isOpen(),
    countForUrl: (url: string) => {
      let n = counts.get(url);
      if (n === undefined) { n = vault.countForUrl(url); counts.set(url, n); }
      return n;
    },
  };
  for (let i = 0; i < tabs.length; i += ICON_BATCH) {
    // Counts are reused only while the same vault session holds the same entries.
    const now = `${vault.lifecycleGeneration}:${vault.mutationVersion}`;
    if (now !== stamp) { counts = new Map(); stamp = now; }
    await Promise.all(tabs.slice(i, i + ICON_BATCH)
      .filter(t => !warnedTabs.has(t.id!)) // may have been warned during a yield
      .map(t => updateIconForTab(t.id!, t.url!, cached).catch(() => {})));
    if (i + ICON_BATCH < tabs.length) await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
}

// open side panel on action click is configured in panel task
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false }).catch(() => {});

// certificate error warning badge
// Clear the warning when a new top-frame navigation starts so a stale ! doesn't linger.
// The navigation listener is registered only while some tab is warned, so ordinary browsing
// (every frame of every tab) does not wake the worker. This is safe in MV3 despite being
// registered asynchronously: `warnedTabs` lives only in this worker's memory and only
// `onErrorOccurred` below fills it, so a restarted worker starts empty and needs no listener.
function onTopNavigation(details: chrome.webNavigation.WebNavigationBaseCallbackDetails) {
  if (details.frameId !== 0) return;
  removeWarnedTab(details.tabId);
}
function addWarnedTab(tabId: number) {
  if (warnedTabs.size === 0) chrome.webNavigation.onBeforeNavigate.addListener(onTopNavigation);
  warnedTabs.add(tabId);
}
function removeWarnedTab(tabId: number) {
  if (!warnedTabs.delete(tabId)) return;
  if (warnedTabs.size === 0) chrome.webNavigation.onBeforeNavigate.removeListener(onTopNavigation);
}

// Certificate errors only happen on https, so plain-http and non-web frames never wake the worker.
chrome.webNavigation.onErrorOccurred.addListener(details => {
  if (details.frameId !== 0 || !shouldWarnCertError(details)) return;
  addWarnedTab(details.tabId);
  void chrome.action.setBadgeText({ tabId: details.tabId, text: '!' });
  void chrome.action.setBadgeBackgroundColor({ tabId: details.tabId, color: '#dc2626' });
  void chrome.action.setTitle({ tabId: details.tabId, title: 'Warning: certificate error on this site' });
}, { url: [{ schemes: ['https'] }] });

// Registered synchronously (not via dynamic import) so the test-command listener is live
// before the E2E harness can send its first `__qk: 'test'` message; a dynamic import here
// raced the harness and dropped early messages. The `if` stays a statically analyzable
// `import.meta.env.VITE_QK_TEST === '1'` check so production builds still dead-code-eliminate
// this branch (and, since it becomes the only reference to `registerTestCommands`, the
// unused import + the whole testCommands module get tree-shaken out too).
if (import.meta.env.VITE_QK_TEST === '1') {
  registerTestCommands({ ...ctx, warnedTabs });
}
