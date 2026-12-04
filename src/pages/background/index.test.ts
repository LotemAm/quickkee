import type { SwContext } from './router';
import { VAULT_STATUS_PORT } from '../../shared/vaultStatus';

const state = vi.hoisted(() => ({ ctx: null as SwContext | null, clearDrafts: vi.fn(), retry: vi.fn() }));
vi.mock('./router', () => ({ CLIPBOARD_CLEAR_ALARM: 'clipboard-clear', depsFor: vi.fn(),
  makeRouter: (ctx: SwContext) => { state.ctx = ctx; return vi.fn(); } }));
vi.mock('./testCommands', () => ({ registerTestCommands: vi.fn() }));
vi.mock('../../background/vault', () => ({ Vault: class {
  lifecycleGeneration = 1; dirty = true; open = true;
  isOpen() { return this.open; }
  lock() { this.lifecycleGeneration++; this.open = false; this.dirty = false; }
} }));
vi.mock('../../background/autolock', () => ({ AutoLock: class { disarm = vi.fn(); } }));
vi.mock('../../background/credentialCaptureStore', () => ({ CredentialCaptureStore: class { clearAll = vi.fn(); clearTab = vi.fn(); hasPendingForTab = vi.fn(); } }));
vi.mock('../../background/icon', () => ({ updateIconForTab: vi.fn() }));
vi.mock('../../background/sync', () => ({ retryPending: state.retry }));
vi.mock('../../shared/createDraft', () => ({ clearAllDrafts: state.clearDrafts }));
vi.mock('../../background/sources/googleOAuth', () => ({ GOOGLE_HOSTED_CALLBACK_MESSAGE: 'oauth', handleHostedGoogleOAuthMessage: vi.fn() }));

function event() {
  const listeners = new Set<(...args: unknown[]) => void>();
  const filters: unknown[] = [];
  return { addListener: (fn: (...args: unknown[]) => void, filter?: unknown) => { listeners.add(fn); filters.push(filter); },
    removeListener: (fn: (...args: unknown[]) => void) => listeners.delete(fn),
    fire: (...args: unknown[]) => [...listeners].forEach(fn => fn(...args)),
    get size() { return listeners.size; }, filters };
}
async function setup() {
  vi.resetModules();
  const runtime = { id: 'own', getURL: (path: string) => `chrome-extension://own/${path}`,
    onConnect: event(), onMessage: event(), onMessageExternal: event(), onSuspend: event(), onStartup: event(), onInstalled: event(), getPlatformInfo: vi.fn(),
    sendMessage: vi.fn(async (_message: unknown) => ({ done: true })) };
  const offscreen = { hasDocument: vi.fn(async () => false), createDocument: vi.fn(async () => {}),
    closeDocument: vi.fn(async () => {}), Reason: { CLIPBOARD: 'CLIPBOARD' } };
  const storage = { session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}), remove: vi.fn(async () => {}) } };
  const alarms = { create: vi.fn(), clear: vi.fn(), onAlarm: event() };
  const webNavigation = { onBeforeNavigate: event(), onErrorOccurred: event() };
  vi.stubGlobal('chrome', { runtime, alarms, offscreen, storage,
    tabs: { onUpdated: event(), onRemoved: event(), query: vi.fn(async () => []), sendMessage: vi.fn(async () => undefined) },
    webNavigation, action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn(), setTitle: vi.fn() } });
  await import('./index');
  const port = { name: VAULT_STATUS_PORT, sender: { id: 'own', url: runtime.getURL('src/pages/popup/index.html') },
    postMessage: vi.fn(), disconnect: vi.fn(), onDisconnect: event(), onMessage: event() };
  runtime.onConnect.fire(port);
  return { runtime, alarms, offscreen, storage, webNavigation, port, ctx: state.ctx! };
}
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

test('manual and lifecycle lock publish synchronously after clearing vault/source, before draft cleanup', async () => {
  const { ctx, port, runtime } = await setup();
  ctx.setHandle({ name: 'vault.kdbx' } as FileSystemFileHandle);
  ctx.setCurrentSource({ kind: 'local', handleId: 'db' });
  state.clearDrafts.mockImplementation(() => {
    expect(ctx.getHandle()).toBeNull(); expect(ctx.getCurrentSource()).toBeNull();
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'snapshot', snapshot: expect.objectContaining({ locked: true, dirty: false, generation: 2 }) });
    return new Promise(() => {});
  });
  ctx.doLock();
  expect(state.clearDrafts).toHaveBeenCalledOnce();
  state.clearDrafts.mockReset();
  runtime.onStartup.fire();
  expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'snapshot', snapshot: expect.objectContaining({ locked: true, generation: 3 }) });
});

