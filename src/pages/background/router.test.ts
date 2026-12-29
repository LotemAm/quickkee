// @vitest-environment node
//
// Characterization tests for makeRouter()/handle_: these pin the CURRENT observable
// behavior of the message router (error strings, response shapes, dirty-flag semantics)
// as extracted verbatim from src/pages/background/index.ts (plan 009). They assert what
// the router DOES, not what it should do — any surprise here is a report item, not
// something to "fix" in this file.
import 'fake-indexeddb/auto';
import * as kdbxweb from 'kdbxweb';
import { FakeCloudProvider } from '../../background/sources/fakeCloudProvider';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { vi, beforeEach, describe } from 'vitest';
import { Vault } from '../../background/vault';
import * as totp from '../../background/totp';
import { AutoLock } from '../../background/autolock';
import { makeRouter, depsFor, type SwContext } from './router';
import { __makeFake, __setProviderOverride } from './cloudRouting';
import type { DbSource } from '../../shared/dbSource';
import { CARD_FLAG_KEY, CARDHOLDER_NAME_KEY } from '../../shared/entry';
import { CredentialCaptureStore } from '../../background/credentialCaptureStore';
import { createVaultStatusPublisher } from '../../background/vaultStatus';

// Keep mock factories free of outer-scope references — vi.mock is hoisted above imports
// and above local `const`/`let` declarations, so factories may only build fresh vi.fn()s.
vi.mock('../../background/fileHandle', () => ({
  loadHandle: vi.fn(),
  ensurePermission: vi.fn(),
  hasPermission: vi.fn(),
  readBytes: vi.fn(),
  writeBytes: vi.fn(),
  loadKeyHandle: vi.fn(),
  loadStagedHandle: vi.fn(),
  saveHandle: vi.fn(),
  saveKeyHandle: vi.fn(),
  clearKeyHandle: vi.fn(),
  clearStagedHandles: vi.fn(),
  saveLastCloud: vi.fn(),
  clearLastCloud: vi.fn(),
}));
vi.mock('../../shared/settings', () => ({
  loadSettings: vi.fn(),
}));
vi.mock('../../background/cache', () => ({
  getCache: vi.fn(),
  getCacheMeta: vi.fn(),
  putCache: vi.fn(),
  cacheKey: (provider: string, fileId: string) => `${provider}:${fileId}`,
}));
vi.mock('../../background/sync', () => ({
  openCloud: vi.fn(),
  saveCloud: vi.fn(),
  getSyncProblem: vi.fn(),
}));
vi.mock('../../background/quickUnlockStore', () => ({
  loadQuickUnlockEnrollment: vi.fn(),
  saveQuickUnlockEnrollment: vi.fn(),
  clearQuickUnlockEnrollment: vi.fn(),
}));
vi.mock('../../background/quickUnlockCrypto', () => ({
  wrapQuickUnlockMaterial: vi.fn(),
  unwrapQuickUnlockMaterial: vi.fn(),
  QuickUnlockCryptoError: class QuickUnlockCryptoError extends Error {},
}));

import {
  loadHandle, ensurePermission, hasPermission, readBytes, writeBytes,
  loadStagedHandle, saveHandle, saveKeyHandle, clearKeyHandle, clearStagedHandles, saveLastCloud, clearLastCloud,
} from '../../background/fileHandle';
import { loadSettings } from '../../shared/settings';
import { getCache, getCacheMeta, putCache, cacheKey, type SyncMeta } from '../../background/cache';
import { tx } from '../../background/idb';
import { openCloud, saveCloud, getSyncProblem, type SyncDeps } from '../../background/sync';
import type { CloudFileSource } from '../../shared/dbSource';
import {
  clearQuickUnlockEnrollment,
  loadQuickUnlockEnrollment,
  saveQuickUnlockEnrollment,
} from '../../background/quickUnlockStore';
import { unwrapQuickUnlockMaterial, wrapQuickUnlockMaterial } from '../../background/quickUnlockCrypto';
import type { QuickUnlockRecord } from '../../shared/quickUnlock';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = resolve(__dirname, '../../test/fixtures/test.kdbx');
const PW = 'correct horse';
const quickRecord: QuickUnlockRecord = {
  version: 1,
  credentialId: 'AQIDBA',
  prfInput: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  salt: 'SALT_MARKER',
  iv: 'AAAAAAAAAAAAAAAA',
  ciphertext: 'CIPHERTEXT_MARKER',
  source: { kind: 'local', label: 'vault.kdbx' },
  createdAt: 1,
  updatedAt: 1,
};

function fixture(): ArrayBuffer {
  const buf = readFileSync(FIXTURE_PATH);
  const ab = new ArrayBuffer(buf.byteLength);
  new Uint8Array(ab).set(buf);
  return ab;
}

function fakeHandle(name = 'vault.kdbx'): FileSystemFileHandle {
  return { name } as unknown as FileSystemFileHandle;
}

const DEFAULT_SETTINGS_STUB = { autoCloseHours: 8, clipboardClearSeconds: 30, pwgen: { length: 20, lower: true, upper: true, digits: true, symbols: true }, theme: 'system' as const, offerToSaveCredentials: true };

/** Fresh router + context for each test, mirroring index.ts's module-level wiring. */
function makeCtx() {
  let handle: FileSystemFileHandle | null = null;
  let currentSource: DbSource | null = null;
  const vault = new Vault();
  let captureNumber = 0;
  const credentialCaptures = new CredentialCaptureStore({ storage: null, randomId: () => `capture-${++captureNumber}` });
  const doLock = vi.fn(() => { vault.lock(); handle = null; currentSource = null; autolock.disarm(); void credentialCaptures.clearAll(); });
  const autolock = new AutoLock(() => doLock());
  const refreshAllIcons = vi.fn();
  const persistPendingClipboardHash = vi.fn(async () => {});
  const online = vi.fn(() => true);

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
    online,
    cloudConnected: vi.fn(async () => true),
    persistPendingClipboardHash,
  };
  return { ctx, handle_: makeRouter(ctx), doLock, refreshAllIcons };
}

async function unlockHappyPath(handle_: ReturnType<typeof makeRouter>) {
  vi.mocked(loadHandle).mockResolvedValue(fakeHandle());
  vi.mocked(ensurePermission).mockResolvedValue(true);
  vi.mocked(readBytes).mockResolvedValue(fixture());
  vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS_STUB);
  return handle_({ type: 'unlock', password: PW, keyFile: null });
}

async function mockCloudCommit(source: CloudFileSource, deps: SyncDeps) {
  const prepared = await deps.vault.prepareOpen(fixture(), PW, null);
  try {
    const adopt = () => { const session = deps.vault.adoptPrepared(prepared); source.basedOnRev = 'rA'; return session; };
    const session = deps.commitOpen ? deps.commitOpen(adopt) : adopt();
    deps.onOpened?.(session);
    return { basedOnRev: 'rA', merged: false, offline: false };
  } finally { prepared.discard(); }
}

let chromeMock: {
  runtime: { id: string };
  tabs: { get: ReturnType<typeof vi.fn>; sendMessage: ReturnType<typeof vi.fn> };
  webNavigation: { getAllFrames: ReturnType<typeof vi.fn>; getFrame: ReturnType<typeof vi.fn> };
  alarms: { create: ReturnType<typeof vi.fn>; clear: ReturnType<typeof vi.fn> };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(openCloud).mockReset();
  vi.mocked(getCache).mockReset();
  vi.mocked(getCacheMeta).mockReset();
  vi.mocked(putCache).mockReset();
  vi.mocked(loadSettings).mockReset().mockResolvedValue(DEFAULT_SETTINGS_STUB);
  chromeMock = {
    runtime: { id: 'quickkee' },
    tabs: { get: vi.fn(), sendMessage: vi.fn() },
    webNavigation: {
      getAllFrames: vi.fn().mockResolvedValue([browserFrame(0)]),
      getFrame: vi.fn().mockImplementation(async ({ frameId }) => browserFrame(frameId)),
    },
    alarms: { create: vi.fn(), clear: vi.fn() },
  };
  vi.stubGlobal('chrome', chromeMock);
  vi.mocked(loadQuickUnlockEnrollment).mockResolvedValue(null);
  vi.mocked(saveQuickUnlockEnrollment).mockResolvedValue(undefined);
  vi.mocked(clearQuickUnlockEnrollment).mockResolvedValue(undefined);
  vi.mocked(wrapQuickUnlockMaterial).mockResolvedValue(quickRecord);
  vi.mocked(unwrapQuickUnlockMaterial).mockResolvedValue({ password: PW, keyFile: null });
  vi.mocked(hasPermission).mockResolvedValue(true);
});

function contentSender(url = 'https://github.com/login', tabId = 7, frameId = 0): chrome.runtime.MessageSender {
  return { url, frameId, tab: { id: tabId, url } } as chrome.runtime.MessageSender;
}

async function stageAndGetPrompt(
  handle_: ReturnType<typeof makeRouter>,
  candidate: { username: string; password: string; kind?: 'login' | 'password-change' },
) {
  const sender = contentSender();
  const staged = await handle_({ type: 'stageCredentialCapture', kind: candidate.kind ?? 'login', username: candidate.username, password: candidate.password }, sender);
  const prompt = await handle_({ type: 'getPendingCredentialPrompt' }, contentSender('https://github.com/account'));
  return { staged, prompt };
}

describe('getStatus', () => {
  test('while locked reports locked:true, dirty:false', async () => {
    const { handle_ } = makeCtx();
    expect(await handle_({ type: 'getStatus' })).toMatchObject({ ok: true, locked: true, dirty: false });
  });
});

describe('unlock', () => {
  test('no stored handle -> noFile', async () => {
    const { handle_ } = makeCtx();
    vi.mocked(loadHandle).mockResolvedValue(null);
    expect(await handle_({ type: 'unlock', password: PW, keyFile: null })).toEqual({ ok: false, error: 'noFile' });
  });

  test('wrong password -> badCredentials', async () => {
    const { handle_ } = makeCtx();
    vi.mocked(loadHandle).mockResolvedValue(fakeHandle());
    vi.mocked(ensurePermission).mockResolvedValue(true);
    vi.mocked(readBytes).mockResolvedValue(fixture());
    expect(await handle_({ type: 'unlock', password: 'wrong', keyFile: null })).toEqual({ ok: false, error: 'badCredentials' });
  });

  test('happy path unlocks and reports unlocked status', async () => {
    const { handle_ } = makeCtx();
    expect(await unlockHappyPath(handle_)).toEqual({ ok: true });
    expect(await handle_({ type: 'getStatus' })).toMatchObject({ ok: true, locked: false, dbName: 'vault.kdbx' });
  });
});

describe('createDatabase', () => {
  const NEW_PW = 'new vault password';

  beforeEach(() => {
    vi.mocked(loadStagedHandle).mockReset().mockResolvedValue(null);
    vi.mocked(writeBytes).mockReset().mockResolvedValue(undefined);
    vi.mocked(readBytes).mockReset();
    vi.mocked(ensurePermission).mockReset().mockResolvedValue(true);
    for (const fn of [saveHandle, saveKeyHandle, clearKeyHandle, clearStagedHandles, saveLastCloud, clearLastCloud]) {
      vi.mocked(fn).mockReset().mockResolvedValue(undefined as never);
    }
  });

  /** Stage the given handles and make writes to `db` readable back by the open step. */
  function stage(db: FileSystemFileHandle | null, key: FileSystemFileHandle | null = null) {
    const writes: FileSystemFileHandle[] = [];
    let saved: ArrayBuffer | null = null;
    vi.mocked(loadStagedHandle).mockImplementation(async kind => kind === 'db' ? db : key);
    vi.mocked(writeBytes).mockImplementation(async (h, bytes) => {
      writes.push(h);
      if (h === db) saved = bytes.slice(0);
    });
    vi.mocked(readBytes).mockImplementation(async () => saved!);
    return { writes, saved: () => saved };
  }

  test('creates, persists, and opens a new local database', async () => {
    const { ctx, handle_ } = makeCtx();
    const handle = fakeHandle('new.kdbx');
    const staged = stage(handle);

    expect(await handle_({ type: 'createDatabase', destination: { kind: 'local' }, password: NEW_PW }))
      .toEqual({ ok: true });
    expect(staged.saved()).not.toBeNull();
    expect(ctx.vault.isOpen()).toBe(true);
    expect(ctx.getHandle()).toBe(handle);
    expect(ctx.getCurrentSource()).toEqual({ kind: 'local', handleId: 'db' });
    expect(ctx.vault.getTree().entries).toEqual([]);
    expect(saveHandle).toHaveBeenCalledWith(handle);
    expect(clearLastCloud).toHaveBeenCalled();
    expect(clearKeyHandle).toHaveBeenCalled();
    expect(saveKeyHandle).not.toHaveBeenCalled();
    expect(clearStagedHandles).toHaveBeenCalled();
    ctx.autolock.disarm();
  }, 30_000);

  test('writes only to the staged handle and never reads the live selection', async () => {
    const { ctx, handle_ } = makeCtx();
    const staged = fakeHandle('new.kdbx');
    vi.mocked(loadHandle).mockResolvedValue(fakeHandle('existing.kdbx'));
    const { writes } = stage(staged);

    expect(await handle_({ type: 'createDatabase', destination: { kind: 'local' }, password: NEW_PW }))
      .toEqual({ ok: true });
    expect(writes).toEqual([staged]);
    expect(vi.mocked(writeBytes).mock.calls[0][0]).toBe(staged);
    expect(loadHandle).not.toHaveBeenCalled();
    ctx.autolock.disarm();
  }, 30_000);

  test('missing staged database location writes nothing', async () => {
    const { ctx, handle_ } = makeCtx();
    stage(null);

    expect(await handle_({ type: 'createDatabase', destination: { kind: 'local' }, password: NEW_PW }))
      .toEqual({ ok: false, error: 'databaseLocationRequired' });
    expect(writeBytes).not.toHaveBeenCalled();
    expect(saveHandle).not.toHaveBeenCalled();
    expect(ctx.vault.isOpen()).toBe(false);
    ctx.autolock.disarm();
  }, 30_000);

  test('writes the key file before the database and promotes both', async () => {
    const { ctx, handle_ } = makeCtx();
    const db = fakeHandle('new.kdbx');
    const key = fakeHandle('new.key');
    const { writes } = stage(db, key);

    expect(await handle_({ type: 'createDatabase', destination: { kind: 'local' }, keyDestination: { kind: 'local' }, password: NEW_PW }))
      .toEqual({ ok: true });
    expect(writes).toEqual([key, db]);
    expect(saveHandle).toHaveBeenCalledWith(db);
    expect(saveKeyHandle).toHaveBeenCalledWith(key);
    expect(clearKeyHandle).not.toHaveBeenCalled();
    expect(clearStagedHandles).toHaveBeenCalled();
    expect(ctx.vault.isOpen()).toBe(true);
    ctx.autolock.disarm();
  }, 30_000);

  test('missing staged key-file location writes nothing', async () => {
    const { ctx, handle_ } = makeCtx();
    stage(fakeHandle('new.kdbx'), null);

    expect(await handle_({ type: 'createDatabase', destination: { kind: 'local' }, keyDestination: { kind: 'local' }, password: NEW_PW }))
      .toEqual({ ok: false, error: 'keyFileLocationRequired' });
    expect(writeBytes).not.toHaveBeenCalled();
    expect(saveHandle).not.toHaveBeenCalled();
    ctx.autolock.disarm();
  }, 30_000);

  test('a failed key-file write leaves the database unwritten', async () => {
    const { ctx, handle_ } = makeCtx();
    const db = fakeHandle('new.kdbx');
    const key = fakeHandle('new.key');
    const { writes } = stage(db, key);
    vi.mocked(writeBytes).mockImplementation(async h => {
      writes.push(h);
      if (h === key) throw new Error('disk full');
    });

    const result = await handle_({ type: 'createDatabase', destination: { kind: 'local' }, keyDestination: { kind: 'local' }, password: NEW_PW });
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toMatch(/^createFailed/);
    expect(writes).toEqual([key]);
    expect(saveHandle).not.toHaveBeenCalled();
    expect(saveKeyHandle).not.toHaveBeenCalled();
    expect(ctx.vault.isOpen()).toBe(false);
    ctx.autolock.disarm();
  }, 30_000);

  test('an open failure after both writes reports createdButOpenFailed and promotes nothing', async () => {
    const { ctx, handle_ } = makeCtx();
    const db = fakeHandle('new.kdbx');
    const key = fakeHandle('new.key');
    const { writes } = stage(db, key);
    vi.mocked(readBytes).mockRejectedValue(new Error('read failed'));

    expect(await handle_({ type: 'createDatabase', destination: { kind: 'local' }, keyDestination: { kind: 'local' }, password: NEW_PW }))
      .toEqual({ ok: false, error: 'createdButOpenFailed' });
    expect(writes).toEqual([key, db]);
    expect(saveHandle).not.toHaveBeenCalled();
    expect(saveKeyHandle).not.toHaveBeenCalled();
    expect(clearKeyHandle).not.toHaveBeenCalled();
    expect(ctx.vault.isOpen()).toBe(false);
    ctx.autolock.disarm();
  }, 30_000);

  test('a failed promotion does not fail an open database', async () => {
    const { ctx, handle_ } = makeCtx();
    stage(fakeHandle('new.kdbx'));
    vi.mocked(saveHandle).mockRejectedValue(new Error('idb unavailable'));

    expect(await handle_({ type: 'createDatabase', destination: { kind: 'local' }, password: NEW_PW }))
      .toEqual({ ok: true });
    expect(ctx.vault.isOpen()).toBe(true);
    ctx.autolock.disarm();
  }, 30_000);

  test('rejects creation while another database is open', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    expect(await handle_({ type: 'createDatabase', destination: { kind: 'local' }, password: NEW_PW }))
      .toEqual({ ok: false, error: 'databaseAlreadyOpen' });
    ctx.autolock.disarm();
  });
});

