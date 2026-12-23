import { fireEvent, render, screen } from '@testing-library/react';
import type { EntrySummary, TreeNode } from '../../shared/entry';
import { buildSearchIndex } from '../../shared/entrySearch';

const mocks = vi.hoisted(() => ({ sendToSW: vi.fn(), refresh: vi.fn() }));

vi.mock('../../shared/useStatus', () => ({
  useStatus: () => ({ locked: false, known: true, sessionKey: 'fixture:1', dirty: false, refresh: mocks.refresh }),
}));
vi.mock('../../shared/messages', () => ({ sendToSW: mocks.sendToSW }));
vi.mock('../../shared/settings', () => ({
  loadSettings: vi.fn().mockResolvedValue({
    clipboardClearSeconds: 30,
    pwgen: { length: 20, lower: true, upper: true, digits: true, symbols: true },
    theme: 'system',
  }),
}));
vi.mock('../../shared/theme', () => ({ applyTheme: vi.fn() }));
vi.mock('../../shared/openEntry', () => ({
  consumeOpenEntry: vi.fn().mockResolvedValue(null),
  watchOpenEntry: vi.fn().mockReturnValue(() => {}),
}));
vi.mock('../../shared/entrySearch', async importOriginal => {
  const original = await importOriginal<typeof import('../../shared/entrySearch')>();
  return { ...original, buildSearchIndex: vi.fn(original.buildSearchIndex) };
});
vi.mock('./PasswordHealthCenter', () => ({ PasswordHealthCenter: () => null }));
vi.mock('./EntryEditor', () => ({
  EntryEditor: ({ entryId, onChanged }: { entryId: string | null; onChanged: () => void }) => (
    <button onClick={() => onChanged()}>Change {entryId}</button>
  ),
}));
vi.mock('./PanelActionsMenu', () => ({ PanelActionsMenu: () => null }));
vi.mock('./TotpImportDialog', () => ({ TotpImportDialog: () => null }));

import { Panel } from './Panel';

