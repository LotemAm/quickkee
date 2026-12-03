// @vitest-environment node
// createDatabase with cloud destinations: the database and key file go to the
// provider, and only a successful open updates the remembered selection.
import 'fake-indexeddb/auto';
import { vi, beforeEach, describe } from 'vitest';
import { Vault } from '../../background/vault';
import { AutoLock } from '../../background/autolock';
import { FakeCloudProvider } from '../../background/sources/fakeCloudProvider';
import { CredentialCaptureStore } from '../../background/credentialCaptureStore';
import { makeRouter, type SwContext } from './router';
import type { DbSource } from '../../shared/dbSource';

vi.mock('../../background/fileHandle', () => ({
  loadHandle: vi.fn(),
  ensurePermission: vi.fn(),
  hasPermission: vi.fn(),
  readBytes: vi.fn(),
  writeBytes: vi.fn(),
  loadStagedHandle: vi.fn(),
  saveHandle: vi.fn(),
  saveKeyHandle: vi.fn(),
  clearKeyHandle: vi.fn(),
  clearStagedHandles: vi.fn(),
  saveLastCloud: vi.fn(),
  clearLastCloud: vi.fn(),
}));
vi.mock('../../shared/settings', () => ({
  loadSettings: vi.fn(async () => ({ autoCloseHours: 8 })),
}));
vi.mock('./cloudRouting', () => ({ providerFor: vi.fn(), __hasOverride: () => false }));
vi.mock('../../background/sync', () => ({ openCloud: vi.fn(), saveCloud: vi.fn() }));

import { saveHandle, clearKeyHandle, clearStagedHandles, saveLastCloud, writeBytes } from '../../background/fileHandle';
import { providerFor } from './cloudRouting';
import { openCloud } from '../../background/sync';

const NEW_PW = 'new vault password';
let provider: FakeCloudProvider;

function makeCtx() {
  let handle: FileSystemFileHandle | null = null;
  let currentSource: DbSource | null = null;
  const vault = new Vault();
  const credentialCaptures = new CredentialCaptureStore({ storage: null, randomId: () => 'capture' });
  const autolock = new AutoLock(() => vault.lock());
  const ctx: SwContext = {
    vault,
    credentialCaptures,
    autolock,
    getHandle: () => handle,
    setHandle: h => { handle = h; },
    getCurrentSource: () => currentSource,
    setCurrentSource: s => { currentSource = s; },
    doLock: vi.fn(() => { vault.lock(); handle = null; currentSource = null; autolock.disarm(); }),
    refreshAllIcons: vi.fn(),
    online: vi.fn(() => true),
    cloudConnected: vi.fn(async () => true),
    persistPendingClipboardHash: vi.fn(async () => {}),
  };
  return { ctx, handle_: makeRouter(ctx) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('chrome', { runtime: { id: 'quickkee' } });
  provider = new FakeCloudProvider('dropbox');
  vi.spyOn(provider, 'createFile');
  vi.mocked(providerFor).mockReturnValue(provider);
  // Open what the provider actually received, the way sync.openCloud would.
  vi.mocked(openCloud).mockImplementation(async (source, deps, password, keyFile) => {
    const { bytes, rev } = await provider.download(source.fileId);
    const prepared = await deps.vault.prepareOpen(bytes, password, keyFile);
    try {
      const adopt = () => { const session = deps.vault.adoptPrepared(prepared); source.basedOnRev = rev; return session; };
      const session = deps.commitOpen ? deps.commitOpen(adopt) : adopt();
      deps.onOpened?.(session);
      return { basedOnRev: rev, merged: false, offline: false };
    } finally { prepared.discard(); }
  });
});

describe('createDatabase to a cloud destination', () => {
  test('opens the uploaded database and remembers it as the last cloud file', async () => {
    const { ctx, handle_ } = makeCtx();

    expect(await handle_({
      type: 'createDatabase', destination: { kind: 'cloud', provider: 'dropbox', fileName: 'New.kdbx' }, password: NEW_PW,
    })).toEqual({ ok: true });

    const created = await vi.mocked(provider.createFile).mock.results[0].value;
    expect(ctx.vault.isOpen()).toBe(true);
    expect(saveLastCloud).toHaveBeenCalledWith({ provider: 'dropbox', fileId: created.fileId, fileName: 'New.kdbx' });
    expect(saveHandle).not.toHaveBeenCalled();
    expect(writeBytes).not.toHaveBeenCalled();
    expect(clearKeyHandle).toHaveBeenCalled();
    expect(clearStagedHandles).toHaveBeenCalled();
    ctx.autolock.disarm();
  }, 30_000);

  test('uploads the key file before the database', async () => {
    const { ctx, handle_ } = makeCtx();

    expect(await handle_({
      type: 'createDatabase',
      destination: { kind: 'cloud', provider: 'dropbox', fileName: 'New.kdbx' },
      keyDestination: { kind: 'cloud', provider: 'dropbox', fileName: 'New.key' },
      password: NEW_PW,
    })).toEqual({ ok: true });

    expect(vi.mocked(provider.createFile).mock.calls.map(([name]) => name)).toEqual(['New.key', 'New.kdbx']);
    expect(ctx.vault.isOpen()).toBe(true);
    expect(clearKeyHandle).toHaveBeenCalled();
    ctx.autolock.disarm();
  }, 30_000);
});