describe('open and save cancellation', () => {
  test.each(['handle', 'permission', 'read'] as const)('unlock captures validity before the %s await', async phase => {
    const { ctx, handle_ } = makeCtx();
    vi.mocked(loadHandle).mockResolvedValue(fakeHandle());
    vi.mocked(ensurePermission).mockResolvedValue(true);
    vi.mocked(readBytes).mockResolvedValue(fixture());
    const gate = Promise.withResolvers<void>(); const started = Promise.withResolvers<void>();
    if (phase === 'handle') vi.mocked(loadHandle).mockImplementationOnce(async () => {
      started.resolve(); await gate.promise; return fakeHandle();
    });
    else if (phase === 'permission') vi.mocked(ensurePermission).mockImplementationOnce(async () => {
      started.resolve(); await gate.promise; return true;
    });
    else vi.mocked(readBytes).mockImplementationOnce(async () => {
      started.resolve(); await gate.promise; return fixture();
    });
    const opening = handle_({ type: 'unlock', password: PW, keyFile: null });
    try {
      await started.promise;
      ctx.doLock(); await ctx.vault.open(fixture(), PW, null);
      const replacement: CloudFileSource = { kind: 'cloud', provider: 'gdrive', fileId: 'B', basedOnRev: 'revB' };
      ctx.setCurrentSource(replacement);
      const id = ctx.vault.entriesForUrl('https://github.com')[0].id;
      ctx.vault.updateEntry(id, { UserName: 'B' });
      gate.resolve();
      expect(await opening).toEqual({ ok: false, error: 'unlockFailed: staleSession' });
      expect(ctx.getCurrentSource()).toBe(replacement); expect(ctx.getHandle()).toBeNull();
      expect(ctx.vault.getEntry(id)?.username).toBe('B'); expect(ctx.vault.dirty).toBe(true);
    } finally { gate.resolve(); await Promise.allSettled([opening]); }
  });

  test('cloud commit callback cannot adopt after a newer session has replaced it', async () => {
    const { ctx, handle_ } = makeCtx();
    const gate = Promise.withResolvers<void>(); const started = Promise.withResolvers<void>();
    vi.mocked(openCloud).mockImplementationOnce(async (_source, deps) => {
      started.resolve(); await gate.promise;
      return mockCloudCommit(_source, deps);
    });
    const opening = handle_({ type: 'openRemote', provider: 'dropbox', fileId: 'A', fileName: 'A.kdbx', password: PW, keyFile: null });
    try {
      await started.promise;
      ctx.doLock(); await ctx.vault.open(fixture(), PW, null);
      const source: CloudFileSource = { kind: 'cloud', provider: 'gdrive', fileId: 'B', basedOnRev: 'rB' };
      ctx.setCurrentSource(source);
      gate.resolve();
      expect(await opening).toEqual({ ok: false, error: 'openFailed: staleSession' });
      expect(ctx.getCurrentSource()).toBe(source);
    } finally { gate.resolve(); await Promise.allSettled([opening]); }
  });

  test.each(['unlock', 'openRemote'] as const)('%s cannot open or arm autolock after lock while loading settings', async route => {
    const { ctx, handle_ } = makeCtx();
    vi.mocked(loadHandle).mockResolvedValue(fakeHandle());
    vi.mocked(ensurePermission).mockResolvedValue(true);
    vi.mocked(readBytes).mockResolvedValue(fixture());
    if (route === 'openRemote') vi.mocked(openCloud).mockImplementationOnce(mockCloudCommit);
    const gate = Promise.withResolvers<void>(); const started = Promise.withResolvers<void>();
    vi.mocked(loadSettings).mockImplementationOnce(async () => {
      started.resolve(); await gate.promise; return DEFAULT_SETTINGS_STUB;
    });
    const arm = vi.spyOn(ctx.autolock, 'arm');
    const opening = route === 'unlock' ? handle_({ type: 'unlock', password: PW, keyFile: null })
      : handle_({ type: 'openRemote', provider: 'dropbox', fileId: 'A', fileName: 'A.kdbx', password: PW, keyFile: null });
    try {
      await started.promise;
      expect(ctx.vault.isOpen()).toBe(false);
      expect(await handle_({ type: 'lock' })).toEqual({ ok: true });
      gate.resolve(); expect((await opening).ok).toBe(false);
      expect(arm).not.toHaveBeenCalled(); expect(ctx.getCurrentSource()).toBeNull();
      expect(ctx.vault.isOpen()).toBe(false);
    } finally { gate.resolve(); await Promise.allSettled([opening]); arm.mockRestore(); }
  });

  test('depsFor requires the captured active source rather than any cloud source', () => {
    const { ctx } = makeCtx();
    const source: CloudFileSource = { kind: 'cloud', provider: 'dropbox', fileId: 'A', basedOnRev: 'rA' };
    ctx.setCurrentSource(source); const deps = depsFor(ctx, source);
    expect(deps.isCurrent?.()).toBe(true);
    ctx.setCurrentSource({ ...source }); expect(deps.isCurrent?.()).toBe(false);
    ctx.doLock(); expect(deps.isCurrent?.()).toBe(false);
  });

  test.each(['dropbox', 'gdrive'] as const)('depsFor gives background %s callers their own provider', provider => {
    const { ctx } = makeCtx();
    const source: CloudFileSource = { kind: 'cloud', provider, fileId: 'A', basedOnRev: 'rA' };
    ctx.setCurrentSource(source);
    expect(depsFor(ctx, source, 'background').provider).not.toBe(depsFor(ctx, source).provider);
  });

  test.each(['serialize', 'write'] as const)('a stale local save at %s cannot acknowledge the replacement cloud vault', async phase => {
    const { ctx, handle_ } = makeCtx(); await unlockHappyPath(handle_);
    const id = ctx.vault.entriesForUrl('https://github.com')[0].id;
    ctx.vault.updateEntry(id, { UserName: 'local' });
    const gate = Promise.withResolvers<void>(); const started = Promise.withResolvers<void>();
    const serialize = ctx.vault.serialize.bind(ctx.vault);
    const hold = phase === 'serialize' ? vi.spyOn(ctx.vault, 'serialize').mockImplementationOnce(async () => {
      const bytes = await serialize(); started.resolve(); await gate.promise; return bytes;
    }) : vi.mocked(writeBytes).mockImplementationOnce(async () => { started.resolve(); await gate.promise; });
    const work = handle_({ type: 'save' });
    try {
      await started.promise;
      ctx.doLock(); await ctx.vault.open(fixture(), PW, null);
      const source: CloudFileSource = { kind: 'cloud', provider: 'dropbox', fileId: 'B', basedOnRev: 'rB' };
      ctx.setCurrentSource(source); ctx.vault.updateEntry(id, { UserName: 'cloud-B' });
      gate.resolve(); expect(await work).toEqual({ ok: false, error: 'saveFailed' });
      expect(ctx.vault.dirty).toBe(true); expect(ctx.getCurrentSource()).toBe(source);
      expect(ctx.vault.getEntry(id)?.username).toBe('cloud-B');
      expect(writeBytes).toHaveBeenCalledTimes(phase === 'write' ? 1 : 0);
    } finally {
      gate.resolve(); await Promise.allSettled([work]);
      if (phase === 'serialize') hold.mockRestore();
    }
  });

  test('a later local edit remains dirty after an earlier local write completes', async () => {
    const { ctx, handle_ } = makeCtx(); await unlockHappyPath(handle_);
    const id = ctx.vault.entriesForUrl('https://github.com')[0].id;
    ctx.vault.updateEntry(id, { UserName: 'snapshot' });
    const gate = Promise.withResolvers<void>(); const started = Promise.withResolvers<void>();
    vi.mocked(writeBytes).mockImplementationOnce(async (_handle, bytes) => {
      const check = new Vault(); await check.open(bytes, PW, null);
      expect(check.getEntry(id)?.username).toBe('snapshot');
      started.resolve(); await gate.promise;
    });
    const saving = handle_({ type: 'save' });
    try {
      await started.promise; ctx.vault.updateEntry(id, { UserName: 'live' });
      gate.resolve(); expect(await saving).toEqual({ ok: true });
      expect(ctx.vault.dirty).toBe(true);
    } finally { gate.resolve(); await Promise.allSettled([saving]); }
  });
});

describe('getEntriesForUrl', () => {
  test('locked -> { ok:false, error:"locked" }; unlocked -> matching entries', async () => {
    const { handle_ } = makeCtx();
    expect(await handle_({ type: 'getEntriesForUrl', url: 'https://github.com' })).toEqual({ ok: false, error: 'locked' });
    await unlockHappyPath(handle_);
    const res = await handle_({ type: 'getEntriesForUrl', url: 'https://github.com' });
    expect(res.ok).toBe(true);
    expect((res as { entries: unknown[] }).entries).toHaveLength(1);
  });
});

describe('save', () => {
  test('no handle and no cloud source -> noFile', async () => {
    const { handle_ } = makeCtx();
    expect(await handle_({ type: 'save' })).toEqual({ ok: false, error: 'noFile' });
  });

  test('local happy path writes bytes and clears dirty', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const id = ctx.vault.entriesForUrl('https://github.com')[0].id;
    ctx.vault.updateEntry(id, { UserName: 'changed' });
    expect(ctx.vault.dirty).toBe(true);
    vi.mocked(writeBytes).mockResolvedValue(undefined);
    expect(await handle_({ type: 'save' })).toEqual({ ok: true });
    expect(ctx.vault.dirty).toBe(false);
  });

  test('local save failure -> saveFailed and dirty stays true (plan 001 guarantee)', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const id = ctx.vault.entriesForUrl('https://github.com')[0].id;
    ctx.vault.updateEntry(id, { UserName: 'changed' });
    expect(ctx.vault.dirty).toBe(true);
    vi.mocked(writeBytes).mockRejectedValue(new Error('disk full'));
    expect(await handle_({ type: 'save' })).toEqual({ ok: false, error: 'saveFailed' });
    expect(ctx.vault.dirty).toBe(true);
  });
});

describe('mutations mark vault dirty', () => {
  test('createEntry / updateEntry / deleteEntry / deleteGroup', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);

    ctx.vault.dirty = false;
    const tree = ctx.vault.getTree();
    const createRes = await handle_({ type: 'createEntry', groupId: tree.groupId, fields: { Title: 'New', URL: 'https://example.com', UserName: 'u', Password: 'p' } });
    expect(createRes.ok).toBe(true);
    expect(ctx.vault.dirty).toBe(true);
    const newId = (createRes as { entryId: string }).entryId;

    ctx.vault.dirty = false;
    expect(await handle_({ type: 'updateEntry', entryId: newId, fields: { UserName: 'u2' } })).toEqual({ ok: true });
    expect(ctx.vault.dirty).toBe(true);

    ctx.vault.dirty = false;
    expect(await handle_({ type: 'deleteEntry', entryId: newId })).toEqual({ ok: true });
    expect(ctx.vault.dirty).toBe(true);

    ctx.vault.dirty = false;
    const groupRes = await handle_({ type: 'createGroup', parentId: tree.groupId, name: 'G' });
    const groupId = (groupRes as { groupId: string }).groupId;
    ctx.vault.dirty = false;
    expect(await handle_({ type: 'deleteGroup', groupId })).toEqual({ ok: true });
    expect(ctx.vault.dirty).toBe(true);
  });

  test('updateEntry moves an entry to the requested group', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const tree = ctx.vault.getTree();
    const sites = tree.children.find(group => group.name === 'Sites')!;
    const created = await handle_({
      type: 'createEntry', groupId: tree.groupId,
      fields: { Title: 'Movable', URL: 'https://move.example', UserName: 'u', Password: 'p' },
    });
    const entryId = (created as { entryId: string }).entryId;

    expect(await handle_({ type: 'updateEntry', entryId, fields: { UserName: 'moved' }, groupId: sites.groupId }))
      .toEqual({ ok: true });
    expect(ctx.vault.getTree().children.find(group => group.groupId === sites.groupId)?.entries)
      .toContainEqual(expect.objectContaining({ id: entryId, username: 'moved' }));
  });
});

describe('importTotp', () => {
  test('is side-panel-only and applies the validated assignment batch', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const entryId = ctx.vault.entriesForUrl('https://github.com')[0].id;
    const request = {
      type: 'importTotp' as const,
      assignments: [{
        keyId: 'google-key-1',
        config: { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1' as const, digits: 6, period: 30 },
        destination: { type: 'existing' as const, entryId },
      }],
    };

    expect(await handle_(request)).toEqual({ ok: false, error: 'forbidden' });
    expect(ctx.vault.getTotpConfig(entryId)).toBeNull();
    expect(await handle_(request, { url: 'chrome-extension://quickkee/src/pages/options/index.html' })).toEqual({ ok: false, error: 'forbidden' });
    expect(await handle_(request, { url: 'moz-extension://quickkee/src/pages/panel/index.html' })).toEqual({ ok: true });
    expect(ctx.vault.getTotpConfig(entryId)).toMatchObject({ secret: 'JBSWY3DPEHPK3PXP' });
  });
});

