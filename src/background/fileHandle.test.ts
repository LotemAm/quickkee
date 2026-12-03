import 'fake-indexeddb/auto';
import {
  saveHandle, loadHandle, clearHandle, saveKeyHandle, loadKeyHandle, clearKeyHandle,
  saveStagedHandle, loadStagedHandle, clearStagedHandles,
} from './fileHandle';

const fakeHandle = { name: 'db.kdbx', kind: 'file' } as unknown as FileSystemFileHandle;
const named = (name: string) => ({ name, kind: 'file' }) as unknown as FileSystemFileHandle;

test('round-trips a handle through IndexedDB', async () => {
  await saveHandle(fakeHandle);
  const got = await loadHandle();
  expect(got?.name).toBe('db.kdbx');
});
test('clear removes it', async () => {
  await saveHandle(fakeHandle); await clearHandle();
  expect(await loadHandle()).toBeNull();
});

describe('staged create-flow handles', () => {
  afterEach(async () => { await clearStagedHandles(); await clearHandle(); await clearKeyHandle(); });

  test('staged db and keyfile round-trip independently', async () => {
    await saveStagedHandle('db', named('new.kdbx'));
    expect((await loadStagedHandle('db'))?.name).toBe('new.kdbx');
    expect(await loadStagedHandle('keyfile')).toBeNull();
    await saveStagedHandle('keyfile', named('new.key'));
    expect((await loadStagedHandle('db'))?.name).toBe('new.kdbx');
    expect((await loadStagedHandle('keyfile'))?.name).toBe('new.key');
  });

  test('staging does not change the live db or key-file selection', async () => {
    await saveHandle(named('existing.kdbx'));
    await saveKeyHandle(named('existing.key'));
    await saveStagedHandle('db', named('new.kdbx'));
    await saveStagedHandle('keyfile', named('new.key'));
    expect((await loadHandle())?.name).toBe('existing.kdbx');
    expect((await loadKeyHandle())?.name).toBe('existing.key');
  });

  test('clearStagedHandles empties both staging keys', async () => {
    await saveStagedHandle('db', named('new.kdbx'));
    await saveStagedHandle('keyfile', named('new.key'));
    await clearStagedHandles();
    expect(await loadStagedHandle('db')).toBeNull();
    expect(await loadStagedHandle('keyfile')).toBeNull();
  });
});
