// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDomain } from 'tldts';
import { vi } from 'vitest';
import { Vault } from './vault';
import { urlMatches } from './matcher';
import { CARD_FLAG_KEY } from '../shared/entry';

// Spy on the expensive half of URL parsing so the tests can count how often it runs.
vi.mock('tldts', async importOriginal => {
  const actual = await importOriginal<typeof import('tldts')>();
  return { ...actual, getDomain: vi.fn(actual.getDomain) };
});

const FIXTURE_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../test/fixtures/test.kdbx');
const PASSWORD = 'correct horse';

function fixture(): ArrayBuffer {
  const buf = readFileSync(FIXTURE_PATH);
  // Copy into a fresh ArrayBuffer — Node Buffer shares a larger backing store
  const ab = new ArrayBuffer(buf.byteLength);
  new Uint8Array(ab).set(buf);
  return ab;
}

/** The fixture vault with its own entries deleted, so every entry URL is one the test chose. */
async function emptyVault(): Promise<{ v: Vault; rootId: string }> {
  const v = new Vault();
  await v.open(fixture(), PASSWORD, null);
  const root = v.getTree();
  const ids: string[] = [];
  const collect = (node: typeof root) => { ids.push(...node.entries.map(e => e.id)); node.children.forEach(collect); };
  collect(root);
  ids.forEach(id => v.deleteEntry(id));
  return { v, rootId: root.groupId };
}

const ENTRY_COUNT = 2_000;
const DISTINCT_URLS = 500;
const siteUrl = (i: number) => `https://site${i % DISTINCT_URLS}.example.test/login`;

async function largeVault() {
  const { v, rootId } = await emptyVault();
  const urls: string[] = [];
  const ids: string[] = [];
  for (let i = 0; i < ENTRY_COUNT; i++) {
    urls.push(siteUrl(i));
    ids.push(v.createEntry(rootId, { Title: `e${i}`, URL: siteUrl(i) }));
  }
  return { v, rootId, urls, ids };
}

const parseCalls = () => vi.mocked(getDomain).mock.calls.length;

beforeEach(() => { vi.mocked(getDomain).mockClear(); });

test('entry URLs are parsed once, later calls parse only the page URL', async () => {
  const { v } = await largeVault();
  v.countForUrl('https://site1.example.test/');
  expect(parseCalls()).toBeLessThanOrEqual(DISTINCT_URLS + 1);

  vi.mocked(getDomain).mockClear();
  for (let i = 0; i < 20; i++) v.countForUrl(`https://site${i}.example.test/page`);
  expect(parseCalls()).toBeLessThanOrEqual(20);
}, 30_000);

test('every URL lookup agrees with urlMatches applied entry by entry', async () => {
  const { v, urls } = await largeVault();
  const pages = [
    'https://site1.example.test/', 'https://sub.site2.example.test/a', 'http://site3.example.test/',
    'https://example.test', 'https://unrelated.test', 'http://localhost:8123', 'about:blank', 'not a url',
  ];
  for (const page of pages) {
    const expected = urls.filter(url => urlMatches(url, page)).length;
    expect(v.countForUrl(page), page).toBe(expected);
    expect(v.entrySummariesForUrl(page), page).toHaveLength(expected);
    expect(v.entriesForUrl(page), page).toHaveLength(expected);
  }
}, 30_000);

test('URL edits, creates, deletes and reopening are visible on the very next call', async () => {
  const { v, rootId } = await emptyVault();
  const oldPage = 'https://old.example.test/';
  const newPage = 'https://other.invalid.test/';
  const counts = () => [v.countForUrl(oldPage), v.countForUrl(newPage)];

  const id = v.createEntry(rootId, { Title: 'moving', URL: 'https://old.example.test' });
  expect(counts()).toEqual([1, 0]);

  v.updateEntry(id, { URL: 'https://other.invalid.test' });
  expect(counts()).toEqual([0, 1]);
  expect(v.entryAvailableForPage(id, oldPage)).toBe(false);
  expect(v.entryAvailableForPage(id, newPage)).toBe(true);

  const added = v.createEntry(rootId, { Title: 'added', URL: 'https://old.example.test' });
  expect(counts()).toEqual([1, 1]);

  v.deleteEntry(added); // moved to the recycle bin, which must not count
  expect(counts()).toEqual([0, 1]);

  const bytes = await v.serialize();
  v.lock();
  expect(() => v.countForUrl(newPage)).toThrow('locked');
  expect(v.entryAvailableForPage(id, newPage)).toBe(false);

  // Each way of replacing the database starts with an empty memo (entry + page parse again).
  const reparses = () => { vi.mocked(getDomain).mockClear(); expect(counts()).toEqual([0, 1]); return parseCalls(); };
  await v.open(bytes.slice(0), PASSWORD, null);
  expect(reparses()).toBe(3);
  expect(reparses()).toBe(2);
  await v.open(bytes.slice(0), PASSWORD, null);
  expect(reparses()).toBe(3);
  v.adoptPrepared(await v.prepareOpen(bytes.slice(0), PASSWORD, null));
  expect(reparses()).toBe(3);
}, 30_000);