const popupFillSender = { id: 'quickkee', url: 'chrome-extension://quickkee/src/pages/popup/index.html' };

test('router publishes opens, dirty changes and error completion while unchanged reads stay quiet', async () => {
  const { ctx, handle_ } = makeCtx();
  const status = createVaultStatusPublisher(() => ({ generation: ctx.vault.lifecycleGeneration,
    locked: !ctx.vault.isOpen(), dirty: ctx.vault.dirty, dbName: ctx.getHandle()?.name }), 'worker');
  ctx.publishStatus = vi.fn(status.publish);
  const initial = status.publish();
  await unlockHappyPath(handle_);
  const opened = status.publish();
  expect(opened).toMatchObject({ locked: false, dirty: false, dbName: 'vault.kdbx' });
  expect(opened.sequence).toBeGreaterThan(initial.sequence);
  for (let i = 0; i < 3; i++) {
    await handle_({ type: 'getStatus' });
    await handle_({ type: 'getSyncStatus' });
  }
  expect(status.publish()).toBe(opened);
  await handle_({ type: 'createEntry', groupId: ctx.vault.getTree().groupId, fields: { Title: 'New' } });
  expect(status.publish()).toMatchObject({ dirty: true, generation: opened.generation, sequence: opened.sequence + 1 });
  const calls = vi.mocked(ctx.publishStatus).mock.calls.length;
  const failure = vi.spyOn(ctx.vault, 'getTree').mockImplementationOnce(() => { throw new Error('test failure'); });
  await expect(handle_({ type: 'getTree' })).rejects.toThrow('test failure');
  expect(ctx.publishStatus).toHaveBeenCalledTimes(calls + 1);
  failure.mockRestore();
  ctx.autolock.disarm();
});

function browserFrame(frameId: number, overrides = {}) {
  return { frameId, documentId: `document-${frameId}`, documentLifecycle: 'active', errorOccurred: false, url: 'https://github.com/login', ...overrides };
}

describe('explicit vault activity deadlines', () => {
  const panel = { ...popupFillSender, url: 'chrome-extension://quickkee/src/pages/panel/index.html' };
  const inline = { ...contentSender(), id: 'quickkee', documentId: 'document-0' };
  const config = { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1' as const, digits: 6, period: 30 };

  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  async function ready() {
    const setup = makeCtx();
    await unlockHappyPath(setup.handle_);
    const entry = setup.ctx.vault.entriesForUrl('https://github.com')[0];
    setup.ctx.vault.setTotpConfig(entry.id, config);
    setup.ctx.autolock.disarm();
    vi.useFakeTimers();
    setup.ctx.autolock.arm(10 / 3600);
    const touch = vi.spyOn(setup.ctx.autolock, 'touch');
    chromeMock.tabs.get.mockResolvedValue({ url: 'https://github.com/login' });
    chromeMock.tabs.sendMessage.mockResolvedValue(undefined);
    vi.mocked(writeBytes).mockResolvedValue(undefined);
    return { ...setup, entry, touch };
  }

  test('repeated status, sync, TOTP and summary reads lock at the original deadline', async () => {
    const { ctx, handle_, entry, touch, doLock } = await ready();
    for (let second = 1; second <= 12; second++) {
      await vi.advanceTimersByTimeAsync(1000);
      expect(await handle_({ type: 'getStatus' }, popupFillSender)).toMatchObject({ locked: second >= 10 });
      expect(await handle_({ type: 'getSyncStatus' }, popupFillSender)).toMatchObject({ ok: true });
      const code = await handle_({ type: 'getTotpCode', entryId: entry.id }, popupFillSender);
      expect(code.ok).toBe(second < 10);
      expect(await handle_({ type: 'previewTotp', config }, panel)).toMatchObject({ ok: second < 10 });
      expect(await handle_({ type: 'getEntryNotes', entryId: entry.id }, panel)).toEqual(second < 10
        ? { ok: true, notes: ctx.vault.getEntryNotes(entry.id) } : { ok: false, error: 'locked' });
      await handle_({ type: 'getEntrySummariesForUrl', url: inline.url! }, inline);
      await handle_({ type: 'getPendingCredentialPrompt' }, inline);
    }
    expect(ctx.vault.isOpen()).toBe(false);
    expect(doLock).toHaveBeenCalledOnce();
    expect(touch).not.toHaveBeenCalled();
  });

  test.each([popupFillSender, panel, inline, { ...inline, frameId: 3, documentId: 'document-3' }])(
    'valid popup, panel and frame activity extends the deadline: %j', async sender => {
      const { handle_, doLock, touch } = await ready();
      await vi.advanceTimersByTimeAsync(9000);
      expect(await handle_({ type: 'vaultActivity' }, sender)).toEqual({ ok: true });
      await vi.advanceTimersByTimeAsync(9999);
      expect(doLock).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(doLock).toHaveBeenCalledOnce();
      expect(touch).toHaveBeenCalledOnce();
    },
  );

  test.each([
    {}, { ...popupFillSender, id: undefined }, { ...popupFillSender, id: 'other' },
    { ...popupFillSender, url: 'chrome-extension://other/src/pages/popup/index.html' },
    { ...popupFillSender, url: 'chrome-extension://quickkee/src/pages/options/index.html' },
    { ...popupFillSender, url: 'chrome-extension://quickkee/nested/src/pages/popup/index.html' },
    { ...popupFillSender, url: 'moz-extension://other/src/pages/popup/index.html' },
    { ...inline, id: 'other' }, { ...inline, tab: undefined },
    { ...inline, tab: { id: -1 } }, { ...inline, tab: { id: 0.5 } },
    { ...inline, documentId: undefined }, { ...inline, documentId: 'replaced' },
    { ...inline, frameId: -1 }, { ...inline, frameId: undefined },
    { ...inline, url: 'about:blank' }, { ...inline, url: 'file:///login.html' },
    { ...inline, url: 'invalid-url' },
  ])('rejected activity cannot extend the deadline or trust a request URL: %j', async sender => {
    const { handle_, doLock, touch } = await ready();
    await vi.advanceTimersByTimeAsync(9000);
    const request = { type: 'vaultActivity' as const, url: popupFillSender.url };
    expect(await handle_(request, sender as chrome.runtime.MessageSender)).toEqual({ ok: false, error: 'forbidden' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(doLock).toHaveBeenCalledOnce();
    expect(touch).not.toHaveBeenCalled();
  });

  test('document validation completing after lock cannot touch a new session', async () => {
    const { ctx, handle_, touch } = await ready();
    const gate = Promise.withResolvers<ReturnType<typeof browserFrame>>();
    chromeMock.webNavigation.getFrame.mockReturnValueOnce(gate.promise);
    const pending = handle_({ type: 'vaultActivity' }, inline);
    ctx.doLock();
    await unlockHappyPath(handle_);
    gate.resolve(browserFrame(0));
    expect(await pending).toEqual({ ok: false, error: 'locked' });
    expect(touch).not.toHaveBeenCalled();
  });

  test('locked requests and activity on an unarmed vault cannot start a timer', async () => {
    const { ctx, handle_, doLock } = await ready();
    ctx.autolock.disarm();
    expect(await handle_({ type: 'vaultActivity' }, popupFillSender)).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(doLock).not.toHaveBeenCalled();
    ctx.doLock();
    expect(await handle_({ type: 'vaultActivity' }, popupFillSender)).toEqual({ ok: false, error: 'locked' });
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each(['fillRequest', 'fillTotpRequest'] as const)('successful %s extends the deadline', async type => {
    const { handle_, entry, doLock, touch } = await ready();
    await vi.advanceTimersByTimeAsync(9000);
    expect(await handle_({ type, entryId: entry.id, tabId: 7 }, type === 'fillRequest' ? popupFillSender : inline)).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(9999);
    expect(doLock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(doLock).toHaveBeenCalledOnce();
    expect(touch).toHaveBeenCalledOnce();
  });

  test('failed fill, TOTP and capture requests do not extend the deadline', async () => {
    const { handle_, entry, doLock, touch } = await ready();
    await vi.advanceTimersByTimeAsync(9000);
    chromeMock.tabs.sendMessage.mockRejectedValue(new Error('disconnected'));
    expect(await handle_({ type: 'fillRequest', entryId: entry.id, tabId: 7 }, popupFillSender)).toMatchObject({ ok: false });
    expect(await handle_({ type: 'fillTotpRequest', entryId: entry.id }, inline)).toMatchObject({ ok: false });
    expect(await handle_({ type: 'getTotpCode', entryId: entry.id }, inline)).toEqual({ ok: false, error: 'forbidden' });
    expect(await handle_({ type: 'previewTotp', config: { ...config, secret: '!' } }, panel)).toMatchObject({ ok: false });
    expect(await handle_({ type: 'commitCredentialCapture', captureId: 'missing' }, inline)).toMatchObject({ ok: false });
    await vi.advanceTimersByTimeAsync(1000);
    expect(doLock).toHaveBeenCalledOnce();
    expect(touch).not.toHaveBeenCalled();
  });

  test.each([true, false])('capture touches only after a successful save: %s', async success => {
    const { ctx, handle_, doLock, touch } = await ready();
    const { prompt } = await stageAndGetPrompt(handle_, { username: 'new-user', password: 'new-password' });
    const captureId = (prompt as { prompt: { captureId: string } }).prompt.captureId;
    vi.spyOn(ctx.vault, 'serialize').mockResolvedValue(new ArrayBuffer(1));
    if (!success) vi.mocked(writeBytes).mockRejectedValueOnce(new Error('disk full'));
    await vi.advanceTimersByTimeAsync(9000);
    expect(await handle_({ type: 'commitCredentialCapture', captureId }, inline)).toMatchObject({ ok: success });
    await vi.advanceTimersByTimeAsync(1000);
    expect(doLock).toHaveBeenCalledTimes(success ? 0 : 1);
    expect(touch).toHaveBeenCalledTimes(success ? 1 : 0);
    await vi.advanceTimersByTimeAsync(9000);
    expect(doLock).toHaveBeenCalledOnce();
  });

  test.each(['fillRequest', 'fillTotpRequest', 'commitCredentialCapture'] as const)(
    '%s completing after lock cannot restart the timer', async type => {
      const { ctx, handle_, entry, touch, doLock } = await ready();
      const gate = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      let pending;
      if (type === 'commitCredentialCapture') {
        const { prompt } = await stageAndGetPrompt(handle_, { username: 'new-user', password: 'new-password' });
        const captureId = (prompt as { prompt: { captureId: string } }).prompt.captureId;
        vi.spyOn(ctx.vault, 'serialize').mockResolvedValue(new ArrayBuffer(1));
        vi.mocked(writeBytes).mockImplementationOnce(() => { started.resolve(); return gate.promise; });
        pending = handle_({ type, captureId }, inline);
      } else {
        chromeMock.tabs.sendMessage.mockImplementationOnce(() => { started.resolve(); return gate.promise; });
        pending = handle_({ type, entryId: entry.id, tabId: 7 }, type === 'fillRequest' ? popupFillSender : inline);
      }
      await started.promise;
      await vi.advanceTimersByTimeAsync(10_000);
      gate.resolve();
      expect(await pending).toEqual({ ok: false, error: 'locked' });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(doLock).toHaveBeenCalledOnce();
      expect(touch).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe('fillRequest', () => {
  test('nonexistent entry -> noEntry', async () => {
    const { handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    expect(await handle_({ type: 'fillRequest', entryId: 'nope', tabId: 1 }, popupFillSender)).toEqual({ ok: false, error: 'noEntry' });
  });

  test('happy path calls chrome.tabs.sendMessage with fill payload', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const entry = ctx.vault.entriesForUrl('https://github.com')[0];
    chromeMock.tabs.get.mockResolvedValue({ url: 'https://github.com/login' });
    expect(await handle_({ type: 'fillRequest', entryId: entry.id, tabId: 7 }, popupFillSender)).toEqual({ ok: true });
    expect(chromeMock.tabs.sendMessage).toHaveBeenCalledWith(7, { type: 'fill', username: entry.username, password: entry.password }, { documentId: 'document-0' });
  });

  test('entry with TOTP includes a freshly generated code in the fill payload', async () => {
    vi.useFakeTimers(); vi.setSystemTime(59_999);
    try {
      const { ctx, handle_ } = makeCtx();
      await unlockHappyPath(handle_);
      const entry = ctx.vault.entriesForUrl('https://github.com')[0];
      ctx.vault.setTotpConfig(entry.id, {
        secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', algorithm: 'SHA1', digits: 8, period: 30,
      });
      chromeMock.tabs.get.mockResolvedValue({ url: 'https://github.com/login' });
      expect(await handle_({ type: 'fillRequest', entryId: entry.id, tabId: 7 }, popupFillSender)).toEqual({ ok: true });
      expect(chromeMock.tabs.sendMessage).toHaveBeenCalledWith(7, {
        type: 'fill', username: entry.username, password: entry.password, totp: '94287082',
      }, { documentId: 'document-0' });
    } finally { vi.useRealTimers(); }
  });

  test('mismatching tab URL -> urlMismatch and sendMessage NOT called (plan 003)', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const entry = ctx.vault.entriesForUrl('https://github.com')[0];
    chromeMock.tabs.get.mockResolvedValue({ url: 'https://evil.example.com' });
    expect(await handle_({ type: 'fillRequest', entryId: entry.id, tabId: 7 }, popupFillSender)).toEqual({ ok: false, error: 'urlMismatch' });
    expect(chromeMock.tabs.sendMessage).not.toHaveBeenCalled();
  });

  test('card-marked entry sends fillCard payload (number/cvv/cardholderName/expires) instead of fill', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const entryId = ctx.vault.entriesForUrl('https://github.com')[0].id;
    const expires = new Date(2029, 4, 1).getTime();
    ctx.vault.updateEntry(entryId, { [CARD_FLAG_KEY]: '1', [CARDHOLDER_NAME_KEY]: 'Jane Doe' }, expires);
    chromeMock.tabs.get.mockResolvedValue({ url: 'https://github.com/login' });

    const entry = ctx.vault.getEntry(entryId)!;
    expect(await handle_({ type: 'fillRequest', entryId, tabId: 7 }, popupFillSender)).toEqual({ ok: true });
    expect(chromeMock.tabs.sendMessage).toHaveBeenCalledWith(7, {
      type: 'fillCard', number: entry.username, cvv: entry.password, cardholderName: 'Jane Doe', expires,
    }, { documentId: 'document-0' });
  });

  test('card-marked entry without a Cardholder Name field sends empty cardholderName', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const entryId = ctx.vault.entriesForUrl('https://github.com')[0].id;
    ctx.vault.updateEntry(entryId, { [CARD_FLAG_KEY]: '1' });
    chromeMock.tabs.get.mockResolvedValue({ url: 'https://github.com/login' });

    await handle_({ type: 'fillRequest', entryId, tabId: 7 }, popupFillSender);
    expect(chromeMock.tabs.sendMessage).toHaveBeenCalledWith(7, expect.objectContaining({ type: 'fillCard', cardholderName: '' }), { documentId: 'document-0' });
  });
});

describe('getEntry sender scope', () => {
  const panelSender = { url: 'chrome-extension://quickkee/src/pages/panel/index.html' } as chrome.runtime.MessageSender;
  const contentSenderAt = (url: string) => ({
    url, frameId: 3, documentId: 'document-3', tab: { id: 7, url },
  }) as chrome.runtime.MessageSender;

  test('an extension page may read any entry', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const id = ctx.vault.entriesForUrl('https://github.com')[0].id;
    expect(await handle_({ type: 'getEntry', entryId: id }, panelSender)).toEqual({ ok: true, entry: ctx.vault.getEntry(id) });
  });

  test('a content script may read an entry for its own site', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const id = ctx.vault.entriesForUrl('https://github.com')[0].id;
    expect(await handle_({ type: 'getEntry', entryId: id }, contentSenderAt('https://github.com/login')))
      .toEqual({ ok: true, entry: ctx.vault.getEntry(id) });
  });

  test('a content script on another site is forbidden', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const id = ctx.vault.entriesForUrl('https://github.com')[0].id;
    expect(await handle_({ type: 'getEntry', entryId: id }, contentSenderAt('https://evil.example/')))
      .toEqual({ ok: false, error: 'forbidden' });
  });

  test('a URL-less card is available to a content script on any site', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const id = ctx.vault.createEntry(ctx.vault.getTree().groupId, { Title: 'Card' });
    ctx.vault.updateEntry(id, { [CARD_FLAG_KEY]: '1' });
    expect(await handle_({ type: 'getEntry', entryId: id }, contentSenderAt('https://evil.example/')))
      .toEqual({ ok: true, entry: ctx.vault.getEntry(id) });
  });

  test('a sender without a URL is forbidden', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const id = ctx.vault.entriesForUrl('https://github.com')[0].id;
    expect(await handle_({ type: 'getEntry', entryId: id }, {})).toEqual({ ok: false, error: 'forbidden' });
  });
});

test('only the unlocked panel can list, compare and restore history, and stale restores fail', async () => {
  const panel = { url: 'chrome-extension://quickkee/src/pages/panel/index.html' };
  const { ctx, handle_ } = makeCtx();
  await ctx.vault.open(fixture(), PW, null);
  const entryId = ctx.vault.createEntry(ctx.vault.getTree().groupId, { Password: 'historical', URL: 'https://github.com' });
  ctx.vault.updateEntry(entryId, { Password: 'live' });
  const count = { type: 'getEntryHistoryCount', entryId } as const;
  expect(await handle_(count, panel)).toEqual({ ok: true, count: 1 });
  const list = { type: 'getEntryHistory', entryId } as const;
  const result = await handle_(list, panel);
  if (!result.ok || !('history' in result)) throw new Error('Missing history');
  expect(JSON.stringify(result)).not.toContain('historical');
  const version = { entryId, revision: result.history.revision, index: 0 };
  const details = { type: 'getEntryHistoryVersion', ...version } as const;
  const restore = { type: 'restoreEntryHistory', ...version } as const;
  for (const req of [count, list, details, restore]) {
    for (const url of ['https://github.com/', 'chrome-extension://quickkee/src/pages/popup/index.html',
      'chrome-extension://other/src/pages/panel/index.html']) {
      expect(await handle_(req, { url })).toEqual({ ok: false, error: 'forbidden' });
    }
  }
  expect(await handle_(details, panel)).toMatchObject({ ok: true, rows: expect.arrayContaining([
    expect.objectContaining({ label: 'Password', previous: 'historical', current: 'live' }),
  ]) });
  expect(await handle_(restore, panel)).toEqual({ ok: true });
  expect(ctx.vault.getEntry(entryId)?.password).toBe('historical');
  expect(await handle_(restore, panel)).toMatchObject({ ok: false, error: expect.stringMatching(/changed/i) });
  ctx.vault.lock();
  for (const req of [count, list, details, restore]) expect(await handle_(req, panel)).toEqual({ ok: false, error: 'locked' });
});

describe('panel-only Notes reads', () => {
  const panel = { url: 'chrome-extension://quickkee/src/pages/panel/index.html' } as chrome.runtime.MessageSender;

  test('permits the panel and extension tab, rejects locked/missing entries, and has no side effects', async () => {
    const { ctx, handle_, refreshAllIcons } = makeCtx();
    expect(await handle_({ type: 'getEntryNotes', entryId: 'missing' }, panel)).toEqual({ ok: false, error: 'locked' });
    await ctx.vault.open(fixture(), PW, null);
    const id = ctx.vault.entriesForUrl('https://github.com')[0].id;
    const stored = [...ctx.vault['db']!.getDefaultGroup().allEntries()].find(e => e.uuid.id === id)!;
    const touch = vi.spyOn(ctx.autolock, 'touch');
    try {
      for (const field of [undefined, '', '  raw\r\nשלום\r ', kdbxweb.ProtectedValue.fromString('protected\nNotes')]) {
        if (field === undefined) stored.fields.delete('Notes'); else stored.fields.set('Notes', field);
        for (const sender of [panel, { ...panel, tab: { id: 9, url: panel.url } } as chrome.runtime.MessageSender]) {
          expect(await handle_({ type: 'getEntryNotes', entryId: id }, sender)).toEqual({
            ok: true, notes: field instanceof kdbxweb.ProtectedValue ? field.getText() : field ?? '',
          });
        }
      }
      expect(await handle_({ type: 'getEntryNotes', entryId: 'missing' }, panel)).toEqual({ ok: false, error: 'no entry' });
      expect(ctx.vault.dirty).toBe(false); expect(ctx.vault.mutationVersion).toBe(0);
      expect(touch).not.toHaveBeenCalled(); expect(refreshAllIcons).not.toHaveBeenCalled();
      expect(writeBytes).not.toHaveBeenCalled(); expect(putCache).not.toHaveBeenCalled();
    } finally { touch.mockRestore(); }
  });

  test.each([
    {},
    { url: 'chrome-extension://quickkee/src/pages/popup/index.html' },
    { url: 'chrome-extension://quickkee/src/pages/options/index.html' },
    { url: 'chrome-extension://other/src/pages/panel/index.html' },
    { url: 'https://github.com/login', tab: { id: 7 }, frameId: 0 },
  ])('rejects non-panel sender %j without reading Notes', async sender => {
    const { ctx, handle_ } = makeCtx();
    await ctx.vault.open(fixture(), PW, null);
    const read = vi.spyOn(ctx.vault, 'getEntryNotes');
    try {
      expect(await handle_({ type: 'getEntryNotes', entryId: 'any' }, sender as chrome.runtime.MessageSender))
        .toEqual({ ok: false, error: 'forbidden' });
      expect(read).not.toHaveBeenCalled();
    } finally { read.mockRestore(); }
  });
});

describe('TOTP requests', () => {
  const panelSender = { url: 'chrome-extension://quickkee/src/pages/panel/index.html' } as chrome.runtime.MessageSender;
  const popupSender = { url: 'chrome-extension://quickkee/src/pages/popup/index.html' } as chrome.runtime.MessageSender;
  const contentSender = {
    url: 'https://github.com/login', frameId: 3, documentId: 'document-3',
    tab: { id: 7, url: 'https://github.com/login' },
  } as chrome.runtime.MessageSender;

  test('setup config is available to the panel but not a content script', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const id = ctx.vault.entriesForUrl('https://github.com')[0].id;
    ctx.vault.setTotpConfig(id, { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30 });

    expect(await handle_({ type: 'getTotpConfig', entryId: id }, contentSender)).toEqual({ ok: false, error: 'forbidden' });
    expect(await handle_({ type: 'getTotpConfig', entryId: id }, panelSender)).toMatchObject({
      ok: true, config: { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30 },
    });
  });

  test('setup config is available when the panel is hosted in an extension tab', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const id = ctx.vault.entriesForUrl('https://github.com')[0].id;
    ctx.vault.setTotpConfig(id, { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30 });
    const panelTabSender = {
      ...panelSender,
      tab: { id: 9, url: panelSender.url },
    } as chrome.runtime.MessageSender;

    expect(await handle_({ type: 'getTotpConfig', entryId: id }, panelTabSender)).toMatchObject({
      ok: true, config: { secret: 'JBSWY3DPEHPK3PXP' },
    });
  });

  test('manual code request returns only the current short-lived code', async () => {
    vi.useFakeTimers(); vi.setSystemTime(59_000);
    try {
      const { ctx, handle_ } = makeCtx();
      await unlockHappyPath(handle_);
      const id = ctx.vault.entriesForUrl('https://github.com')[0].id;
      ctx.vault.setTotpConfig(id, {
        secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', algorithm: 'SHA1', digits: 8, period: 30,
      });
      expect(await handle_({ type: 'getTotpCode', entryId: id }, popupSender)).toEqual({
        ok: true, code: '94287082', period: 30, expiresAt: 60_000,
      });
    } finally { vi.useRealTimers(); }
  });

  test('inline fill uses the current code immediately and targets the sender frame', async () => {
    vi.useFakeTimers(); vi.setSystemTime(59_999);
    try {
      const { ctx, handle_ } = makeCtx();
      await unlockHappyPath(handle_);
      const id = ctx.vault.entriesForUrl('https://github.com')[0].id;
      ctx.vault.setTotpConfig(id, {
        secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', algorithm: 'SHA1', digits: 8, period: 30,
      });
      expect(await handle_({ type: 'fillTotpRequest', entryId: id }, contentSender)).toEqual({ ok: true });
      expect(chromeMock.tabs.sendMessage).toHaveBeenCalledWith(7, { type: 'fillTotp', code: '94287082' }, { documentId: 'document-3' });
    } finally { vi.useRealTimers(); }
  });

  test('inline fill rejects a sender URL that does not match the entry', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const id = ctx.vault.entriesForUrl('https://github.com')[0].id;
    ctx.vault.setTotpConfig(id, { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30 });
    const evil = { ...contentSender, url: 'https://evil.example.com', tab: { id: 7, url: 'https://evil.example.com' } } as chrome.runtime.MessageSender;
    expect(await handle_({ type: 'fillTotpRequest', entryId: id }, evil)).toEqual({ ok: false, error: 'urlMismatch' });
    expect(chromeMock.tabs.sendMessage).not.toHaveBeenCalled();
  });
});