test('automatic retry completion publishes changed dirty state and unchanged retries stay quiet', async () => {
  const { ctx, port, alarms } = await setup();
  ctx.setCurrentSource({ kind: 'cloud', provider: 'dropbox', fileId: 'file', basedOnRev: 'rev' });
  state.retry.mockImplementation(async () => { ctx.vault.dirty = false; });
  alarms.onAlarm.fire({ name: 'keepalive' });
  await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledTimes(2));
  expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'snapshot', snapshot: expect.objectContaining({ locked: false, dirty: false }) });
  alarms.onAlarm.fire({ name: 'keepalive' });
  await vi.waitFor(() => expect(state.retry).toHaveBeenCalledTimes(2));
  expect(port.postMessage).toHaveBeenCalledTimes(2);
});

test.each(['lock', 'source change'] as const)('a held automatic retry does not republish after %s', async action => {
  const { ctx, alarms, port } = await setup();
  ctx.setCurrentSource({ kind: 'cloud', provider: 'dropbox', fileId: 'A', basedOnRev: 'rA' });
  const gate = Promise.withResolvers<void>(); const started = Promise.withResolvers<void>();
  state.retry.mockImplementationOnce(async () => { started.resolve(); await gate.promise; });
  alarms.onAlarm.fire({ name: 'keepalive' });
  try {
    await started.promise;
    if (action === 'lock') {
      ctx.doLock();
      expect(ctx.vault.isOpen()).toBe(false);
      expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'snapshot', snapshot: expect.objectContaining({ locked: true }) });
    } else {
      ctx.setCurrentSource({ kind: 'cloud', provider: 'gdrive', fileId: 'B', basedOnRev: 'rB' });
      ctx.vault.dirty = false;
    }
    const published = port.postMessage.mock.calls.length;
    gate.resolve(); await gate.promise;
    // Retry resumes, then tryRetry's finally runs; both are promise continuations.
    await Promise.resolve(); await Promise.resolve();
    expect(port.postMessage).toHaveBeenCalledTimes(published);
  } finally { gate.resolve(); }
});

test('worker startup clears a leftover keepalive alarm and does not create one', async () => {
  const { alarms } = await setup();
  expect(alarms.clear).toHaveBeenCalledWith('keepalive');
  expect(alarms.create).not.toHaveBeenCalledWith('keepalive', expect.anything());
});

test('publishing an open vault arms the keepalive alarm once', async () => {
  const { ctx, alarms } = await setup();
  ctx.publishStatus!();
  expect(alarms.create).toHaveBeenCalledOnce();
  expect(alarms.create).toHaveBeenCalledWith('keepalive', { periodInMinutes: 0.5 });
  ctx.publishStatus!();
  expect(alarms.create).toHaveBeenCalledOnce();
});

test('locking clears the keepalive alarm', async () => {
  const { ctx, alarms } = await setup();
  ctx.publishStatus!();
  alarms.clear.mockClear();
  ctx.doLock();
  expect(alarms.clear).toHaveBeenCalledWith('keepalive');
});

test('frame navigations do not wake the worker until a tab carries a certificate warning', async () => {
  const { webNavigation } = await setup();
  expect(webNavigation.onBeforeNavigate.size).toBe(0);
  expect(webNavigation.onErrorOccurred.filters).toEqual([{ url: [{ schemes: ['https'] }] }]);
});

test('a certificate warning listens for the next top-frame navigation of its tab only', async () => {
  const { webNavigation } = await setup();
  webNavigation.onErrorOccurred.fire({ tabId: 4, frameId: 0, error: 'net::ERR_CERT_AUTHORITY_INVALID' });
  expect(chrome.action.setBadgeText).toHaveBeenCalledWith({ tabId: 4, text: '!' });
  expect(webNavigation.onBeforeNavigate.size).toBe(1);
  webNavigation.onBeforeNavigate.fire({ tabId: 4, frameId: 1 });
  expect(webNavigation.onBeforeNavigate.size).toBe(1);
  webNavigation.onBeforeNavigate.fire({ tabId: 4, frameId: 0 });
  expect(webNavigation.onBeforeNavigate.size).toBe(0);
});

