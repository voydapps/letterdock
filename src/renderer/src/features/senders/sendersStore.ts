// What the Senders page shows. It lives outside the page, so that coming back from one sender's mail
// finds the same filters, ticks and scroll position.
import { create } from 'zustand';
import type {
  SenderChip,
  SenderPeriod,
  SenderRow,
  SenderSort,
  SendersListRes,
  SendersListReq,
} from '../../../../shared/ipc';
import { asAppError, call } from '../../lib/api';

interface Filters {
  period: SenderPeriod;
  sort: SenderSort;
  chip: SenderChip;
  query: string;
}

interface SendersState extends Filters {
  rows: SenderRow[];
  /** Senders that fit the chip and the search. */
  total: number;
  cursor: string | null;
  counting: { done: number; total: number } | null;
  /** True until the first answer for the filters on screen. */
  loading: boolean;
  error: string | null;
  /** Ticked senders by address. */
  ticked: Map<string, SenderRow>;
  /** Said after "tick all": how many people were left out. */
  skipped: number;
  /** The row the keyboard is on. */
  active: number;
  scrollTop: number;

  setFilters: (f: Partial<Filters>) => void;
  /** Read again what is on screen (senders changed). */
  /** `keep`: while the count runs, true leaves the rows that are on screen as they are. */
  reload: (keep?: () => boolean) => Promise<void>;
  loadMore: () => Promise<void>;
  toggle: (row: SenderRow, on?: boolean) => void;
  /** Ticks every sender that fits the filters, but no person you write to. */
  tickAll: () => Promise<void>;
  clearTicks: () => void;
}

const PERIOD_KEY = 'letterdock.senders';
function saved(): Pick<Filters, 'period' | 'sort'> {
  try {
    const v = JSON.parse(localStorage.getItem(PERIOD_KEY) ?? '{}') as Partial<Filters>;
    return {
      period: ['30', '90', 'all'].includes(v.period ?? '') ? v.period! : '90',
      sort: ['mail', 'neverOpened', 'newest', 'name'].includes(v.sort ?? '') ? v.sort! : 'mail',
    };
  } catch {
    return { period: '90', sort: 'mail' };
  }
}

const PAGE = 200;
let seq = 0;
let loadingMore = false;
let following = false;
let changedAgain = false;
/** Reloads that still wait for their answer. */
let reloading = 0;

/**
 * The engine says senders changed: read again, one reload at a time. A reload of thousands of rows
 * takes longer than the pause between two events, and restarting it each time would never end.
 */
export async function followChanges(): Promise<void> {
  if (following) {
    changedAgain = true;
    return;
  }
  following = true;
  try {
    do {
      changedAgain = false;
      await new Promise((r) => setTimeout(r, 300));
      await useSenders.getState().reload();
    } while (changedAgain);
  } finally {
    following = false;
  }
}

/** How often the list is read again while the first count runs (ms). Changed by tests. */
export const COUNT_POLL = { ms: 2500 };

/**
 * While the first count runs: reads the list again now and then, so that rows show as they are found. This is
 * also what ends the counting state when the last `senders:progress` was not heard: only an answer of the list
 * says that the count is over. Returns the stop.
 */
export function watchCount(keep: () => boolean): () => void {
  const t = setInterval(() => {
    // Not beside a next page: a new read would drop it, and with it "tick all".
    if (useSenders.getState().counting && reloading === 0 && !following && !loadingMore)
      void useSenders.getState().reload(keep);
  }, COUNT_POLL.ms);
  return () => clearInterval(t);
}

const reqOf = (s: Filters, cursor: string | null): SendersListReq => ({
  period: s.period,
  sort: s.sort,
  chip: s.chip,
  ...(s.query.trim() ? { query: s.query.trim() } : {}),
  ...(cursor ? { cursor } : {}),
  limit: PAGE,
});

export const useSenders = create<SendersState>((set, get) => ({
  ...saved(),
  chip: 'all',
  query: '',
  rows: [],
  total: 0,
  cursor: null,
  counting: null,
  loading: true,
  error: null,
  ticked: new Map(),
  skipped: 0,
  active: 0,
  scrollTop: 0,

  setFilters(f) {
    // Ticked rows that could be out of sight must not be acted on.
    set({
      ...f,
      ticked: new Map(),
      skipped: 0,
      active: 0,
      scrollTop: 0,
      loading: true,
      error: null,
    });
    try {
      const { period, sort } = get();
      localStorage.setItem(PERIOD_KEY, JSON.stringify({ period, sort }));
    } catch {
      /* private window: the choice is not remembered */
    }
    void get().reload();
  },

  async reload(keep) {
    const mine = ++seq;
    const want = Math.max(PAGE, get().loading ? 0 : get().rows.length);
    reloading++;
    try {
      let rows: SenderRow[] = [];
      let cursor: string | null = null;
      for (;;) {
        const res: SendersListRes = await call('senders.list', reqOf(get(), cursor));
        if (mine !== seq) return;
        // Asked at the first answer: pages that would be thrown away are not read.
        if (res.counting && get().rows.length > 0 && keep?.()) {
          set({ counting: res.counting, error: null });
          return;
        }
        rows = rows.concat(res.items);
        cursor = res.nextCursor;
        if (!cursor || rows.length >= want) {
          const ticked = new Map(get().ticked);
          for (const r of rows) if (ticked.has(r.address)) ticked.set(r.address, r);
          set({
            rows,
            cursor,
            total: res.total,
            counting: res.counting,
            loading: false,
            error: null,
            ticked,
          });
          return;
        }
      }
    } catch (e) {
      if (mine === seq) set({ loading: false, error: asAppError(e).message });
    } finally {
      reloading--;
    }
  },

  async loadMore() {
    const { cursor, loading } = get();
    if (!cursor || loading || loadingMore) return;
    loadingMore = true;
    const mine = seq;
    try {
      const res = await call('senders.list', reqOf(get(), cursor));
      if (mine === seq) {
        const have = new Set(get().rows.map((r) => r.address));
        set({
          rows: get().rows.concat(res.items.filter((r) => !have.has(r.address))),
          cursor: res.nextCursor,
        });
      }
    } catch (e) {
      if (mine === seq) set({ error: asAppError(e).message });
    } finally {
      loadingMore = false;
    }
  },

  toggle(row, on) {
    const ticked = new Map(get().ticked);
    if (on ?? !ticked.has(row.address)) ticked.set(row.address, row);
    else ticked.delete(row.address);
    set({ ticked, skipped: ticked.size === 0 ? 0 : get().skipped });
  },

  async tickAll() {
    const mine = seq;
    while (get().cursor && mine === seq) {
      const before = get().rows.length;
      await get().loadMore();
      if (get().rows.length === before) break;
    }
    if (mine !== seq) return;
    const rows = get().rows;
    set({
      ticked: new Map(rows.filter((r) => !r.protected).map((r) => [r.address, r])),
      skipped: rows.filter((r) => r.protected).length,
    });
  },

  clearTicks: () => set({ ticked: new Map(), skipped: 0 }),
}));

/** Changed in place on purpose: it is only read when the list is drawn again. */
export function rememberScroll(top: number): void {
  useSenders.getState().scrollTop = top;
}