describe('document-bound secret delivery', () => {
  async function ready(kind: 'login' | 'card' | 'totp' = 'login') {
    const setup = makeCtx();
    await unlockHappyPath(setup.handle_);
    const entry = setup.ctx.vault.entriesForUrl('https://github.com')[0];
    if (kind === 'card') setup.ctx.vault.updateEntry(entry.id, { [CARD_FLAG_KEY]: '1' });
    if (kind === 'totp') setup.ctx.vault.setTotpConfig(entry.id, {
      secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30,
    });
    chromeMock.tabs.get.mockResolvedValue({ url: 'https://github.com/login' });
    chromeMock.webNavigation.getAllFrames.mockResolvedValue([
      browserFrame(0), browserFrame(3), browserFrame(4, { url: 'https://evil.example/login' }),
    ]);
    const popup = () => setup.handle_({ type: 'fillRequest', entryId: entry.id, tabId: 7 }, popupFillSender);
    const inline = () => setup.handle_({ type: 'fillTotpRequest', entryId: entry.id }, {
      ...contentSender(), frameId: 3, documentId: 'document-3',
    });
    return { ...setup, entry, popup, inline };
  }

  test.each([
    {}, contentSender(), { ...popupFillSender, id: 'other' },
    { ...popupFillSender, url: 'chrome-extension://other/src/pages/popup/index.html' },
    { ...popupFillSender, url: 'chrome-extension://quickkee/src/pages/panel/index.html' },
    { ...popupFillSender, url: 'chrome-extension://quickkee/nested/src/pages/popup/index.html' },
  ])('popup fill rejects non-popup senders before reading secrets: %j', async sender => {
    const { ctx, handle_, entry } = await ready();
    const getEntry = vi.spyOn(ctx.vault, 'getEntry');
    expect(await handle_({ type: 'fillRequest', entryId: entry.id, tabId: 7 }, sender)).toEqual({ ok: false, error: 'forbidden' });
    expect(getEntry).not.toHaveBeenCalled();
    expect(chromeMock.tabs.sendMessage).not.toHaveBeenCalled();
  });

  test.each(['login', 'card', 'totp'] as const)('%s popup sends secrets only to matching document IDs', async kind => {
    const { popup } = await ready(kind);
    expect(await popup()).toEqual({ ok: true });
    expect(chromeMock.tabs.sendMessage.mock.calls.map(([tab, message, options]) => ({ tab, type: message.type, options })))
      .toEqual(['document-0', 'document-3'].map(documentId => ({ tab: 7, type: kind === 'card' ? 'fillCard' : 'fill', options: { documentId } })));
    if (kind === 'totp') expect(chromeMock.tabs.sendMessage.mock.calls[0][1].totp).toMatch(/^\d{6}$/);
  });

  test.each(['login', 'card', 'totp'] as const)('URLless %s popup fills only the top document', async kind => {
    const { ctx, entry, popup } = await ready(kind);
    ctx.vault.updateEntry(entry.id, { URL: '' });
    expect(await popup()).toEqual({ ok: true });
    expect(chromeMock.tabs.sendMessage).toHaveBeenCalledTimes(1);
    expect(chromeMock.tabs.sendMessage.mock.calls[0][2]).toEqual({ documentId: 'document-0' });
  });

  test.each(['login', 'card', 'totp'] as const)('%s popup rejects a replacement top after lookup', async kind => {
    const { popup } = await ready(kind);
    const gate = Promise.withResolvers<ReturnType<typeof browserFrame>[]>();
    const started = Promise.withResolvers<void>();
    chromeMock.webNavigation.getAllFrames.mockImplementationOnce(() => { started.resolve(); return gate.promise; });
    const filling = popup();
    await started.promise;
    chromeMock.webNavigation.getAllFrames.mockResolvedValue([browserFrame(0, { documentId: 'replacement' }), browserFrame(3)]);
    gate.resolve([browserFrame(0), browserFrame(3)]);
    expect(await filling).toEqual({ ok: false, error: 'fillDeliveryFailed' });
    expect(chromeMock.tabs.sendMessage).not.toHaveBeenCalled();
  });

  test('a child replaced between lookup and delivery is excluded, while the top still fills', async () => {
    const { popup } = await ready();
    chromeMock.webNavigation.getAllFrames.mockResolvedValueOnce([browserFrame(0), browserFrame(3)])
      .mockResolvedValue([browserFrame(0), browserFrame(3, { documentId: 'replacement' })]);
    expect(await popup()).toEqual({ ok: true });
    expect(chromeMock.tabs.sendMessage).toHaveBeenCalledTimes(1);
    expect(chromeMock.tabs.sendMessage.mock.calls[0][2]).toEqual({ documentId: 'document-0' });
  });

  test('popup rejects navigation of the top URL after tab lookup', async () => {
    const { popup } = await ready();
    chromeMock.webNavigation.getAllFrames.mockResolvedValue([browserFrame(0, { url: 'https://evil.example/' }), browserFrame(3)]);
    expect(await popup()).toEqual({ ok: false, error: 'urlMismatch' });
    expect(chromeMock.tabs.sendMessage).not.toHaveBeenCalled();
  });

  test.each([true, false])('a disappearing child succeeds only if another document was delivered: %s', async topSucceeds => {
    const { popup } = await ready();
    chromeMock.tabs.sendMessage.mockImplementation(async (_tab, _message, { documentId }) => {
      if (documentId === 'document-3' || !topSucceeds) throw new Error('Receiving end does not exist');
    });
    expect(await popup()).toEqual(topSucceeds ? { ok: true } : { ok: false, error: 'fillDeliveryFailed' });
    expect(chromeMock.tabs.sendMessage.mock.calls.map(call => call[2])).toEqual([
      { documentId: 'document-0' }, { documentId: 'document-3' },
    ]);
  });

  test('a disappearing top receiver does not prevent a valid child from succeeding', async () => {
    const { popup } = await ready();
    chromeMock.tabs.sendMessage.mockRejectedValueOnce(new Error('No receiver')).mockResolvedValue(undefined);
    expect(await popup()).toEqual({ ok: true });
    expect(chromeMock.tabs.sendMessage).toHaveBeenCalledTimes(2);
  });

  test.each(['tab', 'lookup', 'revalidation'] as const)('lock/reopen with the same entry ID cancels a pending %s lookup', async phase => {
    const { ctx, entry, popup } = await ready();
    const gate = Promise.withResolvers<unknown>();
    const started = Promise.withResolvers<void>();
    const delay = () => { started.resolve(); return gate.promise; };
    if (phase === 'tab') chromeMock.tabs.get.mockImplementationOnce(delay);
    else if (phase === 'lookup') chromeMock.webNavigation.getAllFrames.mockImplementationOnce(delay);
    else chromeMock.webNavigation.getAllFrames.mockResolvedValueOnce([browserFrame(0)]).mockImplementationOnce(delay);
    const filling = popup();
    await started.promise;
    ctx.vault.lock();
    await ctx.vault.open(fixture(), PW, null);
    expect(ctx.vault.getEntry(entry.id)).not.toBeNull();
    gate.resolve(phase === 'tab' ? { url: 'https://github.com/login' } : [browserFrame(0)]);
    expect(await filling).toEqual({ ok: false, error: 'locked' });
    expect(chromeMock.tabs.sendMessage).not.toHaveBeenCalled();
  });

  test.each(['popup', 'inline'] as const)('deferred TOTP generation is canceled by lock/reopen for %s', async route => {
    const setup = await ready('totp');
    const gate = Promise.withResolvers<Awaited<ReturnType<typeof totp.generateTotp>>>();
    const started = Promise.withResolvers<void>();
    const generate = vi.spyOn(totp, 'generateTotp').mockImplementationOnce(() => { started.resolve(); return gate.promise; });
    try {
      const filling = setup[route]();
      await started.promise;
      setup.ctx.vault.lock();
      await setup.ctx.vault.open(fixture(), PW, null);
      expect(setup.ctx.vault.getEntry(setup.entry.id)).not.toBeNull();
      gate.resolve({ code: '123456', period: 30, expiresAt: 60_000 });
      expect(await filling).toEqual({ ok: false, error: 'locked' });
      expect(chromeMock.tabs.sendMessage).not.toHaveBeenCalled();
    } finally { generate.mockRestore(); }
  });

  test.each(['popup', 'inline'] as const)('a document replaced during deferred TOTP generation gets no %s secret', async route => {
    const setup = await ready('totp');
    const gate = Promise.withResolvers<Awaited<ReturnType<typeof totp.generateTotp>>>();
    const started = Promise.withResolvers<void>();
    const generate = vi.spyOn(totp, 'generateTotp').mockImplementationOnce(() => { started.resolve(); return gate.promise; });
    try {
      const filling = setup[route]();
      await started.promise;
      chromeMock.webNavigation.getAllFrames.mockResolvedValue([browserFrame(0, { documentId: 'replacement' })]);
      chromeMock.webNavigation.getFrame.mockResolvedValue(browserFrame(3, { documentId: 'replacement' }));
      gate.resolve({ code: '123456', period: 30, expiresAt: 60_000 });
      expect(await filling).toEqual({ ok: false, error: 'fillDeliveryFailed' });
      expect(chromeMock.tabs.sendMessage).not.toHaveBeenCalled();
    } finally { generate.mockRestore(); }
  });

  test.each(['lookup', 'revalidation'] as const)('inline cancels lock/reopen during %s', async phase => {
    const { ctx, inline } = await ready('totp');
    const gate = Promise.withResolvers<ReturnType<typeof browserFrame>>();
    const started = Promise.withResolvers<void>();
    if (phase === 'revalidation') chromeMock.webNavigation.getFrame.mockResolvedValueOnce(browserFrame(3));
    chromeMock.webNavigation.getFrame.mockImplementationOnce(() => { started.resolve(); return gate.promise; });
    const filling = inline();
    await started.promise;
    ctx.vault.lock();
    await ctx.vault.open(fixture(), PW, null);
    gate.resolve(browserFrame(3));
    expect(await filling).toEqual({ ok: false, error: 'locked' });
    expect(chromeMock.tabs.sendMessage).not.toHaveBeenCalled();
  });

  test('session replacement after a successful send cancels the remaining recipients', async () => {
    const { ctx, popup } = await ready();
    chromeMock.tabs.sendMessage.mockImplementationOnce(async () => { await ctx.vault.open(fixture(), PW, null); });
    expect(await popup()).toEqual({ ok: false, error: 'locked' });
    expect(chromeMock.tabs.sendMessage).toHaveBeenCalledTimes(1);
  });

  test('ordinary edits do not cancel the fill session', async () => {
    const { ctx, entry, popup } = await ready();
    chromeMock.tabs.get.mockImplementationOnce(async () => {
      ctx.vault.updateEntry(entry.id, { Title: 'Edited title' });
      return { url: 'https://github.com/login' };
    });
    expect(await popup()).toEqual({ ok: true });
  });

  test('missing metadata and failed inline sends never fall back to frame IDs or broadcast', async () => {
    const { inline } = await ready('totp');
    chromeMock.webNavigation.getFrame.mockResolvedValueOnce(null);
    expect(await inline()).toEqual({ ok: false, error: 'noFillTargets' });
    expect(chromeMock.tabs.sendMessage).not.toHaveBeenCalled();
    chromeMock.tabs.sendMessage.mockRejectedValue(new Error('No receiver'));
    expect(await inline()).toEqual({ ok: false, error: 'No receiver' });
    expect(chromeMock.tabs.sendMessage).toHaveBeenCalledTimes(1);
    expect(chromeMock.tabs.sendMessage.mock.calls[0][2]).toEqual({ documentId: 'document-3' });
  });
});