test('closing a warned tab clears the warning and drops the navigation listener', async () => {
  const { webNavigation } = await setup();
  webNavigation.onErrorOccurred.fire({ tabId: 4, frameId: 0, error: 'net::ERR_CERT_AUTHORITY_INVALID' });
  expect(webNavigation.onBeforeNavigate.size).toBe(1);
  (chrome.tabs.onRemoved as unknown as ReturnType<typeof event>).fire(4);
  expect(webNavigation.onBeforeNavigate.size).toBe(0);
});

describe('background retry and cloud reconnect', () => {
  const pending = { basedOnRev: 'rev', merged: false, pendingUpload: true };

  async function openCloudSource() {
    const worker = await setup();
    const { depsFor } = await import('./router');
    const source = { kind: 'cloud' as const, provider: 'dropbox' as const, fileId: 'file', basedOnRev: 'rev' };
    worker.ctx.setCurrentSource(source);
    const tick = () => worker.alarms.onAlarm.fire({ name: 'keepalive' });
    const settle = () => new Promise(resolve => setTimeout(resolve));
    return { ...worker, depsFor: vi.mocked(depsFor), source, tick, settle };
  }
  async function flagged() {
    const worker = await openCloudSource();
    state.retry.mockResolvedValue({ ...pending, authRequired: true });
    worker.tick(); await worker.settle();
    expect(state.retry).toHaveBeenCalledTimes(1);
    expect(worker.ctx.needsReconnect!()).toBe(true);
    return worker;
  }

  test('the retry always asks for background deps', async () => {
    const { ctx, source, depsFor, tick, settle } = await openCloudSource();
    state.retry.mockResolvedValue(null);
    tick(); await settle();
    expect(depsFor.mock.calls).toEqual([[ctx, source, 'background']]);
  });

  test('stops retrying once sign-in is needed, until the flag is cleared', async () => {
    const { ctx, tick, settle } = await flagged();
    tick(); await settle();
    expect(state.retry).toHaveBeenCalledTimes(1);
    ctx.clearReconnectNeeded!();
    expect(ctx.needsReconnect!()).toBe(false);
    tick(); await settle();
    expect(state.retry).toHaveBeenCalledTimes(2);
  });

  test('locking resets the flag', async () => {
    const { ctx, source, tick, settle } = await flagged();
    ctx.doLock();
    expect(ctx.needsReconnect!()).toBe(false);
    ctx.setCurrentSource(source);
    tick(); await settle();
    expect(state.retry).toHaveBeenCalledTimes(2);
  });

  test('a newly opened source object is retried', async () => {
    const { ctx, source, tick, settle } = await flagged();
    ctx.setCurrentSource({ ...source });
    expect(ctx.needsReconnect!()).toBe(false);
    tick(); await settle();
    expect(state.retry).toHaveBeenCalledTimes(2);
  });

  test('a flag raised by a user save suppresses retries', async () => {
    const { ctx, source, tick, settle } = await openCloudSource();
    ctx.markReconnectNeeded!(source);
    tick(); await settle();
    expect(state.retry).not.toHaveBeenCalled();
    expect(ctx.needsReconnect!()).toBe(true);
  });

  test('a plain pending outcome does not set the flag', async () => {
    const { ctx, tick, settle } = await openCloudSource();
    state.retry.mockResolvedValue(pending);
    tick(); await settle();
    tick(); await settle();
    expect(state.retry).toHaveBeenCalledTimes(2);
    expect(ctx.needsReconnect!()).toBe(false);
  });
});

describe('credential prompt push on page load', () => {
  async function loadPage(has: boolean, open = true) {
    const { ctx } = await setup();
    (ctx.vault as unknown as { open: boolean }).open = open;
    const hasPending = vi.mocked(ctx.credentialCaptures.hasPendingForTab).mockResolvedValue(has);
    (chrome.tabs.onUpdated as unknown as ReturnType<typeof event>).fire(7, { status: 'complete' }, { url: 'https://a.test/' });
    await Promise.resolve(); await Promise.resolve();
    return hasPending;
  }

  test('tells the top frame when the tab has a staged capture', async () => {
    const hasPending = await loadPage(true);
    expect(hasPending).toHaveBeenCalledWith(7);
    expect(chrome.tabs.sendMessage).toHaveBeenCalledExactlyOnceWith(7, { type: 'credentialPromptReady' }, { frameId: 0 });
  });

  test('stays quiet without a staged capture', async () => {
    await loadPage(false);
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
  });

  test('retries twice when the page has no receiver yet, then gives up', async () => {
    vi.useFakeTimers();
    try {
      const { ctx } = await setup();
      vi.mocked(chrome.tabs.sendMessage).mockRejectedValue(new Error('Receiving end does not exist.'));
      ctx.notifyCredentialPrompt!(7);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(3);
    } finally { vi.useRealTimers(); }
  });

  test('does no capture work while locked', async () => {
    const hasPending = await loadPage(true, false);
    expect(hasPending).not.toHaveBeenCalled();
    expect(chrome.tabs.sendMessage).not.toHaveBeenCalled();
  });
});

