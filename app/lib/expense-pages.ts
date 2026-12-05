// Paging for a group's expense list. The server returns the newest
// expenses first, `limit` at a time (default 50).

export const EXPENSE_PAGE_SIZE = 50;

export function appendExpensePage<T extends { id: string }>(loaded: T[], page: T[]): T[] {
  const seen = new Set(loaded.map((x) => x.id));
  return loaded.concat(page.filter((x) => !seen.has(x.id)));
}

export function hasMoreExpenses(received: number, requested: number): boolean {
  return received >= requested;
}

// Filtering, searching and re-sorting run on the loaded list, so they only
// give the right answer once every page is in.
export function needsAllExpenses(view: {
  filterPayerId: string | null;
  searchQuery: string;
  sortBy: string;
}): boolean {
  return !!view.filterPayerId || view.searchQuery.trim() !== '' || view.sortBy !== 'expense_date';
}

export function isNearBottom(
  e: {
    contentOffset: { y: number };
    contentSize: { height: number };
    layoutMeasurement: { height: number };
  },
  threshold = 400,
): boolean {
  return e.contentOffset.y + e.layoutMeasurement.height >= e.contentSize.height - threshold;
}

// For screens that need the whole history at once (stats).
export async function fetchAllExpenses<T extends { id: string }>(
  fetchPage: (page: { limit: number; offset: number }) => Promise<T[]>,
): Promise<T[]> {
  let all: T[] = [];
  for (;;) {
    const page = await fetchPage({ limit: EXPENSE_PAGE_SIZE, offset: all.length });
    const before = all.length;
    all = appendExpensePage(all, page);
    if (!hasMoreExpenses(page.length, EXPENSE_PAGE_SIZE) || all.length === before) return all;
  }
}
