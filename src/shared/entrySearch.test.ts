import type { EntrySummary, TreeNode } from './entry';
import { buildSearchIndex, searchEntries } from './entrySearch';

function entry(id: string, overrides: Partial<EntrySummary> = {}): EntrySummary {
  return {
    id, title: id, username: '', url: '', expired: false, isCard: false,
    hasTotp: false, totpPeriod: null, hasAttachments: false, ...overrides,
  };
}

const group = (groupId: string, entries: EntrySummary[], children: TreeNode[] = []): TreeNode =>
  ({ groupId, name: groupId, entries, children });

const tree = group('root', [entry('r1'), entry('r2')], [
  group('a', [entry('a1')], [group('a-deep', [entry('deep1')])]),
  group('b', [entry('b1')]),
]);
const ids = (entries: EntrySummary[]) => entries.map(e => e.id);

test('indexes nested groups with node entries first, then children depth-first', () => {
  const index = buildSearchIndex(tree);
  expect(ids(index.entries)).toEqual(['r1', 'r2', 'a1', 'deep1', 'b1']);
  expect(index.haystacks).toHaveLength(index.entries.length);
  expect(ids(searchEntries(index, '1'))).toEqual(['r1', 'a1', 'deep1', 'b1']);
});

test('an empty tree gives an empty index and no results', () => {
  const index = buildSearchIndex(group('root', []));
  expect(index).toEqual({ entries: [], haystacks: [], groupByEntry: new Map() });
  expect(searchEntries(index, 'anything')).toEqual([]);
});

test('uses the containing group ID for filtering and its full path for display only', () => {
  const index = buildSearchIndex(tree);
  expect(index.groupByEntry.get('r1')?.path).toEqual(['root']);
  expect(index.groupByEntry.get('deep1')?.path).toEqual(['root', 'a', 'a-deep']);
  expect(ids(searchEntries(index, '1', 'a'))).toEqual(['a1']);
  expect(ids(searchEntries(index, '1', 'a-deep'))).toEqual(['deep1']);
  expect(ids(searchEntries(index, '1', 'root'))).toEqual(['r1']);
  expect(searchEntries(index, 'a-deep')).toEqual([]);
});

const fields = buildSearchIndex(group('root', [
  entry('title', { title: 'GitHub Login' }),
  entry('user', { username: 'Octo.Cat@Example.test' }),
  entry('url', { url: 'https://Mail.Example.org/Inbox' }),
  entry('card', { title: 'Visa', username: '4111111111111111', isCard: true }),
]));

test.each([
  ['github', ['title']],
  ['OCTO.CAT', ['user']],
  ['mail.example.org/inbox', ['url']],
  ['  GitHub  ', ['title']],
  ['411111', ['card']],
  ['visa 4111', ['card']],
  ['example', ['user', 'url']],
  ['absent', []],
])('query %j matches %j', (query, expected) => {
  expect(ids(searchEntries(fields, query))).toEqual(expected);
});

test.each(['', '   '])('blank query %j returns nothing', query => {
  expect(searchEntries(fields, query)).toEqual([]);
});