test('a URL-less card is available on any page; a card with a URL only on matching pages', async () => {
  const { v, rootId } = await emptyVault();
  const anywhere = v.createEntry(rootId, { Title: 'anywhere', [CARD_FLAG_KEY]: '1' });
  const bound = v.createEntry(rootId, { Title: 'bound', URL: 'https://shop.example.test', [CARD_FLAG_KEY]: '1' });
  const login = v.createEntry(rootId, { Title: 'login without URL' });
  const cards = (page: string) => v.cardSummariesForUrl(page).map(e => e.id).sort();

  for (const page of ['https://shop.example.test/pay', 'https://elsewhere.test', 'about:blank', 'not a url', '']) {
    const boundHere = page === 'https://shop.example.test/pay';
    expect(cards(page), page).toEqual((boundHere ? [anywhere, bound] : [anywhere]).sort());
    expect(v.entryAvailableForPage(anywhere, page), page).toBe(true);
    expect(v.entryAvailableForPage(bound, page), page).toBe(boundHere);
    expect(v.entryAvailableForPage(login, page), page).toBe(false);
  }
});

// Same URL lists as the oracle cross product in matcher.test.ts, which pins urlMatches to the
// pre-optimization implementation; here the vault's memoized path is pinned to urlMatches.
const ENTRY_URLS = [
  '', ' ', 'github.com', 'https://github.com', 'http://github.com', 'https://www.github.com/login?x=1',
  'HTTPS://GitHub.COM', 'https://gist.github.com', 'https://github.io', 'https://foo.github.io', 'https://example.co.uk',
  'https://co.uk', 'localhost', 'localhost:8123', 'http://localhost:8123', 'http://127.0.0.1', '127.0.0.1:3000',
  'https://[::1]/', 'intranet', 'http://intranet', 'https://user:pw@example.test/path', 'ftp://example.test',
  'file:///etc/hosts', 'chrome://settings', 'https://', 'not a url', 'https://münchen.example', 'https://xn--mnchen-3ya.example',
  'https://example.test.', 'https://EXAMPLE.test:8443/a',
  'example.com', 'http://example.com', 'https://example.com', 'HTTP://example.com', 'https://gitlab.com',
  'https://attacker.github.io', 'https://bar.github.io', 'https://other.co.uk', 'www.github.com', 'https://www.',
  'https:github.com', '//github.com', 'ws://example.test', 'chrome-extension://abcdef/page.html', 'http://[::1]:8080/',
];
const PAGE_URLS = [
  ...ENTRY_URLS,
  'https://github.com/login', 'http://github.com/', 'https://login.example.co.uk', 'http://localhost:8123/form',
  'http://intranet/x', 'about:blank', 'data:text/html,hi', 'javascript:void(0)',
  'https://gist.github.com/x', 'https://foo.github.io/x', 'http://example.com/login', 'http://127.0.0.1/x',
];

test('all five lookups equal urlMatches over the whole entry/page URL cross product', async () => {
  const { v, rootId } = await emptyVault();
  // Every entry is a card, so the card lookups cover the same URLs as the login lookups.
  const entries = ENTRY_URLS.map((url, i) => ({
    url, id: v.createEntry(rootId, { Title: `x${i}`, URL: url, [CARD_FLAG_KEY]: '1' }),
  }));
  const ids = (list: { id: string }[]) => list.map(e => e.id).sort();

  // Two passes: the second one is answered from a warm memo.
  for (const pass of [1, 2]) for (const page of PAGE_URLS) {
    const label = `pass ${pass}: ${page}`;
    const matching = entries.filter(e => urlMatches(e.url, page));
    const available = entries.filter(e => !e.url || urlMatches(e.url, page));
    expect(v.countForUrl(page), label).toBe(matching.length);
    expect(ids(v.entrySummariesForUrl(page)), label).toEqual(ids(matching));
    expect(ids(v.entriesForUrl(page)), label).toEqual(ids(matching));
    expect(ids(v.cardSummariesForUrl(page)), label).toEqual(ids(available));
    for (const e of entries)
      expect(v.entryAvailableForPage(e.id, page), `${label} <- ${e.url}`).toBe(available.includes(e));
  }
}, 60_000);

// Informational only: wall-clock is never asserted (CI jitter). The parse counter above is the gate.
test('timing: countForUrl over 2,000 entries', async () => {
  const { v } = await largeVault();
  const started = performance.now();
  for (let i = 0; i < 50; i++) v.countForUrl(`https://site${i}.example.test/page`);
  console.info(`countForUrl, ${ENTRY_COUNT} entries: ${((performance.now() - started) / 50).toFixed(3)} ms/call (with tldts spy)`);
}, 30_000);