describe('generatePassword', () => {
  test('returns ok with a non-empty password', async () => {
    const { handle_ } = makeCtx();
    const res = await handle_({ type: 'generatePassword' });
    expect(res.ok).toBe(true);
    expect(typeof (res as { password: string }).password).toBe('string');
    expect((res as { password: string }).password.length).toBeGreaterThan(0);
  });
});

describe('lock', () => {
  test('locks the vault and calls ctx.doLock', async () => {
    const { handle_, doLock } = makeCtx();
    await unlockHappyPath(handle_);
    expect(await handle_({ type: 'lock' })).toEqual({ ok: true });
    expect(doLock).toHaveBeenCalledTimes(1);
    expect(await handle_({ type: 'getStatus' })).toMatchObject({ locked: true });
  });
});

describe('getEntrySummariesForUrl (plan 002)', () => {
  test('locked -> locked error; unlocked -> summaries only (no password field)', async () => {
    const { handle_ } = makeCtx();
    expect(await handle_({ type: 'getEntrySummariesForUrl', url: 'https://github.com' })).toEqual({ ok: false, error: 'locked' });
    await unlockHappyPath(handle_);
    const res = await handle_({ type: 'getEntrySummariesForUrl', url: 'https://github.com' });
    expect(res.ok).toBe(true);
    const summaries = (res as unknown as { summaries: Array<Record<string, unknown>> }).summaries;
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).not.toHaveProperty('password');
  });
});

describe('getCardEntrySummariesForUrl', () => {
  test('locked -> locked error', async () => {
    const { handle_ } = makeCtx();
    expect(await handle_({ type: 'getCardEntrySummariesForUrl', url: 'https://github.com' })).toEqual({ ok: false, error: 'locked' });
  });

  test('a card entry with no URL is returned for any site', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const id = ctx.vault.entriesForUrl('https://github.com')[0].id;
    ctx.vault.updateEntry(id, { [CARD_FLAG_KEY]: '1', URL: '' });

    const res = await handle_({ type: 'getCardEntrySummariesForUrl', url: 'https://totally-unrelated.example' });
    expect(res.ok).toBe(true);
    expect((res as unknown as { summaries: Array<{ id: string }> }).summaries.map(s => s.id)).toContain(id);
  });

  test('non-card entries are excluded', async () => {
    const { handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const res = await handle_({ type: 'getCardEntrySummariesForUrl', url: 'https://github.com' });
    expect(res.ok).toBe(true);
    expect((res as unknown as { summaries: unknown[] }).summaries).toHaveLength(0);
  });
});

describe('getPasswordHealthReport', () => {
  const panelSender = { url: 'chrome-extension://quickkee/src/pages/panel/index.html' } as chrome.runtime.MessageSender;

  test('is panel-only and returns locked while the vault is closed', async () => {
    const { handle_ } = makeCtx();
    const request = { type: 'getPasswordHealthReport' as const };
    expect(await handle_(request, panelSender)).toEqual({ ok: false, error: 'locked' });

    await unlockHappyPath(handle_);
    expect(await handle_(request, contentSender())).toEqual({ ok: false, error: 'forbidden' });
    expect(await handle_(request, { url: 'chrome-extension://quickkee/src/pages/options/index.html' }))
      .toEqual({ ok: false, error: 'forbidden' });
  });

  test('returns a redacted exact report without changing dirty state', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    expect(ctx.vault.dirty).toBe(false);

    const response = await handle_({ type: 'getPasswordHealthReport' }, panelSender);

    expect(response.ok).toBe(true);
    expect(Object.keys(response).sort()).toEqual(['ok', 'report']);
    const report = (response as unknown as { report: Record<string, unknown> }).report;
    expect(Object.keys(report).sort()).toEqual([
      'counts', 'entries', 'generatedAt', 'needsAttention', 'reviewCount', 'totalEntries',
    ]);
    expect(JSON.stringify(response)).not.toContain('s3cr3t');
    expect(JSON.stringify(response)).not.toContain('abc123');
    expect(ctx.vault.dirty).toBe(false);
  });
});

describe('attachments', () => {
  test('addAttachment/getAttachment/removeAttachment locked -> locked error', async () => {
    const { handle_ } = makeCtx();
    expect(await handle_({ type: 'addAttachment', entryId: 'x', name: 'a.txt', data: 'aGk=' })).toEqual({ ok: false, error: 'locked' });
    expect(await handle_({ type: 'getAttachment', entryId: 'x', name: 'a.txt' })).toEqual({ ok: false, error: 'locked' });
    expect(await handle_({ type: 'removeAttachment', entryId: 'x', name: 'a.txt' })).toEqual({ ok: false, error: 'locked' });
  });

  test('add -> get -> remove happy path, base64 round-trips exactly', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const entryId = ctx.vault.entriesForUrl('https://github.com')[0].id;
    const data = Buffer.from('hello world').toString('base64');

    expect(await handle_({ type: 'addAttachment', entryId, name: 'note.txt', data })).toEqual({ ok: true });
    expect(ctx.vault.dirty).toBe(true);

    const getRes = await handle_({ type: 'getAttachment', entryId, name: 'note.txt' });
    expect(getRes).toEqual({ ok: true, data });

    expect(await handle_({ type: 'removeAttachment', entryId, name: 'note.txt' })).toEqual({ ok: true });
    expect(await handle_({ type: 'getAttachment', entryId, name: 'note.txt' })).toEqual({ ok: false, error: 'noAttachment' });
  });

  test('addAttachment on unknown entryId returns an error', async () => {
    const { handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const res = await handle_({ type: 'addAttachment', entryId: 'does-not-exist', name: 'a.txt', data: 'aGk=' });
    expect(res.ok).toBe(false);
  });

  test('removeAttachment on a name that was never attached returns an error', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const entryId = ctx.vault.entriesForUrl('https://github.com')[0].id;
    const res = await handle_({ type: 'removeAttachment', entryId, name: 'nope.txt' });
    expect(res.ok).toBe(false);
  });
});

describe('getSyncStatus', () => {
  test('final response reflects a LIVE re-read of currentSource after the getCacheMeta await, not the pre-await snapshot', async () => {
    // Regression guard: pre-extraction index.ts closed directly over the mutable
    // module-level `currentSource` and re-read it live at every reference. A naive
    // extraction can accidentally snapshot `currentSource` once up front and reuse that
    // stale value for the final response fields, which would change observable behavior
    // if another handler (disconnectCloud/openRemote) mutates currentSource while the
    // getCacheMeta() await is in flight. This test pins the ORIGINAL (live-reference) behavior.
    const { ctx, handle_ } = makeCtx();
    const dropbox: CloudFileSource = { kind: 'cloud', provider: 'dropbox', fileId: 'f1', basedOnRev: 'r1' };
    ctx.setCurrentSource(dropbox);

    let resolveCache!: (meta: SyncMeta | null) => void;
    vi.mocked(getCacheMeta).mockImplementation(() => new Promise(resolve => { resolveCache = resolve; }));

    const pending = handle_({ type: 'getSyncStatus' });

    // While the getCacheMeta() call for the ORIGINAL (dropbox) source is still pending,
    // simulate a concurrent openRemote/disconnectCloud message switching the active source.
    const gdrive: CloudFileSource = { kind: 'cloud', provider: 'gdrive', fileId: 'f2', basedOnRev: 'r2' };
    ctx.setCurrentSource(gdrive);

    resolveCache({ basedOnRev: 'r1', lastSyncedAt: 111, pendingUpload: true });

    const res = await pending;
    // The cache lookup was keyed off the pre-await (dropbox) source, but the `provider`
    // in the final response must reflect the post-await (gdrive) live state.
    expect(res).toEqual({ ok: true, source: 'cloud', provider: 'gdrive', pendingUpload: true, online: true, lastSyncedAt: 111 });
  });
});

