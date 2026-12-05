/**
 * The group screen fetches expenses a page at a time (the server defaults to
 * 50). Before this, it only ever fetched the first page, so anything older
 * than the 50 newest expenses was unreachable — and the payer filter, search
 * and amount sort silently worked on that partial list.
 */
import {
  EXPENSE_PAGE_SIZE,
  appendExpensePage,
  fetchAllExpenses,
  hasMoreExpenses,
  isNearBottom,
  needsAllExpenses,
} from '../expense-pages';

const e = (id: string) => ({ id });

describe('appendExpensePage', () => {
  it('appends the next page after the loaded expenses', () => {
    expect(appendExpensePage([e('a'), e('b')], [e('c')])).toEqual([e('a'), e('b'), e('c')]);
  });

  it('skips expenses already loaded (a new expense shifts the offsets by one)', () => {
    expect(appendExpensePage([e('a'), e('b')], [e('b'), e('c')])).toEqual([
      e('a'),
      e('b'),
      e('c'),
    ]);
  });
});

describe('hasMoreExpenses', () => {
  it('is true when the server returned a full page', () => {
    expect(hasMoreExpenses(EXPENSE_PAGE_SIZE, EXPENSE_PAGE_SIZE)).toBe(true);
  });

  it('is false when the page came back short', () => {
    expect(hasMoreExpenses(28, EXPENSE_PAGE_SIZE)).toBe(false);
  });
});

describe('needsAllExpenses', () => {
  const base = { filterPayerId: null, searchQuery: '', sortBy: 'expense_date' };

  it('is false for the default view, which pages as you scroll', () => {
    expect(needsAllExpenses(base)).toBe(false);
  });

  it('is true when filtering by payer', () => {
    expect(needsAllExpenses({ ...base, filterPayerId: 'm1' })).toBe(true);
  });

  it('is true when searching, but not for whitespace', () => {
    expect(needsAllExpenses({ ...base, searchQuery: 'tele2' })).toBe(true);
    expect(needsAllExpenses({ ...base, searchQuery: '  ' })).toBe(false);
  });

  it('is true for any sort other than newest expense date', () => {
    expect(needsAllExpenses({ ...base, sortBy: 'amount_desc' })).toBe(true);
    expect(needsAllExpenses({ ...base, sortBy: 'created_at' })).toBe(true);
  });
});

describe('isNearBottom', () => {
  const ev = (y: number) => ({
    contentOffset: { y },
    contentSize: { height: 3000 },
    layoutMeasurement: { height: 800 },
  });

  it('is true within the threshold of the end of the list', () => {
    expect(isNearBottom(ev(2000))).toBe(true);
  });

  it('is false higher up', () => {
    expect(isNearBottom(ev(500))).toBe(false);
  });
});

describe('fetchAllExpenses', () => {
  const all = Array.from({ length: 128 }, (_, i) => e(String(i)));
  const server = jest.fn(async ({ limit, offset }: { limit: number; offset: number }) =>
    all.slice(offset, offset + limit),
  );

  beforeEach(() => server.mockClear());

  it('keeps fetching pages until a short one comes back', async () => {
    expect(await fetchAllExpenses(server)).toEqual(all);
    expect(server.mock.calls.map(([p]) => p.offset)).toEqual([0, 50, 100]);
  });

  it('stops after one request when everything fits on the first page', async () => {
    const few = jest.fn(async () => [e('a'), e('b')]);
    expect(await fetchAllExpenses(few)).toEqual([e('a'), e('b')]);
    expect(few).toHaveBeenCalledTimes(1);
  });
});
