import 'fake-indexeddb/auto';
import { vi } from 'vitest';
import { cacheKey, getCache, getCacheMeta, putCache, putCacheMeta, deleteCache, type CacheRecord } from './cache';
import { tx } from './idb';

const rec: CacheRecord = {
  bytes: new Uint8Array([1, 2, 3]).buffer,
  basedOnRev: 'rev-1',
  lastSyncedAt: 1000,
  pendingUpload: false,
};

test('cacheKey composes provider and fileId', () => {
  expect(cacheKey('dropbox', 'abc')).toBe('dropbox:abc');
});

test('missing key returns null', async () => {
  expect(await getCache('dropbox:none')).toBeNull();
});

test('put then get round-trips the record', async () => {
  const k = cacheKey('gdrive', 'file1');
  await putCache(k, rec);
  const got = await getCache(k);
  expect(got?.basedOnRev).toBe('rev-1');
  expect(got?.pendingUpload).toBe(false);
  expect(new Uint8Array(got!.bytes)).toEqual(new Uint8Array([1, 2, 3]));
});

test('delete removes the record', async () => {
  const k = cacheKey('gdrive', 'file2');
  await putCache(k, rec);
  await deleteCache(k);
  expect(await getCache(k)).toBeNull();
});

// Two records per vault: the blob under `key`, the sync metadata under `meta\0key`.
const metaKey = (k: string) => `meta\u0000${k}`;
const meta = { basedOnRev: 'rev-1', lastSyncedAt: 1000, pendingUpload: false };
const rawGet = <T = Record<string, unknown>>(k: string) => tx<T | undefined>('cache', 'readonly', s => s.get(k));
const bytesOf = (b: ArrayBuffer) => Array.from(new Uint8Array(b));
/** The single-record shape written by installs that predate the metadata record. */
const seedLegacy = (k: string, over: Partial<CacheRecord> = {}) => tx('cache', 'readwrite', s => s.put(
  { bytes: new Uint8Array([7, 8, 9]).buffer, basedOnRev: 'r9', lastSyncedAt: 5, pendingUpload: true, ...over }, k));

afterEach(() => { vi.restoreAllMocks(); });

test('meta read never touches the blob', async () => {
  const k = cacheKey('dropbox', 'meta-only-read');
  await putCache(k, rec);
  const get = vi.spyOn(IDBObjectStore.prototype, 'get');
  expect(await getCacheMeta(k)).toEqual(meta);
  expect(get.mock.calls.map(c => c[0])).toEqual([metaKey(k)]);
});

test('putCacheMeta leaves the bytes alone', async () => {
  const k = cacheKey('dropbox', 'meta-only-write');
  await putCache(k, rec);
  const put = vi.spyOn(IDBObjectStore.prototype, 'put');
  await putCacheMeta(k, { ...meta, pendingUpload: true });
  expect(put).toHaveBeenCalledTimes(1);
  expect(put.mock.calls[0][0]).not.toHaveProperty('bytes');
  const got = (await getCache(k))!;
  expect(got.pendingUpload).toBe(true);
  expect(bytesOf(got.bytes)).toEqual([1, 2, 3]);
});

test('putCache writes both records in one transaction and an abort rolls both back', async () => {
  const k = cacheKey('dropbox', 'atomic');
  await putCache(k, rec);
  const original = IDBObjectStore.prototype.put;
  const transactions: IDBTransaction[] = [];
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
    const request = original.call(this, value, key);
    transactions.push(this.transaction);
    if (transactions.length === 1) request.addEventListener('success', () => this.transaction.abort());
    return request;
  });
  await expect(putCache(k, { bytes: new Uint8Array([4]).buffer, basedOnRev: 'rev-2', lastSyncedAt: 2000, pendingUpload: true }))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(transactions).toHaveLength(2);
  expect(transactions[1]).toBe(transactions[0]);
  vi.restoreAllMocks();
  const got = (await getCache(k))!;
  expect(got).toMatchObject(meta);
  expect(bytesOf(got.bytes)).toEqual([1, 2, 3]);
});

test('a legacy record is read as is and migrated to a metadata record', async () => {
  const k = cacheKey('dropbox', 'legacy');
  const legacyMeta = { basedOnRev: 'r9', lastSyncedAt: 5, pendingUpload: true };
  await seedLegacy(k);
  const before = (await getCache(k))!;
  expect(before).toMatchObject(legacyMeta);
  expect(bytesOf(before.bytes)).toEqual([7, 8, 9]);
  expect(await rawGet(metaKey(k))).toBeUndefined();

  expect(await getCacheMeta(k)).toEqual(legacyMeta);
  expect(await rawGet(metaKey(k))).toEqual(legacyMeta);
  const get = vi.spyOn(IDBObjectStore.prototype, 'get');
  expect(await getCacheMeta(k)).toEqual(legacyMeta);
  expect(get.mock.calls.map(c => c[0])).toEqual([metaKey(k)]);
  get.mockRestore();

  // The metadata record now wins over the stale legacy field.
  await putCacheMeta(k, { ...legacyMeta, pendingUpload: false });
  const after = (await getCache(k))!;
  expect(after.pendingUpload).toBe(false);
  expect(bytesOf(after.bytes)).toEqual([7, 8, 9]);

  await putCache(k, rec);
  const blob = (await rawGet<{ v: number; bytes: ArrayBuffer }>(k))!;
  expect(Object.keys(blob).sort()).toEqual(['bytes', 'v']);
  expect(blob.v).toBe(2);
  expect(bytesOf(blob.bytes)).toEqual([1, 2, 3]);
});

test('migration never overwrites metadata saved while it was reading the legacy record', async () => {
  const k = cacheKey('dropbox', 'migration-race');
  await seedLegacy(k, { pendingUpload: false });
  const original = IDBObjectStore.prototype.get;
  let saving: Promise<void> | undefined;
  vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, query) {
    const request = original.call(this, query);
    if (query === k) request.addEventListener('success', () => {
      saving ??= putCache(k, { ...rec, basedOnRev: 'r10', pendingUpload: true });
    });
    return request;
  });
  await getCacheMeta(k);
  expect(saving).toBeDefined();
  await saving;
  vi.restoreAllMocks();
  expect(await getCacheMeta(k)).toMatchObject({ basedOnRev: 'r10', pendingUpload: true });
});

test('a blob without any metadata is not a cache record', async () => {
  const k = cacheKey('dropbox', 'orphan-blob');
  await tx('cache', 'readwrite', s => s.put({ v: 2, bytes: new ArrayBuffer(1) }, k));
  expect(await getCache(k)).toBeNull();
  expect(await getCacheMeta(k)).toBeNull();
  expect(await rawGet(metaKey(k))).toBeUndefined();
});

test('deleteCache removes both records', async () => {
  const k = cacheKey('dropbox', 'delete-both');
  await putCache(k, rec);
  expect(await rawGet(metaKey(k))).toBeDefined();
  await deleteCache(k);
  expect(await rawGet(k)).toBeUndefined();
  expect(await rawGet(metaKey(k))).toBeUndefined();
  expect(await getCacheMeta(k)).toBeNull();
  expect(await getCache(k)).toBeNull();
});
