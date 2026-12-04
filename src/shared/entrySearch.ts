import type { EntrySummary, TreeNode } from './entry';

/** Rows an entry list renders at a time. */
export const LIST_PAGE_SIZE = 200;

export interface SearchIndex { entries: EntrySummary[]; haystacks: string[] }

function collectEntries(node: TreeNode, acc: EntrySummary[] = []): EntrySummary[] {
  for (const e of node.entries) acc.push(e);
  for (const c of node.children) collectEntries(c, acc);
  return acc;
}

/** Flattens the tree once and builds a lower-cased "title username url" haystack per entry. */
export function buildSearchIndex(tree: TreeNode): SearchIndex {
  const entries = collectEntries(tree);
  return { entries, haystacks: entries.map(e => `${e.title} ${e.username} ${e.url}`.toLowerCase()) };
}

/** Case-insensitive substring match over title, username and URL, in tree order. A blank query matches nothing. */
export function searchEntries(index: SearchIndex, rawQuery: string): EntrySummary[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [];
  return index.entries.filter((_, i) => index.haystacks[i].includes(query));
}