describe('cloud reconnect flag', () => {
  const source: CloudFileSource = { kind: 'cloud', provider: 'dropbox', fileId: 'f1', basedOnRev: 'r1' };
  const outcome = { basedOnRev: 'r1', merged: false };

  function reconnectCtx() {
    const made = makeCtx();
    made.ctx.setCurrentSource(source);
    made.ctx.markReconnectNeeded = vi.fn();
    made.ctx.clearReconnectNeeded = vi.fn();
    return made;
  }

  test('a user save that needs sign-in marks the current source and still succeeds', async () => {
    const { ctx, handle_ } = reconnectCtx();
    vi.mocked(saveCloud).mockResolvedValueOnce({ ...outcome, pendingUpload: true, authRequired: true });
    expect(await handle_({ type: 'save' })).toEqual({ ok: true });
    expect(ctx.markReconnectNeeded).toHaveBeenCalledExactlyOnceWith(source);
    expect(ctx.clearReconnectNeeded).not.toHaveBeenCalled();
  });

  test.each([
    [false, 1],
    [true, 0],
  ])('a user save with pendingUpload %s clears the flag %i times', async (pendingUpload, clears) => {
    const { ctx, handle_ } = reconnectCtx();
    vi.mocked(saveCloud).mockResolvedValueOnce({ ...outcome, pendingUpload });
    expect(await handle_({ type: 'save' })).toEqual({ ok: true });
    expect(ctx.markReconnectNeeded).not.toHaveBeenCalled();
    expect(ctx.clearReconnectNeeded).toHaveBeenCalledTimes(clears);
  });

  test.each([
    [200, { ok: true }, 1],
    [503, { ok: false, error: 'authRequired' }, 0],
  ])('connectCloud with token status %i clears the flag accordingly', async (status, response, clears) => {
    const { ctx, handle_ } = reconnectCtx();
    vi.stubGlobal('chrome', { ...chromeMock, storage: { local: {
      get: vi.fn(async () => ({ oauth_refresh_dropbox: 'REFRESH' })), set: vi.fn(async () => {}),
    } } });
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ access_token: 'ACCESS' }), { status }));
    try {
      expect(await handle_({ type: 'connectCloud', provider: 'dropbox' })).toEqual(response);
      expect(ctx.clearReconnectNeeded).toHaveBeenCalledTimes(clears);
    } finally { fetchSpy.mockRestore(); }
  });

  test('connectCloud through the test provider seam clears the flag', async () => {
    const { ctx, handle_ } = reconnectCtx();
    vi.stubEnv('VITE_QK_TEST', '1');
    try {
      __setProviderOverride(__makeFake('dropbox'));
      expect(await handle_({ type: 'connectCloud', provider: 'dropbox' })).toEqual({ ok: true });
      expect(ctx.clearReconnectNeeded).toHaveBeenCalledOnce();
    } finally {
      __setProviderOverride(null);
      vi.unstubAllEnvs();
    }
  });

  test.each([true, false])('getSyncStatus carries needsReconnect only when %s', async needsReconnect => {
    const { ctx, handle_ } = reconnectCtx();
    ctx.needsReconnect = () => needsReconnect;
    vi.mocked(getCacheMeta).mockResolvedValue({ basedOnRev: 'r1', lastSyncedAt: 5, pendingUpload: true });
    expect(await handle_({ type: 'getSyncStatus' })).toStrictEqual({
      ok: true, source: 'cloud', provider: 'dropbox', pendingUpload: true, online: true, lastSyncedAt: 5,
      ...(needsReconnect ? { needsReconnect: true } : {}),
    });
  });
});

describe('permanent cloud problem', () => {
  const source: CloudFileSource = { kind: 'cloud', provider: 'dropbox', fileId: 'f1', basedOnRev: 'r1' };
  const outcome = { basedOnRev: 'r1', merged: false, pendingUpload: true };

  test.each([
    ['remoteMissing', false],
    ['accessDenied', false],
    ['remoteUndecryptable', true],
  ] as const)('getSyncStatus reports %s in the reconnect field (reconnect flag %s)', async (problem, reconnect) => {
    const { ctx, handle_ } = makeCtx();
    ctx.setCurrentSource(source);
    ctx.needsReconnect = () => reconnect;
    vi.mocked(getSyncProblem).mockReturnValueOnce(problem);
    vi.mocked(getCacheMeta).mockResolvedValue({ basedOnRev: 'r1', lastSyncedAt: 5, pendingUpload: true });
    expect(await handle_({ type: 'getSyncStatus' })).toStrictEqual({
      ok: true, source: 'cloud', provider: 'dropbox', pendingUpload: true, online: true, lastSyncedAt: 5,
      needsReconnect: problem,
    });
    expect(getSyncProblem).toHaveBeenCalledExactlyOnceWith(cacheKey('dropbox', 'f1'));
  });

  test('getSyncStatus omits the field without a problem or reconnect flag', async () => {
    const { ctx, handle_ } = makeCtx();
    ctx.setCurrentSource(source);
    vi.mocked(getCacheMeta).mockResolvedValue(null);
    expect(await handle_({ type: 'getSyncStatus' })).not.toHaveProperty('needsReconnect');
  });

  test('save reports the problem and still succeeds', async () => {
    const { ctx, handle_ } = makeCtx();
    ctx.setCurrentSource(source);
    vi.mocked(saveCloud).mockResolvedValueOnce({ ...outcome, problem: 'remoteMissing' });
    expect(await handle_({ type: 'save' })).toStrictEqual({ ok: true, syncProblem: 'remoteMissing' });
  });

  test('save omits syncProblem without a problem', async () => {
    const { ctx, handle_ } = makeCtx();
    ctx.setCurrentSource(source);
    vi.mocked(saveCloud).mockResolvedValueOnce(outcome);
    expect(await handle_({ type: 'save' })).toStrictEqual({ ok: true });
  });
});

describe('credential capture', () => {
  test('requires an unlocked vault, enabled setting, top frame, and HTTP(S) sender provenance', async () => {
    const { handle_ } = makeCtx();
    const request = { type: 'stageCredentialCapture' as const, username: 'octocat', password: 'new-secret', kind: 'login' as const };
    expect(await handle_(request, contentSender())).toEqual({ ok: false, error: 'locked' });

    await unlockHappyPath(handle_);
    vi.mocked(loadSettings).mockResolvedValue({ ...DEFAULT_SETTINGS_STUB, offerToSaveCredentials: false });
    expect(await handle_(request, contentSender())).toEqual({ ok: true, staged: false });

    vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS_STUB);
    expect(await handle_(request, contentSender('https://github.com/login', 7, 2))).toEqual({ ok: false, error: 'forbidden' });
    expect(await handle_(request, { ...contentSender(), url: 'chrome-extension://quickkee/page.html' })).toEqual({ ok: false, error: 'forbidden' });
    expect(await handle_(request, contentSender())).toEqual({ ok: true, staged: true });
  });

  test('notifies the sender tab only after a capture was actually staged', async () => {
    const { ctx, handle_ } = makeCtx();
    const notify = vi.fn();
    ctx.notifyCredentialPrompt = notify;
    const request = { type: 'stageCredentialCapture' as const, username: 'octocat', password: 'new-secret', kind: 'login' as const };
    expect(await handle_(request, contentSender())).toEqual({ ok: false, error: 'locked' });

    await unlockHappyPath(handle_);
    expect(await handle_(request, contentSender('https://github.com/login', 7, 2))).toEqual({ ok: false, error: 'forbidden' });
    expect(await handle_({ ...request, password: '' }, contentSender())).toEqual({ ok: false, error: 'invalidCapture' });
    vi.mocked(loadSettings).mockResolvedValue({ ...DEFAULT_SETTINGS_STUB, offerToSaveCredentials: false });
    expect(await handle_(request, contentSender())).toEqual({ ok: true, staged: false });
    expect(notify).not.toHaveBeenCalled();

    vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS_STUB);
    expect(await handle_(request, contentSender('https://github.com/login', 9))).toEqual({ ok: true, staged: true });
    expect(notify).toHaveBeenCalledExactlyOnceWith(9);
  });

  test('does not stage after a concurrent vault lock while settings are loading', async () => {
    const { handle_, doLock } = makeCtx();
    await unlockHappyPath(handle_);
    let resolveSettings!: (settings: typeof DEFAULT_SETTINGS_STUB) => void;
    vi.mocked(loadSettings).mockImplementationOnce(() => new Promise(resolve => { resolveSettings = resolve; }));
    const pending = handle_({ type: 'stageCredentialCapture', username: 'octocat', password: 'new-secret', kind: 'login' }, contentSender());
    await vi.waitFor(() => expect(loadSettings).toHaveBeenCalledTimes(2));
    doLock();
    resolveSettings(DEFAULT_SETTINGS_STUB);
    expect(await pending).toEqual({ ok: false, error: 'locked' });
  });

  test('merges a username-only first step into a later password capture', async () => {
    const { handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    expect(await handle_({ type: 'stageCredentialUsername', username: 'octocat' }, contentSender('https://login.github.com/identifier')))
      .toEqual({ ok: true, staged: true });
    expect(await handle_({
      type: 'stageCredentialCapture', username: '', password: 'new-secret', kind: 'login',
    }, contentSender('https://github.com/password'))).toEqual({ ok: true, staged: true });

    expect(await handle_({ type: 'getPendingCredentialPrompt' }, contentSender('https://github.com/account')))
      .toMatchObject({ ok: true, prompt: { username: 'octocat' } });
  });

  test('suppresses identical credentials and classifies update, create, and ambiguous matches', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const existing = ctx.vault.entriesForUrl('https://github.com')[0];

    const identical = await stageAndGetPrompt(handle_, { username: existing.username, password: existing.password });
    expect(identical.prompt).toEqual({ ok: true, prompt: null });

    const update = await stageAndGetPrompt(handle_, { username: existing.username.toUpperCase(), password: 'changed-secret' });
    expect(update.prompt).toMatchObject({ ok: true, prompt: {
      suggestedAction: 'update', entries: [{ id: existing.id, title: existing.title, username: existing.username }],
    } });

    const create = await stageAndGetPrompt(handle_, { username: 'brand-new-user', password: 'new-secret' });
    expect(create.prompt).toMatchObject({ ok: true, prompt: { suggestedAction: 'save', entries: [] } });

    ctx.vault.createEntry(ctx.vault.getTree().groupId, {
      Title: 'Duplicate GitHub', UserName: existing.username, Password: 'other-secret', URL: 'https://github.com/',
    });
    const ambiguous = await stageAndGetPrompt(handle_, { username: existing.username, password: 'third-secret' });
    expect(ambiguous.prompt).toMatchObject({ ok: true, prompt: { suggestedAction: 'choose' } });
    expect((ambiguous.prompt as { ok: true; prompt: { entries: unknown[] } }).prompt.entries).toHaveLength(2);
  });

  test('an empty username updates only a sole match and requires a choice when several exist', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const sole = await stageAndGetPrompt(handle_, { username: '', password: 'changed-secret' });
    expect(sole.prompt).toMatchObject({ ok: true, prompt: { suggestedAction: 'update' } });

    ctx.vault.createEntry(ctx.vault.getTree().groupId, {
      Title: 'Another GitHub', UserName: 'another-user', Password: 'other-secret', URL: 'https://github.com/',
    });
    const multiple = await stageAndGetPrompt(handle_, { username: '', password: 'third-secret' });
    expect(multiple.prompt).toMatchObject({ ok: true, prompt: { suggestedAction: 'choose' } });
  });

  test('creates a named credential in the selected group and rejects unknown groups', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    vi.mocked(writeBytes).mockResolvedValue(undefined);
    const root = ctx.vault.getTree();
    const sites = root.children.find(group => group.name === 'Sites')!;

    const first = await stageAndGetPrompt(handle_, { username: 'grouped-user', password: 'new-secret' });
    const firstPrompt = (first.prompt as { ok: true; prompt: {
      captureId: string; rootGroupId: string; groups: { groupId: string }[];
    } }).prompt;
    expect(firstPrompt.rootGroupId).toBe(root.groupId);
    expect(firstPrompt.groups.map(group => group.groupId)).toContain(sites.groupId);
    expect(await handle_({
      type: 'commitCredentialCapture', captureId: firstPrompt.captureId, saveAsNew: true,
      title: '  GitHub Work  ', groupId: sites.groupId,
    }, contentSender('https://github.com/account'))).toEqual({ ok: true });
    expect(ctx.vault.getTree().children.find(group => group.groupId === sites.groupId)?.entries
      .find(entry => entry.username === 'grouped-user')?.title).toBe('GitHub Work');

    const second = await stageAndGetPrompt(handle_, { username: 'invalid-group-user', password: 'new-secret' });
    const secondId = (second.prompt as { ok: true; prompt: { captureId: string } }).prompt.captureId;
    expect(await handle_({
      type: 'commitCredentialCapture', captureId: secondId, saveAsNew: true, groupId: 'missing-group',
    }, contentSender('https://github.com/account'))).toEqual({ ok: false, error: 'invalidSelection' });
    expect(ctx.vault.entriesForUrl('https://github.com').some(entry => entry.username === 'invalid-group-user')).toBe(false);
  });

  test('a blank entry name falls back to the suggested site name', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    vi.mocked(writeBytes).mockResolvedValue(undefined);
    const { prompt } = await stageAndGetPrompt(handle_, { username: 'default-user', password: 'new-secret' });
    const { captureId, site } = (prompt as { ok: true; prompt: { captureId: string; site: string } }).prompt;
    expect(await handle_({
      type: 'commitCredentialCapture', captureId, saveAsNew: true, title: '   ',
    }, contentSender('https://github.com/account'))).toEqual({ ok: true });
    expect(ctx.vault.entriesForUrl('https://github.com').find(entry => entry.username === 'default-user')?.title).toBe(site);
  });

  test('updates only submitted credential fields, persists, and preserves unrelated entry data', async () => {
    const { ctx, handle_, refreshAllIcons } = makeCtx();
    await unlockHappyPath(handle_);
    const existing = ctx.vault.entriesForUrl('https://github.com')[0];
    const expiry = new Date(2032, 0, 1).getTime();
    ctx.vault.updateEntry(existing.id, { CustomField: 'keep-me' }, expiry);
    ctx.vault.setTotpConfig(existing.id, { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30 });
    vi.mocked(writeBytes).mockResolvedValue(undefined);

    const { prompt } = await stageAndGetPrompt(handle_, { username: existing.username.toUpperCase(), password: 'changed-secret' });
    const captureId = (prompt as { ok: true; prompt: { captureId: string } }).prompt.captureId;
    expect(await handle_({ type: 'commitCredentialCapture', captureId }, contentSender('https://github.com/account'))).toEqual({ ok: true });

    const updated = ctx.vault.getEntry(existing.id)!;
    expect(updated).toMatchObject({
      id: existing.id, title: existing.title, username: existing.username.toUpperCase(),
      password: 'changed-secret', url: 'https://github.com/', expires: expiry, hasTotp: true,
    });
    expect(updated.fields).toContainEqual({ key: 'CustomField', value: 'keep-me', protected: false });
    expect(writeBytes).toHaveBeenCalledOnce();
    expect(refreshAllIcons).toHaveBeenCalled();
  });

  test('a local save failure keeps an idempotent create retry without duplicating the entry', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const { prompt } = await stageAndGetPrompt(handle_, { username: 'retry-user', password: 'new-secret' });
    const captureId = (prompt as { ok: true; prompt: { captureId: string } }).prompt.captureId;
    const commit = { type: 'commitCredentialCapture' as const, captureId };
    const sender = contentSender('https://github.com/account');

    vi.mocked(writeBytes).mockRejectedValueOnce(new Error('disk full'));
    expect(await handle_(commit, sender)).toEqual({ ok: false, error: 'saveFailed' });
    expect(ctx.vault.entriesForUrl('https://github.com').filter(entry => entry.username === 'retry-user')).toHaveLength(1);

    vi.mocked(writeBytes).mockResolvedValueOnce(undefined);
    expect(await handle_(commit, sender)).toEqual({ ok: true });
    expect(ctx.vault.entriesForUrl('https://github.com').filter(entry => entry.username === 'retry-user')).toHaveLength(1);
    expect(await handle_({ type: 'getPendingCredentialPrompt' }, sender)).toEqual({ ok: true, prompt: null });
  });

  test('a cloud save failure uses the same retained mutation and duplicate-free retry path', async () => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    ctx.setCurrentSource({ kind: 'cloud', provider: 'dropbox', fileId: 'vault', basedOnRev: 'r1' });
    const { prompt } = await stageAndGetPrompt(handle_, { username: 'cloud-retry-user', password: 'new-secret' });
    const captureId = (prompt as { ok: true; prompt: { captureId: string } }).prompt.captureId;
    const sender = contentSender('https://github.com/account');

    vi.mocked(saveCloud).mockRejectedValueOnce(new Error('offline'));
    expect(await handle_({ type: 'commitCredentialCapture', captureId }, sender)).toEqual({ ok: false, error: 'saveFailed' });
    vi.mocked(saveCloud).mockResolvedValueOnce({ basedOnRev: 'r2', merged: false, pendingUpload: false });
    expect(await handle_({ type: 'commitCredentialCapture', captureId }, sender)).toEqual({ ok: true });
    expect(ctx.vault.entriesForUrl('https://github.com').filter(entry => entry.username === 'cloud-retry-user')).toHaveLength(1);
  });

  test('rejects commit and dismissal from a different tab or bound origin', async () => {
    const { handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const { prompt } = await stageAndGetPrompt(handle_, { username: 'new-user', password: 'new-secret' });
    const captureId = (prompt as { ok: true; prompt: { captureId: string } }).prompt.captureId;
    expect(await handle_({ type: 'commitCredentialCapture', captureId }, contentSender('https://evil.test/', 7))).toEqual({ ok: false, error: 'forbidden' });
    expect(await handle_({ type: 'dismissCredentialCapture', captureId }, contentSender('https://github.com/account', 8))).toEqual({ ok: false, error: 'forbidden' });
  });
});