function entries(prefix: string, count: number): EntrySummary[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i + 1}`, title: `${prefix} ${String(i + 1).padStart(4, '0')}`, username: '', url: '',
    expired: false, isCard: false, hasTotp: false, totpPeriod: null, hasAttachments: false,
  }));
}

const tree: TreeNode = {
  groupId: 'root', name: 'Root', entries: [...entries('Entry', 450), ...entries('Special', 3)],
  children: [{
    groupId: 'bulk', name: 'Bulk', entries: entries('Bulk', 450),
    children: [{ groupId: 'nested', name: 'Nested', children: [], entries: entries('Nested', 1) }],
  }],
};

const rows = () => screen.queryAllByText(/^(Entry|Special|Bulk|Nested) \d{4}$/);
const showMore = () => screen.queryByText(/^Show more \(\d+ hidden\)$/);
const search = (value: string) =>
  fireEvent.change(screen.getByPlaceholderText('Search all entries…'), { target: { value } });

async function renderPanel() {
  render(<Panel />);
  await screen.findByText('Entry 0001');
}

beforeEach(() => {
  vi.mocked(buildSearchIndex).mockClear();
  mocks.sendToSW.mockReset();
  mocks.sendToSW.mockImplementation((request: { type: string }) => {
    if (request.type === 'getTree') return Promise.resolve({ ok: true, tree: structuredClone(tree) });
    return Promise.resolve({ ok: true });
  });
  vi.stubGlobal('chrome', { runtime: { getURL: (path: string) => path } });
});

afterEach(() => vi.unstubAllGlobals());

test('search starts across all groups, then follows an explicit folder filter until cleared', async () => {
  await renderPanel();
  const bulk = screen.getByRole('button', { name: 'Bulk' });
  fireEvent.click(bulk);
  expect(bulk.getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByTitle('Root / Bulk')).toBeNull();

  search('0001');
  expect(bulk.getAttribute('aria-pressed')).toBe('false');
  expect(rows().map(row => row.textContent)).toEqual(['Entry 0001', 'Special 0001', 'Bulk 0001', 'Nested 0001']);
  expect(screen.getByText('Nested 0001').closest('button')?.textContent).toContain('Root / Bulk / Nested');
  expect(screen.getByTitle('Root / Bulk / Nested')).toBeTruthy();

  fireEvent.click(bulk);
  expect(bulk.getAttribute('aria-pressed')).toBe('true');
  expect(rows().map(row => row.textContent)).toEqual(['Bulk 0001']);
  expect(screen.getByTitle('Root / Bulk')).toBeTruthy();
  search('special');
  expect(screen.getByText('No entries match your search.')).toBeTruthy();
  fireEvent.click(screen.getByLabelText('Remove group filter: Bulk'));
  expect(rows()).toHaveLength(3);
  expect(bulk.getAttribute('aria-pressed')).toBe('false');

  fireEvent.click(bulk);
  search('   ');
  expect(bulk.getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByText('Bulk 0001')).toBeTruthy();
  search('special');
  expect(rows()).toHaveLength(3);
  expect(bulk.getAttribute('aria-pressed')).toBe('false');
  expect(buildSearchIndex).toHaveBeenCalledTimes(1);
});

test('clearing a scoped search restores the selected folder and resets the filter for the next search', async () => {
  await renderPanel();
  const input = screen.getByPlaceholderText('Search all entries…');
  expect(screen.queryByLabelText('Clear search')).toBeNull();

  search('special');
  fireEvent.click(screen.getByRole('button', { name: 'Bulk' }));
  expect(screen.getByText('No entries match your search.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));

  expect(input).toBe(document.activeElement);
  expect(screen.queryByLabelText('Clear search')).toBeNull();
  expect(screen.getByText('Bulk 0001')).toBeTruthy();
  search('special');
  expect(rows()).toHaveLength(3);
});

test('switching and toggling search folders preserves the query and resets pagination', async () => {
  await renderPanel();
  const root = screen.getByRole('button', { name: 'Root' });
  const bulk = screen.getByRole('button', { name: 'Bulk' });
  search('0');
  fireEvent.click(screen.getByText(/^Show more/));
  expect(rows().length).toBeGreaterThan(200);

  fireEvent.click(bulk);
  expect(rows()).toHaveLength(200);
  expect(showMore()?.textContent).toBe('Show more (250 hidden)');
  expect(rows().every(row => row.textContent?.startsWith('Bulk'))).toBe(true);
  fireEvent.click(root);
  expect(showMore()?.textContent).toBe('Show more (253 hidden)');
  expect(screen.queryByText('Bulk 0001')).toBeNull();
  search('0001');
  expect(rows()).toHaveLength(2);
  fireEvent.click(root);
  expect(screen.getByDisplayValue('0001')).toBeTruthy();
  expect(root.getAttribute('aria-pressed')).toBe('false');
  expect(rows()).toHaveLength(4);
});

test('search results are paged, and a new query starts again from the first page', async () => {
  await renderPanel();

  search('entry');
  expect(rows()).toHaveLength(200);
  fireEvent.click(screen.getByText('Show more (250 hidden)'));
  expect(rows()).toHaveLength(400);
  expect(showMore()?.textContent).toBe('Show more (50 hidden)');

  search('entry 0');
  expect(rows()).toHaveLength(200);
  expect(showMore()?.textContent).toBe('Show more (250 hidden)');
});

test('a short result list has no Show more button', async () => {
  await renderPanel();

  search('special');

  expect(rows().map(row => row.textContent)).toEqual(['Special 0001', 'Special 0002', 'Special 0003']);
  expect(showMore()).toBeNull();
});

test('a large group is paged, and picking another group starts from the first page', async () => {
  await renderPanel();
  expect(rows()).toHaveLength(200);
  fireEvent.click(screen.getByText('Show more (253 hidden)'));
  expect(rows()).toHaveLength(400);

  fireEvent.click(screen.getByRole('button', { name: 'Bulk' }));

  expect(rows()).toHaveLength(200);
  expect(screen.getByText('Bulk 0001')).toBeTruthy();
  expect(showMore()?.textContent).toBe('Show more (250 hidden)');
});

test('the search index is built once per tree, not once per render', async () => {
  await renderPanel();

  search('special');
  fireEvent.click(screen.getByText('Special 0001'));
  fireEvent.click(screen.getByText('Special 0002'));
  fireEvent.click(screen.getByLabelText('Collapse'));
  fireEvent.click(screen.getByLabelText('Expand'));
  search('special 0002');
  expect(buildSearchIndex).toHaveBeenCalledTimes(1);

  // The editor loads on demand (plan 035), so wait for it.
  fireEvent.click(await screen.findByText('Change Special-2'));
  await vi.waitFor(() => expect(buildSearchIndex).toHaveBeenCalledTimes(2));
});
