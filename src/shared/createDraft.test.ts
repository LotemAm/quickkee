import { clearAllDrafts, clearDraft, DRAFT_TTL_MS, loadDraft, saveDraft, type CreateDraft } from './createDraft';
import type { PwGenOpts } from './pwgen';

const opts: PwGenOpts = { length: 20, lower: true, upper: true, digits: true, symbols: true };

function draft(url: string, overrides: Partial<CreateDraft> = {}): CreateDraft {
  return {
    url,
    title: 'Example',
    username: 'alice',
    password: 'secret-password',
    groupId: 'group-1',
    entryUrl: url,
    opts,
    savedAt: 0,
    ...overrides,
  };
}

const keyFor = (url: string) => `createDraft:${url}`;
const stored = () => chrome.storage.session.get(null);

beforeEach(() => {
  vi.useRealTimers();
  const store: Record<string, unknown> = {};
  (globalThis as unknown as { chrome: unknown }).chrome = { storage: { session: {
    get: (k: string | string[] | null) => Promise.resolve(k === null ? { ...store }
      : Object.fromEntries([k].flat().filter(key => key in store).map(key => [key, store[key]]))),
    set: (o: Record<string, unknown>) => { Object.assign(store, o); return Promise.resolve(); },
    remove: (k: string | string[]) => { for (const key of [k].flat()) delete store[key]; return Promise.resolve(); },
    getKeys: () => Promise.resolve(Object.keys(store)) } } };
});

const withoutGetKeys = () => {
  delete (chrome.storage.session as Partial<chrome.storage.StorageArea>).getKeys;
};

test('save then load round-trips the draft', async () => {
  const input = draft('https://example.com', { savedAt: 123 });

  await saveDraft(input);

  const loaded = await loadDraft(input.url);
  expect(loaded).toMatchObject({ ...input, savedAt: expect.any(Number) });
  expect(loaded?.savedAt).not.toBe(123);
});

test('two different urls are stored independently', async () => {
  const first = draft('https://a.example', { title: 'A', username: 'alice' });
  const second = draft('https://b.example', { title: 'B', username: 'bob' });

  await saveDraft(first);
  await saveDraft(second);

  expect(await loadDraft(first.url)).toMatchObject({ url: first.url, title: 'A', username: 'alice' });
  expect(await loadDraft(second.url)).toMatchObject({ url: second.url, title: 'B', username: 'bob' });
});

test('loadDraft for an unknown url returns null', async () => {
  await saveDraft(draft('https://known.example'));

  expect(await loadDraft('https://unknown.example')).toBeNull();
});

test('expired draft returns null and is removed by the sweep that the next loadDraft triggers', async () => {
  const oldUrl = 'https://old.example';
  const freshUrl = 'https://fresh.example';
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  await saveDraft(draft(oldUrl));
  vi.setSystemTime(1_000 + DRAFT_TTL_MS + 1);
  await saveDraft(draft(freshUrl));
  await chrome.storage.session.set({ qkClipHash: 'unrelated' });

  expect(await loadDraft(oldUrl)).toBeNull();

  await vi.waitFor(async () => expect(await stored()).not.toHaveProperty([keyFor(oldUrl)]));
  expect(Object.keys(await stored()).sort()).toEqual([keyFor(freshUrl), 'qkClipHash']);
});

test('the sweep never reads the whole session area when getKeys is unavailable', async () => {
  withoutGetKeys();
  const get = vi.spyOn(chrome.storage.session, 'get');

  expect(await loadDraft('https://example.test')).toBeNull();
  await Promise.resolve();

  expect(get.mock.calls).toEqual([[keyFor('https://example.test')]]);
});

test('saveDraft makes one write and no reads', async () => {
  const get = vi.spyOn(chrome.storage.session, 'get');
  const getKeys = vi.spyOn(chrome.storage.session, 'getKeys');
  const set = vi.spyOn(chrome.storage.session, 'set');

  await saveDraft(draft('https://example.test'));

  expect(set).toHaveBeenCalledOnce();
  expect(get).not.toHaveBeenCalled();
  expect(getKeys).not.toHaveBeenCalled();
});