describe('lock-time icon refresh', () => {
  test('locking an open vault refreshes tab icons', async () => {
    const { ctx } = await setup();
    ctx.doLock();
    expect(chrome.tabs.query).toHaveBeenCalledOnce();
  });

  test('an idle worker suspending with no vault open skips the refresh but still clears drafts', async () => {
    const { ctx, runtime } = await setup();
    (ctx.vault as unknown as { open: boolean }).open = false;
    runtime.onSuspend.fire();
    expect(chrome.tabs.query).not.toHaveBeenCalled();
    expect(state.clearDrafts).toHaveBeenCalledOnce();
    expect(ctx.credentialCaptures.clearAll).toHaveBeenCalledOnce();
  });

  test('browser startup refreshes icons even while locked', async () => {
    const { ctx, runtime } = await setup();
    (ctx.vault as unknown as { open: boolean }).open = false;
    runtime.onStartup.fire();
    expect(chrome.tabs.query).toHaveBeenCalledOnce();
  });
});

describe('scheduled clipboard clear', () => {
  const clearRequest = (textHash: string) => ({ __qkOffscreen: true, cmd: 'clearIfMatch', textHash });

  /** Schedule 'hash-1', fire its alarm and hold the run inside the offscreen request. */
  async function startHeldClear() {
    const stubs = await setup();
    const gate = Promise.withResolvers<void>();
    stubs.runtime.sendMessage.mockImplementationOnce(async () => { await gate.promise; return { done: true }; });
    await stubs.ctx.persistPendingClipboardHash('hash-1');
    stubs.alarms.onAlarm.fire({ name: 'clipboard-clear' });
    await vi.waitFor(() => expect(stubs.runtime.sendMessage).toHaveBeenCalledWith(clearRequest('hash-1')));
    const finish = async () => {
      gate.resolve();
      await vi.waitFor(() => expect(stubs.offscreen.closeDocument).toHaveBeenCalled());
    };
    return { ...stubs, finish };
  }

  /** An alarm with nothing pending reads storage.session and sends nothing. */
  async function expectNothingPending({ alarms, runtime, storage }: Awaited<ReturnType<typeof setup>>) {
    const sent = runtime.sendMessage.mock.calls.length;
    alarms.onAlarm.fire({ name: 'clipboard-clear' });
    await vi.waitFor(() => expect(storage.session.get).toHaveBeenCalledWith('qkClipHash'));
    expect(runtime.sendMessage).toHaveBeenCalledTimes(sent);
  }

  test('a hash scheduled while a clear is running survives it', async () => {
    const { ctx, alarms, runtime, finish } = await startHeldClear();
    await ctx.persistPendingClipboardHash('hash-2');
    await finish();
    alarms.onAlarm.fire({ name: 'clipboard-clear' });
    await vi.waitFor(() => expect(runtime.sendMessage).toHaveBeenCalledWith(clearRequest('hash-2')));
  });

  test('a completed clear drops its pending hash', async () => {
    const stubs = await setup();
    await stubs.ctx.persistPendingClipboardHash('hash-1');
    stubs.alarms.onAlarm.fire({ name: 'clipboard-clear' });
    await vi.waitFor(() => expect(stubs.storage.session.remove).toHaveBeenCalledWith('qkClipHash'));
    expect(stubs.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith(clearRequest('hash-1'));
    await expectNothingPending(stubs);
  });

  test('cancelling during a clear leaves no pending hash behind', async () => {
    const stubs = await startHeldClear();
    await stubs.ctx.persistPendingClipboardHash(null);
    await stubs.finish();
    await expectNothingPending(stubs);
  });
});