const quickPopupSender = { url: 'chrome-extension://quickkee/src/pages/popup/index.html' } as chrome.runtime.MessageSender;
const quickPanelSender = { url: 'chrome-extension://quickkee/src/pages/panel/index.html' } as chrome.runtime.MessageSender;
const quickOptionsSender = { url: 'chrome-extension://quickkee/src/pages/options/index.html' } as chrome.runtime.MessageSender;

function enrollRequest(overrides: Partial<Extract<import('../../shared/messages').Request, { type: 'enrollQuickUnlock' }>> = {}) {
  return {
    type: 'enrollQuickUnlock' as const,
    source: { kind: 'local' as const, label: 'vault.kdbx' },
    password: PW,
    keyFile: null,
    credentialId: quickRecord.credentialId,
    prfInput: quickRecord.prfInput,
    prfOutput: Array(32).fill(7) as number[],
    replaceExisting: false,
    ...overrides,
  };
}

describe('device quick unlock routing', () => {
  test.each([quickPopupSender, quickPanelSender, quickOptionsSender])('returns only safe enrollment metadata to an allowed extension page', async sender => {
    const { handle_ } = makeCtx();
    vi.mocked(loadQuickUnlockEnrollment).mockResolvedValue({ record: quickRecord, localHandle: fakeHandle() });
    const response = await handle_({ type: 'getQuickUnlockStatus' }, sender);
    expect(response).toEqual({
      ok: true,
      enrolled: true,
      corrupt: false,
      source: quickRecord.source,
      credentialId: quickRecord.credentialId,
      prfInput: quickRecord.prfInput,
      createdAt: quickRecord.createdAt,
      updatedAt: quickRecord.updatedAt,
    });
    expect(JSON.stringify(response)).not.toContain(quickRecord.ciphertext);
    expect(JSON.stringify(response)).not.toContain(quickRecord.salt);
  });

  test.each([
    contentSender(),
    { url: 'chrome-extension://evil/src/pages/popup/index.html' } as chrome.runtime.MessageSender,
    { url: 'chrome-extension://quickkee/src/pages/offscreen/index.html' } as chrome.runtime.MessageSender,
    {} as chrome.runtime.MessageSender,
  ])('denies status, enrollment, unlock, and disable to an unauthorized sender', async sender => {
    const { handle_ } = makeCtx();
    for (const request of [
      { type: 'getQuickUnlockStatus' as const },
      enrollRequest(),
      { type: 'quickUnlock' as const, credentialId: quickRecord.credentialId, prfOutput: Array(32).fill(1) },
      { type: 'disableQuickUnlock' as const },
    ]) expect(await handle_(request, sender)).toEqual({ ok: false, error: 'forbidden' });
  });

  test('reports a corrupt stored record without exposing it', async () => {
    const { handle_ } = makeCtx();
    vi.mocked(loadQuickUnlockEnrollment).mockRejectedValue(new Error('invalid record'));
    expect(await handle_({ type: 'getQuickUnlockStatus' }, quickPopupSender))
      .toEqual({ ok: true, enrolled: false, corrupt: true, source: null });
  });

  test('enrolls only an open vault whose active source matches', async () => {
    const { handle_ } = makeCtx();
    expect(await handle_(enrollRequest(), quickPopupSender)).toEqual({ ok: false, error: 'locked' });

    await unlockHappyPath(handle_);
    expect(await handle_(enrollRequest({ source: { kind: 'cloud', provider: 'dropbox', fileId: 'other', label: 'Other.kdbx' } }), quickPopupSender))
      .toEqual({ ok: false, error: 'sourceMismatch' });
    expect(await handle_(enrollRequest(), quickPopupSender)).toEqual({ ok: true });
    expect(wrapQuickUnlockMaterial).toHaveBeenCalledWith(expect.objectContaining({
      credentialId: quickRecord.credentialId,
      source: { kind: 'local', label: 'vault.kdbx' },
      material: { password: PW, keyFile: null },
    }));
    expect(saveQuickUnlockEnrollment).toHaveBeenCalledWith(quickRecord, expect.objectContaining({ name: 'vault.kdbx' }));
  });

  test('logs enrollment stages without unlock material or credential identifiers', async () => {
    const { handle_ } = makeCtx();
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      await unlockHappyPath(handle_);
      expect(await handle_(enrollRequest(), quickPopupSender)).toEqual({ ok: true });
      const logged = JSON.stringify([...info.mock.calls, ...warn.mock.calls]);
      expect(logged).toContain('background.enrollment-saved');
      expect(logged).not.toContain(PW);
      expect(logged).not.toContain(quickRecord.credentialId);
      expect(logged).not.toContain(JSON.stringify(Array(32).fill(7)));
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  test('requires explicit confirmation before replacing an enrollment', async () => {
    const { handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    vi.mocked(loadQuickUnlockEnrollment).mockResolvedValue({ record: quickRecord, localHandle: fakeHandle() });
    expect(await handle_(enrollRequest(), quickPanelSender))
      .toEqual({ ok: false, error: 'replacementConfirmationRequired' });
    expect(await handle_(enrollRequest({ replaceExisting: true }), quickPanelSender)).toEqual({ ok: true });
  });

  test('opens the enrolled local handle and maps permission, credential, and stale-material failures', async () => {
    const { handle_, ctx } = makeCtx();
    const enrolledHandle = fakeHandle('vault.kdbx');
    vi.mocked(loadQuickUnlockEnrollment).mockResolvedValue({ record: quickRecord, localHandle: enrolledHandle });
    vi.mocked(hasPermission).mockResolvedValue(false);
    const request = { type: 'quickUnlock' as const, credentialId: quickRecord.credentialId, prfOutput: Array(32).fill(3) };
    expect(await handle_(request, quickPopupSender)).toEqual({ ok: false, error: 'permissionRequired' });

    vi.mocked(hasPermission).mockResolvedValue(true);
    vi.mocked(readBytes).mockResolvedValue(fixture());
    vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS_STUB);
    expect(await handle_({ ...request, credentialId: 'wrong' }, quickPopupSender))
      .toEqual({ ok: false, error: 'unknownCredential' });
    vi.mocked(unwrapQuickUnlockMaterial).mockResolvedValueOnce({ password: 'wrong', keyFile: null });
    expect(await handle_(request, quickPopupSender)).toEqual({ ok: false, error: 'staleCredentials' });

    vi.mocked(unwrapQuickUnlockMaterial).mockResolvedValueOnce({ password: PW, keyFile: null });
    expect(await handle_(request, quickPopupSender)).toEqual({ ok: true });
    expect(ctx.getHandle()).toBe(enrolledHandle);
    expect(ctx.getCurrentSource()).toEqual({ kind: 'local', handleId: 'db' });
  });

  test.each(['dropbox', 'gdrive'] as const)('opens the enrolled %s source through the shared cloud path', async provider => {
    const { handle_, ctx } = makeCtx();
    const cloudRecord: QuickUnlockRecord = {
      ...quickRecord,
      source: { kind: 'cloud', provider, fileId: `${provider}-id`, label: `${provider}.kdbx` },
    };
    vi.mocked(loadQuickUnlockEnrollment).mockResolvedValue({ record: cloudRecord, localHandle: null });
    vi.mocked(openCloud).mockImplementationOnce(async (_source, deps) => {
      expect(deps.isCurrent?.()).toBe(true);
      return mockCloudCommit(_source, deps);
    });
    vi.mocked(loadSettings).mockResolvedValue(DEFAULT_SETTINGS_STUB);

    expect(await handle_({ type: 'quickUnlock', credentialId: cloudRecord.credentialId, prfOutput: Array(32).fill(3) }, quickPanelSender))
      .toEqual({ ok: true });
    expect(openCloud).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'cloud', provider, fileId: `${provider}-id` }),
      expect.anything(),
      PW,
      null,
    );
    expect(ctx.getCurrentSource()).toEqual(expect.objectContaining({ kind: 'cloud', provider, fileId: `${provider}-id` }));
    expect(ctx.vault.isOpen()).toBe(true);
  });

  test.each(['local', 'cloud'] as const)('quick unlock preserves a replacement session after delayed %s material', async kind => {
    const { ctx, handle_ } = makeCtx();
    const record: QuickUnlockRecord = kind === 'local' ? quickRecord : {
      ...quickRecord, source: { kind: 'cloud', provider: 'dropbox', fileId: 'A', label: 'A.kdbx' },
    };
    vi.mocked(loadQuickUnlockEnrollment).mockResolvedValue({ record, localHandle: kind === 'local' ? fakeHandle() : null });
    const gate = Promise.withResolvers<void>(); const started = Promise.withResolvers<void>();
    vi.mocked(unwrapQuickUnlockMaterial).mockImplementationOnce(async () => {
      started.resolve(); await gate.promise; return { password: PW, keyFile: null };
    });
    const work = handle_({ type: 'quickUnlock', credentialId: record.credentialId, prfOutput: Array(32).fill(3) }, quickPopupSender);
    try {
      await started.promise;
      ctx.doLock(); await ctx.vault.open(fixture(), PW, null);
      const source: CloudFileSource = { kind: 'cloud', provider: 'gdrive', fileId: 'B', basedOnRev: 'rB' };
      ctx.setCurrentSource(source);
      gate.resolve(); expect((await work).ok).toBe(false);
      expect(ctx.getCurrentSource()).toBe(source);
      expect(openCloud).not.toHaveBeenCalled(); expect(readBytes).not.toHaveBeenCalled();
    } finally { gate.resolve(); await Promise.allSettled([work]); }
  });

  test('requires cloud authorization before decrypting stored material', async () => {
    const { handle_, ctx } = makeCtx();
    const cloudRecord: QuickUnlockRecord = {
      ...quickRecord,
      source: { kind: 'cloud', provider: 'gdrive', fileId: 'drive-id', label: 'Drive.kdbx' },
    };
    vi.mocked(loadQuickUnlockEnrollment).mockResolvedValue({ record: cloudRecord, localHandle: null });
    ctx.cloudConnected = vi.fn(async () => false);
    expect(await handle_({ type: 'quickUnlock', credentialId: cloudRecord.credentialId, prfOutput: Array(32).fill(3) }, quickPanelSender))
      .toEqual({ ok: false, error: 'authRequired' });
    expect(unwrapQuickUnlockMaterial).not.toHaveBeenCalled();
  });

  test('maps tampered envelopes to a safe error and clears an enrollment only explicitly', async () => {
    const { handle_ } = makeCtx();
    vi.mocked(loadQuickUnlockEnrollment).mockResolvedValue({ record: quickRecord, localHandle: fakeHandle() });
    vi.mocked(unwrapQuickUnlockMaterial).mockRejectedValue(new Error('operation failed'));
    expect(await handle_({ type: 'quickUnlock', credentialId: quickRecord.credentialId, prfOutput: Array(32).fill(3) }, quickPopupSender))
      .toEqual({ ok: false, error: 'corruptEnrollment' });
    expect(clearQuickUnlockEnrollment).not.toHaveBeenCalled();
    expect(await handle_({ type: 'disableQuickUnlock' }, quickOptionsSender)).toEqual({ ok: true });
    expect(clearQuickUnlockEnrollment).toHaveBeenCalledOnce();
  });

  test('normal lock preserves enrollment', async () => {
    const { handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    expect(await handle_({ type: 'lock' })).toEqual({ ok: true });
    expect(clearQuickUnlockEnrollment).not.toHaveBeenCalled();
  });

  test('cloud disconnect requires confirmation and removes a matching enrollment atomically', async () => {
    const { handle_ } = makeCtx();
    (chromeMock as typeof chromeMock & { storage: { local: { remove: ReturnType<typeof vi.fn> } } }).storage = {
      local: { remove: vi.fn() },
    };
    const cloudRecord: QuickUnlockRecord = {
      ...quickRecord,
      source: { kind: 'cloud', provider: 'dropbox', fileId: 'dbx', label: 'Cloud.kdbx' },
    };
    vi.mocked(loadQuickUnlockEnrollment).mockResolvedValue({ record: cloudRecord, localHandle: null });
    expect(await handle_({ type: 'disconnectCloud', provider: 'dropbox', removeQuickUnlock: true }, contentSender()))
      .toEqual({ ok: false, error: 'forbidden' });
    expect(await handle_({ type: 'disconnectCloud', provider: 'dropbox' }, quickOptionsSender))
      .toEqual({ ok: false, error: 'quickUnlockConfirmationRequired' });
    expect(await handle_({ type: 'disconnectCloud', provider: 'dropbox', removeQuickUnlock: true }, quickOptionsSender))
      .toEqual({ ok: true });
    expect(clearQuickUnlockEnrollment).toHaveBeenCalledOnce();
  });
});


/** Run the actual queued cloud implementation and committed IDB adapter through the router. */
async function realCloudRoute(fileId: string, pending = false, cached = false) {
  const realSync = await vi.importActual<typeof import('../../background/sync')>('../../background/sync');
  const realCache = await vi.importActual<typeof import('../../background/cache')>('../../background/cache');
  vi.mocked(getCache).mockImplementation(realCache.getCache);
  vi.mocked(putCache).mockImplementation(realCache.putCache);
  const provider = new FakeCloudProvider(); provider.setFile(fileId, 'candidate.kdbx', fixture(), 'r2');
  if (pending || cached) await realCache.putCache(cacheKey('dropbox', fileId), {
    bytes: fixture(), basedOnRev: pending ? 'r1' : 'r2', pendingUpload: pending, lastSyncedAt: 0,
  });
  vi.mocked(openCloud).mockImplementationOnce((source, deps, password, keyFile) =>
    realSync.openCloud(source, { ...deps, provider }, password, keyFile));
  return provider;
}