test('saves for different urls write different keys without clobbering each other', async () => {
  const set = vi.spyOn(chrome.storage.session, 'set');

  await saveDraft(draft('https://a.example', { title: 'A' }));
  await saveDraft(draft('https://b.example', { title: 'B' }));

  expect(set.mock.calls.map(([items]) => Object.keys(items as object))).toEqual(
    [[keyFor('https://a.example')], [keyFor('https://b.example')]]);
  expect(await stored()).toMatchObject({
    [keyFor('https://a.example')]: { title: 'A' }, [keyFor('https://b.example')]: { title: 'B' },
  });
});

test.each(['getKeys', 'get(null) fallback'])('clearAllDrafts removes only draft keys using %s', async mode => {
  await saveDraft(draft('https://a.example'));
  await saveDraft(draft('https://b.example'));
  await chrome.storage.session.set({ createDraft: {}, qkClipHash: 'unrelated' });
  if (mode !== 'getKeys') withoutGetKeys();
  const remove = vi.spyOn(chrome.storage.session, 'remove');

  await clearAllDrafts();

  expect(await stored()).toEqual({ qkClipHash: 'unrelated' });
  expect(remove).toHaveBeenCalledOnce();
});

test('clearDraft removes only that urls entry', async () => {
  const first = draft('https://a.example');
  const second = draft('https://b.example');
  await saveDraft(first);
  await saveDraft(second);

  await clearDraft(first.url);

  expect(await loadDraft(first.url)).toBeNull();
  expect(await loadDraft(second.url)).toMatchObject({ url: second.url });
});

test('clearAllDrafts makes every url load as null', async () => {
  const first = draft('https://a.example');
  const second = draft('https://b.example');
  await saveDraft(first);
  await saveDraft(second);

  await clearAllDrafts();

  expect(await loadDraft(first.url)).toBeNull();
  expect(await loadDraft(second.url)).toBeNull();
});

test.each(['creating', 'unknown', 'created', 'saved'] as const)('TOTP and %s recovery markers round-trip in session storage', async status => {
  const input = draft('https://example.test', { totp: { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30 },
    submission: { status, sessionKey: 'opaque:session:key', entryId: 'known' } });
  await saveDraft(input);
  expect(await loadDraft(input.url)).toEqual({ ...input, savedAt: expect.any(Number) });
});

test('legacy drafts load without adding TOTP or submission metadata', async () => {
  const input = draft('https://legacy.test', { savedAt: Date.now() });
  await chrome.storage.session.set({ [keyFor(input.url)]: input });
  expect(await loadDraft(input.url)).toEqual(input);
  expect((await loadDraft(input.url))?.submission).toBeUndefined();
});

test('recovery markers expire at the existing TTL and lock clearing removes their plaintext', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  const input = draft('https://example.test', { submission: { status: 'created', sessionKey: 'opaque', entryId: 'known' },
    totp: { secret: 'JBSWY3DPEHPK3PXP', algorithm: 'SHA1', digits: 6, period: 30 } });
  await saveDraft(input);
  vi.setSystemTime(1000 + DRAFT_TTL_MS);
  expect(await loadDraft(input.url)).not.toBeNull();
  vi.setSystemTime(1001 + DRAFT_TTL_MS);
  expect(await loadDraft(input.url)).toBeNull();
  await saveDraft(input);
  expect(await stored()).toHaveProperty([keyFor(input.url)]);
  await clearAllDrafts();
  expect(await stored()).toEqual({});
});

test.each(['save', 'clear'] as const)('%s does not begin storage access for an invalid lifetime', async action => {
  const get = vi.spyOn(chrome.storage.session, 'get');
  const set = vi.spyOn(chrome.storage.session, 'set');
  const remove = vi.spyOn(chrome.storage.session, 'remove');
  if (action === 'save') await saveDraft(draft('https://example.test'), () => false);
  else await clearDraft('https://example.test', () => false);
  expect(get).not.toHaveBeenCalled();
  expect(set).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

test.each(['save', 'clear'] as const)('%s issues its write synchronously after the lifetime check', async action => {
  const write = vi.spyOn(chrome.storage.session, action === 'save' ? 'set' : 'remove');
  let alive = true;
  const operation = action === 'save'
    ? saveDraft(draft('https://example.test'), () => alive) : clearDraft('https://example.test', () => alive);
  // No await between the check and the write, so lifetime cannot be lost in between.
  expect(write).toHaveBeenCalledOnce();
  alive = false;
  await operation;
});
