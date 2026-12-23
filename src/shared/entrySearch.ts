import type { EntrySummary, TreeNode } from './entry';

/** Rows an entry list renders at a time. */
export const LIST_PAGE_SIZE = 200;

export interface SearchIndex {
  entries: EntrySummary[];
  haystacks: string[];
  groupByEntry: Map<string, { groupId: string; path: string[] }>;
}

/** Build the search text and share one location per group in a single tree walk. */
export function buildSearchIndex(tree: TreeNode): SearchIndex {
  const index: SearchIndex = { entries: [], haystacks: [], groupByEntry: new Map() };
  function visit(node: TreeNode, parentPath: string[]) {
    const path = [...parentPath, node.name];
    const group = { groupId: node.groupId, path };
    for (const entry of node.entries) {
      index.entries.push(entry);
      index.haystacks.push(`${entry.title} ${entry.username} ${entry.url}`.toLowerCase());
      index.groupByEntry.set(entry.id, group);
    }
    for (const child of node.children) visit(child, path);
  }
  visit(tree, []);
  return index;
}

/** Match title, username or URL in tree order, optionally within one group's direct entries. */
export function searchEntries(index: SearchIndex, rawQuery: string, groupId: string | null = null): EntrySummary[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [];
  return index.entries.filter((entry, i) => index.haystacks[i].includes(query)
    && (groupId === null || index.groupByEntry.get(entry.id)?.groupId === groupId));
}