function observedOpenState(ctx: SwContext) {
  return { source: ctx.getCurrentSource(), handle: ctx.getHandle(), generation: ctx.vault.lifecycleGeneration,
    version: ctx.vault.mutationVersion, locked: !ctx.vault.isOpen(), dirty: ctx.vault.dirty,
    tree: ctx.vault.isOpen() ? ctx.vault.getTree() : null, timer: ctx.autolock['timer'] };
}

function cloudRequest(fileId: string) {
  return { type: 'openRemote' as const, provider: 'dropbox' as const, fileId, fileName: 'candidate.kdbx', password: PW, keyFile: null };
}

describe.each(['locked', 'dirty replacement'] as const)('atomic router cloud open from %s', initial => {
  test.each(['cached decrypt', 'remote decrypt', 'merge', 'serialize', 'cache abort', 'settings'] as const)(
    '%s failure preserves entries, source, handle, generation, status and timer', async phase => {
      const { ctx, handle_ } = makeCtx();
      if (initial === 'dirty replacement') {
        await unlockHappyPath(handle_);
        ctx.vault.updateEntry(ctx.vault.entriesForUrl('https://github.com')[0].id, { UserName: 'old dirty' });
      }
      const fileId = `router-atomic-${initial}-${phase}`;
      await realCloudRoute(fileId, phase === 'merge' || phase === 'serialize', phase === 'cached decrypt');
      const before = observedOpenState(ctx);
      const arm = vi.spyOn(ctx.autolock, 'arm'); const disarm = vi.spyOn(ctx.autolock, 'disarm');
      const states: ReturnType<typeof observedOpenState>[] = [];
      ctx.publishStatus = () => { states.push(observedOpenState(ctx)); };
      const gate = Promise.withResolvers<void>(); const started = Promise.withResolvers<void>();
      const failure = new Error(`failed ${phase}`);
      const hold = phase === 'settings' ? vi.mocked(loadSettings).mockImplementationOnce(async () => {
        started.resolve(); await gate.promise; throw failure;
      }) : phase.includes('decrypt') ? vi.spyOn(kdbxweb.Kdbx, 'load').mockImplementationOnce(async () => {
        started.resolve(); await gate.promise; throw failure;
      }) : phase === 'merge' ? vi.spyOn(Vault.prototype, 'mergeRemote').mockImplementationOnce(async () => {
        started.resolve(); await gate.promise; throw failure;
      }) : phase === 'serialize' ? vi.spyOn(Vault.prototype, 'serialize').mockImplementationOnce(async () => {
        started.resolve(); await gate.promise; throw failure;
      }) : (() => {
        const put = IDBObjectStore.prototype.put;
        return vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore, value, key) {
          const request = put.call(this, value, key);
          request.addEventListener('success', () => { this.transaction.abort(); started.resolve(); }); return request;
        });
      })();
      const opening = handle_(cloudRequest(fileId));
      try {
        await started.promise; expect(observedOpenState(ctx)).toEqual(before);
        gate.resolve(); expect((await opening).ok).toBe(false);
        expect(observedOpenState(ctx)).toEqual(before);
        expect(ctx.getCurrentSource()).toBe(before.source); expect(ctx.getHandle()).toBe(before.handle);
        expect(arm).not.toHaveBeenCalled(); expect(disarm).not.toHaveBeenCalled();
        expect(states.length).toBeGreaterThan(0); for (const state of states) expect(state).toEqual(before);
      } finally {
        gate.resolve(); await Promise.allSettled([opening]);
        if (phase !== 'settings') hold.mockRestore();
        arm.mockRestore(); disarm.mockRestore(); ctx.autolock.disarm();
      }
    },
  );

  test('publishes adopted source, committed revision and armed timer together after IDB completion', async () => {
    const { ctx, handle_ } = makeCtx();
    if (initial === 'dirty replacement') {
      await unlockHappyPath(handle_);
      ctx.vault.updateEntry(ctx.vault.entriesForUrl('https://github.com')[0].id, { UserName: 'old dirty' });
    }
    const fileId = `router-success-${initial}`;
    await realCloudRoute(fileId, true);
    const liveVault = ctx.vault;
    const before = observedOpenState(ctx); const arm = vi.spyOn(ctx.autolock, 'arm');
    const states: ReturnType<typeof observedOpenState>[] = [];
    let committed = false;
    ctx.publishStatus = () => {
      expect(committed).toBe(true); expect(arm).toHaveBeenCalledExactlyOnceWith(8);
      states.push(observedOpenState(ctx));
    };
    const put = IDBObjectStore.prototype.put;
    const intercept = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore, value, key) {
      const request = put.call(this, value, key);
      request.addEventListener('success', () => { expect(observedOpenState(ctx)).toEqual(before); });
      this.transaction.addEventListener('complete', () => { committed = true; }); return request;
    });
    try {
      expect(await handle_(cloudRequest(fileId))).toEqual({ ok: true, merged: true });
      expect(states.length).toBeGreaterThan(0);
      for (const state of states) {
        expect(state).toMatchObject({ locked: false, generation: before.generation + 1, dirty: false, handle: null,
          source: { kind: 'cloud', provider: 'dropbox', fileId, basedOnRev: 'r2' } });
        expect(state.timer).not.toBeNull(); expect(state.timer).not.toBe(before.timer);
      }
      expect(ctx.vault).toBe(liveVault); expect((await getCache(cacheKey('dropbox', fileId)))?.pendingUpload).toBe(true);
    } finally { intercept.mockRestore(); arm.mockRestore(); ctx.autolock.disarm(); }
  });
});

describe.each(['settings', 'cache commit'] as const)('router cloud preparation at %s', phase => {
  test.each(['lock', 'new open', 'source replacement', 'handle replacement', 'edit'] as const)(
    '%s invalidates the candidate without modifying intervening state or timer', async action => {
      const { ctx, handle_ } = makeCtx(); await unlockHappyPath(handle_);
      const id = ctx.vault.entriesForUrl('https://github.com')[0].id;
      ctx.vault.updateEntry(id, { UserName: 'old dirty' });
      const replacement = await ctx.vault.prepareOpen(fixture(), PW, null);
      const fileId = `router-cancel-${phase}-${action}`; await realCloudRoute(fileId);
      const gate = Promise.withResolvers<void>(); const started = Promise.withResolvers<void>();
      let after: ReturnType<typeof observedOpenState>;
      const intervene = () => {
        if (action === 'lock') ctx.doLock();
        else if (action === 'new open') {
          ctx.vault.adoptPrepared(replacement);
          ctx.setCurrentSource({ kind: 'cloud', provider: 'gdrive', fileId: 'new', basedOnRev: 'new-rev' }); ctx.setHandle(null);
          ctx.vault.updateEntry(id, { UserName: 'new session edit' }); ctx.autolock.arm(3);
        } else if (action === 'source replacement') ctx.setCurrentSource({ kind: 'cloud', provider: 'gdrive', fileId: 'other', basedOnRev: 'other-rev' });
        else if (action === 'handle replacement') ctx.setHandle(fakeHandle('other.kdbx'));
        else ctx.vault.updateEntry(id, { UserName: 'edit during preparation' });
        after = observedOpenState(ctx);
      };
      const states: ReturnType<typeof observedOpenState>[] = [];
      ctx.publishStatus = () => { states.push(observedOpenState(ctx)); };
      const hold = phase === 'settings' ? vi.mocked(loadSettings).mockImplementationOnce(async () => {
        started.resolve(); await gate.promise; return DEFAULT_SETTINGS_STUB;
      }) : (() => {
        const put = IDBObjectStore.prototype.put;
        return vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (this: IDBObjectStore, value, key) {
          const request = put.call(this, value, key);
          request.addEventListener('success', () => { intervene(); started.resolve(); }); return request;
        });
      })();
      const opening = handle_(cloudRequest(fileId));
      try {
        await started.promise; if (phase === 'settings') intervene();
        gate.resolve(); expect(await opening).toEqual({ ok: false, error: 'openFailed: staleSession' });
        expect(observedOpenState(ctx)).toEqual(after!);
        for (const state of states) expect(state).toEqual(after!);
      } finally {
        gate.resolve(); await Promise.allSettled([opening]); if (phase !== 'settings') hold.mockRestore();
        replacement.discard(); ctx.autolock.disarm();
      }
    },
  );
});

test.each(['unlock', 'quick local', 'quick cloud'] as const)('%s publishes status only after matching source and timer are installed', async route => {
  const { ctx, handle_ } = makeCtx();
  vi.mocked(loadHandle).mockResolvedValue(fakeHandle()); vi.mocked(ensurePermission).mockResolvedValue(true);
  vi.mocked(readBytes).mockResolvedValue(fixture());
  vi.mocked(loadQuickUnlockEnrollment).mockResolvedValue({ record: route === 'quick cloud'
    ? { ...quickRecord, source: { kind: 'cloud', provider: 'dropbox', fileId: 'quick-atomic', label: 'cloud.kdbx' } }
    : quickRecord, localHandle: fakeHandle() });
  if (route === 'quick cloud') await realCloudRoute('quick-atomic');
  const arm = vi.spyOn(ctx.autolock, 'arm'); const states: ReturnType<typeof observedOpenState>[] = [];
  ctx.publishStatus = () => { expect(arm).toHaveBeenCalledExactlyOnceWith(8); states.push(observedOpenState(ctx)); };
  try {
    const result = route === 'unlock' ? await handle_({ type: 'unlock', password: PW, keyFile: null })
      : await handle_({ type: 'quickUnlock', credentialId: quickRecord.credentialId, prfOutput: Array(32).fill(3) }, quickPanelSender);
    expect(result).toEqual({ ok: true }); expect(states.length).toBeGreaterThan(0);
    for (const state of states) {
      expect(state.locked).toBe(false); expect(state.timer).not.toBeNull();
      expect(state.source?.kind).toBe(route === 'quick cloud' ? 'cloud' : 'local');
      if (route === 'quick cloud') expect(state.handle).toBeNull(); else expect(state.handle?.name).toBe('vault.kdbx');
    }
  } finally { arm.mockRestore(); ctx.autolock.disarm(); }
});

test.each(['throw', 'reject'] as const)('optional icon refresh %s cannot fail a committed cloud open', async failure => {
  const { ctx, handle_ } = makeCtx(); await realCloudRoute(`refresh-${failure}`);
  vi.mocked(ctx.refreshAllIcons).mockImplementationOnce(() => {
    if (failure === 'throw') throw new Error('icon refresh failed');
    return Promise.reject(new Error('icon refresh failed'));
  });
  try {
    expect(await handle_(cloudRequest(`refresh-${failure}`))).toEqual({ ok: true });
    expect(ctx.vault.isOpen()).toBe(true); expect(ctx.getCurrentSource()).toMatchObject({ fileId: `refresh-${failure}`, basedOnRev: 'r2' });
    expect(ctx.autolock['timer']).not.toBeNull();
  } finally { ctx.autolock.disarm(); }
});

test.each([undefined, null, Date.UTC(2032, 5, 15, 12, 34, 56)])(
  'createEntry forwards optional expiry %s after TOTP', async expires => {
    const { ctx, handle_ } = makeCtx();
    await unlockHappyPath(handle_);
    const create = vi.spyOn(ctx.vault, 'createEntry');
    const config = { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1' as const, digits: 6, period: 30 };
    const groupId = ctx.vault.getTree().groupId; const fields = { Title: 'Expiry' };
    try {
      const response = await handle_({ type: 'createEntry', groupId, fields, totp: config,
        ...(expires === undefined ? {} : { expires }) });
      expect(response).toMatchObject({ ok: true, entryId: expect.any(String) });
      expect(create).toHaveBeenCalledExactlyOnceWith(groupId, fields, config, expires);
    } finally { create.mockRestore(); ctx.autolock.disarm(); }
  },
);

test('new card expiry reaches autofill after saving and reopening KDBX', async () => {
  const { ctx, handle_ } = makeCtx();
  await unlockHappyPath(handle_);
  const expires = Date.UTC(2032, 6, 20, 12, 34, 56);
  try {
    const response = await handle_({ type: 'createEntry', groupId: ctx.vault.getTree().groupId, expires,
      fields: { Title: 'New card', URL: 'https://github.com', UserName: '4111111111111111', Password: '123',
        [CARD_FLAG_KEY]: '1', [CARDHOLDER_NAME_KEY]: 'Test Holder' } });
    expect(response).toMatchObject({ ok: true, entryId: expect.any(String) });
    const entryId = (response as { entryId: string }).entryId;
    const bytes = await ctx.vault.serialize();
    ctx.vault.lock();
    await ctx.vault.open(bytes, PW, null);
    chromeMock.tabs.get.mockResolvedValue({ url: 'https://github.com/login' });
    expect(await handle_({ type: 'fillRequest', entryId, tabId: 7 }, popupFillSender)).toEqual({ ok: true });
    expect(chromeMock.tabs.sendMessage).toHaveBeenCalledExactlyOnceWith(7, {
      type: 'fillCard', number: '4111111111111111', cvv: '123', cardholderName: 'Test Holder', expires,
    }, { documentId: 'document-0' });
  } finally { ctx.autolock.disarm(); }
});

test('invalid creation expiry propagates failure without changing the vault', async () => {
  const { ctx, handle_ } = makeCtx();
  await unlockHappyPath(handle_);
  const tree = ctx.vault.getTree(); const version = ctx.vault.mutationVersion;
  try {
    await expect(handle_({ type: 'createEntry', groupId: tree.groupId, fields: { Title: 'Invalid' },
      expires: 8_640_000_000_000_001 })).rejects.toThrow('invalid expiry');
    expect(ctx.vault.getTree()).toEqual(tree);
    expect(ctx.vault.mutationVersion).toBe(version);
    expect(ctx.vault.dirty).toBe(false);
  } finally { ctx.autolock.disarm(); }
});

describe('getSyncStatus reads sync metadata only', () => {
  test.each(['current', 'legacy'] as const)('%s cache record', async shape => {
    const realCache = await vi.importActual<typeof import('../../background/cache')>('../../background/cache');
    vi.mocked(getCache).mockImplementation(realCache.getCache);
    vi.mocked(getCacheMeta).mockImplementation(realCache.getCacheMeta);
    const fileId = `status-${shape}`; const key = cacheKey('dropbox', fileId);
    const record = { bytes: new ArrayBuffer(8), basedOnRev: 'r1', lastSyncedAt: 42, pendingUpload: true };
    if (shape === 'current') await realCache.putCache(key, record);
    else await tx('cache', 'readwrite', s => s.put(record, key));
    const { ctx, handle_ } = makeCtx();
    ctx.setCurrentSource({ kind: 'cloud', provider: 'dropbox', fileId, basedOnRev: 'r1' });
    const expected = { ok: true, source: 'cloud', provider: 'dropbox', pendingUpload: true, online: true, lastSyncedAt: 42 };
    const get = vi.spyOn(IDBObjectStore.prototype, 'get');
    try {
      expect(await handle_({ type: 'getSyncStatus' })).toStrictEqual(expected);
      // A legacy record costs one blob read to migrate; after that, as for a current one, none.
      if (shape === 'current') expect(get.mock.calls.map(call => call[0])).not.toContain(key);
      get.mockClear();
      expect(await handle_({ type: 'getSyncStatus' })).toStrictEqual(expected);
      expect(get).toHaveBeenCalled();
      expect(get.mock.calls.map(call => call[0])).not.toContain(key);
    } finally { get.mockRestore(); }
  });
});
