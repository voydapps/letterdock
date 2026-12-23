// Development only: senders, clean-up, choices, History and the offer of the fake API (DESIGN-SPEC 0.8).
// The rules are the engine's, in a simple form. See `seedSenders` and `state=` for the states to look at:
//   ?fake=1&scenario=senders                 33 senders, choices (one paused), a History
//   ...&state=counting | empty | error | slow | offline | serverMore | serverFails
//   window.__fakeSenders('offer' | 'withdraw' | 'auto' | 'counting' | 'ok' | 'undoGone' | 'undoUnsure')
import type {
  Account,
  AppEvent,
  AppSettings,
  CleanupLogEntry,
  CleanupPreview,
  CleanupRunReq,
  CleanupTargets,
  Folder,
  JobProgress,
  MessageHeader,
  SenderChoice,
  SenderChoiceValue,
  SenderRow,
  SendersListReq,
  UnsubscribeInfo,
} from '../../../shared/ipc';

export interface FakeSendersDeps {
  accounts: Account[];
  folders: Folder[];
  messages: MessageHeader[];
  settings: AppSettings;
  /** Sends an event to this window. */
  emit: (e: AppEvent) => void;
  /** Mail moved: counts and lists follow. */
  changed: (c: { updated?: number[]; added?: number[]; folderIds: number[] }) => void;
  nextId: () => number;
  unsubscribeInfo: (messageId: number) => Promise<UnsubscribeInfo>;
}

const DAY = 86_400_000;
const BATCH = 500;
type Handler = (r: never) => unknown;
type Mail = MessageHeader;
interface Entry extends CleanupLogEntry {
  items: { id: number; folderId: number; subject: string; back: boolean }[];
  /** What the choices were before this clean-up set new ones. */
  before?: Map<string, SenderChoice | undefined>;
}

const state = new URLSearchParams(location.search).get('state') ?? '';
const wait = <T>(v: T, ms: number) => new Promise<T>((r) => setTimeout(() => r(v), state === 'slow' ? ms + 3000 : ms));
const no = (code: string, message: string, retryable = false) => Promise.reject({ code, message, retryable });
const lower = (s: string | undefined) => (s ?? '').trim().toLowerCase();

export function fakeSenders(d: FakeSendersDeps) {
  const choices = new Map<string, SenderChoice>();
  const people = new Set<string>();
  const log: Entry[] = [];
  const newsletters = new Set<string>();
  /** Mail that the choices must leave alone. */
  const exempt = new Set<number>();
  const offered = new Set<string>();
  const unopened = new Map<string, Set<number>>();
  const cancelled = new Set<string>();
  /** The next Undo brings back only half: the rest is gone, or not confirmed by the server yet. */
  let halfUndo: 'gone' | 'unsure' | null = null;
  let counting: { done: number; total: number } | null = null;
  let broken = state === 'error';
  let logId = 1;
  let onServer = state === 'serverMore' ? 2300 : 12;

  const role = (m: Mail) => d.folders.find((f) => f.id === m.folderId)?.role ?? null;
  const own = () => new Set(d.accounts.map((a) => lower(a.email)));
  const trashOf = (accountId: string) => d.folders.find((f) => f.accountId === accountId && f.role === 'trash');
  const received = (m: Mail) => !m.draft && ['inbox', 'archive', 'all', 'trash', null].includes(role(m));
  const nameOf = (address: string) =>
    [...d.messages].filter((m) => lower(m.from?.address) === address && m.from?.name).sort((a, b) => b.date - a.date)[0]?.from?.name ?? null;
  const since = (p: SendersListReq['period'] | undefined) => (p === '30' || p === '90' ? Date.now() - Number(p) * DAY : 0);
  const startOfDay = () => new Date().setHours(0, 0, 0, 0);
  const today = () => log.filter((e) => e.ts >= startOfDay()).reduce((n, e) => n + e.count - e.restored, 0);
  const told = () => {
    d.emit({ type: 'senders:changed' });
    d.emit({ type: 'cleanup:logChanged', today: today() });
  };

  function pick(address: string, t: Partial<CleanupTargets>): { movable: Mail[]; kept: Mail[] } {
    let all = d.messages.filter(
      (m) =>
        lower(m.from?.address) === address &&
        !m.draft &&
        ['inbox', 'archive', 'all', null].includes(role(m)) &&
        (!t.accountIds || t.accountIds.includes(m.accountId)),
    );
    if (t.keepNewest) {
      const newest = new Map<string, Mail>();
      for (const m of all) if ((newest.get(m.accountId)?.date ?? 0) < m.date) newest.set(m.accountId, m);
      all = all.filter((m) => newest.get(m.accountId) !== m);
    }
    all = all.filter((m) => m.date >= since(t.period) && (!t.olderThanDays || m.date <= Date.now() - t.olderThanDays * DAY));
    const marked = (m: Mail) => m.flagged || !!m.pinned || !!m.snoozedUntil;
    return { movable: all.filter((m) => !marked(m)), kept: all.filter(marked) };
  }

  const addressesOf = (l: string[]) => [...new Set(l.map(lower))].filter((a) => !own().has(a));

  function preview(t: CleanupTargets): CleanupPreview {
    const out: CleanupPreview = { asOf: Date.now(), total: 0, perAccount: [], perSender: [], kept: { flaggedPinned: 0, snoozed: 0 }, oldestMs: null };
    for (const address of addressesOf(t.addresses)) {
      const { movable, kept } = pick(address, t);
      for (const k of kept) out.kept[k.flagged || k.pinned ? 'flaggedPinned' : 'snoozed']++;
      for (const m of movable) {
        let a = out.perAccount.find((x) => x.accountId === m.accountId);
        if (!a) out.perAccount.push((a = { accountId: m.accountId, total: 0, inbox: 0, archive: 0, folders: [] }));
        a.total++;
        const f = d.folders.find((x) => x.id === m.folderId)!;
        if (f.role === 'inbox') a.inbox++;
        else if (f.role !== null) a.archive++;
        else {
          const hit = a.folders.find((x) => x.folderId === f.id);
          if (hit) hit.count++;
          else a.folders.push({ folderId: f.id, name: f.name, count: 1 });
        }
        out.oldestMs = Math.min(out.oldestMs ?? m.date, m.date);
      }
      out.total += movable.length;
      out.perSender.push({ address, name: nameOf(address), count: movable.length, protected: people.has(address) });
    }
    return out;
  }

  function moveTo(items: { m: Mail; folderId: number }[]): void {
    const touched = new Set<number>();
    for (const { m, folderId } of items) {
      touched.add(m.folderId).add(folderId);
      m.folderId = folderId;
    }
    d.changed({ updated: items.map((i) => i.m.id), folderIds: [...touched] });
  }

  function entryOf(kind: 'clean' | 'auto', address: string, senders: number, mails: Mail[], choice?: SenderChoice): Entry {
    return {
      id: logId++, ts: Date.now(), kind, address, name: nameOf(address), senders, mode: choice?.mode ?? null, days: choice?.days ?? null,
      count: mails.length, restored: 0, gone: 0, unsure: 0, asked: 0, undone: false,
      items: mails.map((m) => ({ id: m.id, folderId: m.folderId, subject: m.subject, back: false })),
    };
  }

  function setChoice(addresses: string[], v: SenderChoiceValue, personOk: boolean) {
    const set: SenderChoice[] = [];
    const skipped: string[] = [];
    for (const address of new Set(addresses.map(lower))) {
      if (own().has(address) || (people.has(address) && !personOk)) {
        skipped.push(address);
        continue;
      }
      const old = choices.get(address);
      const c: SenderChoice = {
        address, name: nameOf(address), mode: v.mode, days: v.days ?? null, moved: old?.moved ?? 0, personOk: personOk && people.has(address), paused: false,
        createdAt: old?.mode === v.mode ? old.createdAt : Date.now(),
      };
      choices.set(address, c);
      set.push(c);
    }
    return { set, skipped };
  }

  async function runJob(req: CleanupRunReq): Promise<void> {
    const addresses = addressesOf(req.addresses).filter((a) => req.includeProtected || !people.has(a));
    const per = addresses.map((a) => ({ a, mails: pick(a, req).movable })).sort((x, y) => y.mails.length - x.mails.length);
    const mails = per.flatMap((p) => p.mails);
    const progress = (p: Partial<JobProgress>) =>
      d.emit({ type: 'job:progress', jobId: req.jobId, done: 0, total: mails.length, failed: 0, finished: false, ...p });
    const entry = entryOf('clean', per[0]?.a ?? '', Math.max(1, per.filter((p) => p.mails.length > 0).length), []);
    progress({});
    let stopped = false;
    for (let i = 0; i < mails.length; i += BATCH) {
      if (cancelled.has(req.jobId)) {
        stopped = true;
        break;
      }
      const part = mails.slice(i, i + BATCH);
      entry.items.push(...part.map((m) => ({ id: m.id, folderId: m.folderId, subject: m.subject, back: false })));
      moveTo(part.map((m) => ({ m, folderId: trashOf(m.accountId)!.id })));
      entry.count = entry.items.length;
      progress({ done: entry.count });
      await wait(0, 150);
    }
    let choicesSaved: number | undefined;
    if (req.choice) {
      choicesSaved = 0;
      if (!stopped) {
        entry.before = new Map(addresses.map((a) => [a, choices.get(a)]));
        choicesSaved = setChoice(addresses, req.choice, req.includeProtected).set.length;
      }
    }
    if (entry.count > 0 || choicesSaved) log.unshift(entry);
    progress({
      done: entry.count, finished: true, ...(stopped ? { stopped } : {}),
      ...(entry.count > 0 || choicesSaved ? { undoToken: `cleanup:${entry.id}`, undoCount: entry.count } : {}),
      ...(entry.count > 0 ? { logId: entry.id } : {}),
      ...(choicesSaved !== undefined ? { choicesSaved } : {}),
    });
    told();
  }

  function undoEntry(e: Entry): { asked: number; restored: number; gone: number; later: number; unsure: number; ids: number[] } {
    const back: { m: Mail; folderId: number }[] = [];
    let gone = 0;
    let later = 0;
    let unsure = 0;
    const waiting = e.items.filter((x) => !x.back);
    // `state=offline`: the first undo cannot look up every third message; "Undo" again finds them.
    const offline = state === 'offline' && e.unsure === 0;
    for (const [at, i] of waiting.entries()) {
      if (offline && at % 3 === 0) {
        later++;
        continue;
      }
      if (halfUndo && at >= Math.ceil(waiting.length / 2)) {
        if (halfUndo === 'unsure') unsure++;
        else {
          i.back = true;
          gone++;
        }
        continue;
      }
      const m = d.messages.find((x) => x.id === i.id);
      i.back = true;
      if (m && role(m) === 'trash') {
        back.push({ m, folderId: i.folderId });
        exempt.add(m.id);
      } else gone++;
    }
    moveTo(back);
    e.restored += back.length;
    e.gone += gone;
    e.unsure = later + unsure;
    e.undone = e.unsure === 0;
    e.asked = e.restored + e.gone + e.unsure;
    halfUndo = null;
    told();
    return { asked: back.length + gone + later + unsure, restored: back.length, gone, later, unsure, ids: back.map((b) => b.m.id) };
  }

  /** A choice moved mail of this sender (as if it just arrived). */
  function auto(address: string, n: number, daysAgo = 0): void {
    const c = choices.get(address);
    const mails = pick(address, {}).movable.filter((m) => !exempt.has(m.id)).slice(0, n);
    if (!c || mails.length === 0) return;
    const e = entryOf('auto', address, 1, mails, c);
    e.ts -= daysAgo * DAY;
    log.push(e);
    log.sort((a, b) => b.ts - a.ts);
    c.moved += mails.length;
    moveTo(mails.map((m) => ({ m, folderId: trashOf(m.accountId)!.id })));
    told();
  }

  /** As the engine does it: quiet at first, then `senders:progress` only, and no `senders:changed` at the end. */
  function startCounting(): void {
    const total = 48_000;
    counting = { done: 0, total };
    const step = () => {
      if (!counting) return;
      const done = Math.min(total, counting.done + 3000);
      counting = done < total ? { done, total } : null;
      d.emit({ type: 'senders:progress', done, total });
      if (counting) setTimeout(step, 500);
    };
    setTimeout(step, 3000);
  }

  function list(r: SendersListReq) {
    const from = since(r.period);
    const mine = own();
    const by = new Map<string, Mail[]>();
    for (const m of state === 'empty' ? [] : d.messages) {
      const a = lower(m.from?.address);
      if (!a || mine.has(a) || !received(m) || m.date < from) continue;
      by.set(a, [...(by.get(a) ?? []), m]);
    }
    if (r.chip === 'withChoice') for (const a of choices.keys()) if (!by.has(a)) by.set(a, []);
    let rows = [...by].map(([address, l]): SenderRow => ({
      address,
      name: nameOf(address) ?? choices.get(address)?.name ?? null,
      mail: l.length,
      neverOpened: l.filter((m) => !m.seen).length,
      toClean: pick(address, {}).movable.length,
      // Asked of the engine: how many can move in the chosen period.
      toCleanInPeriod: pick(address, { period: r.period }).movable.length,
      lastMs: Math.max(0, ...l.map((m) => m.date)),
      accountIds: [...new Set(l.map((m) => m.accountId))],
      protected: people.has(address),
      newsletter: newsletters.has(address),
      choice: choices.get(address) ?? null,
    }));
    if (counting) rows = rows.slice(0, Math.ceil((rows.length * counting.done) / counting.total));
    const words = lower(r.query).split(/\s+/).filter(Boolean);
    rows = rows.filter(
      (s) =>
        words.every((w) => `${s.name ?? ''} ${s.address}`.toLowerCase().includes(w)) &&
        (r.chip !== 'neverOpened' || s.neverOpened === s.mail) &&
        (r.chip !== 'newsletters' || s.newsletter) &&
        (r.chip !== 'threePlus' || s.mail >= 3) &&
        (r.chip !== 'withChoice' || s.choice !== null),
    );
    rows.sort((a, b) =>
      r.sort === 'name' ? (a.name ?? a.address).localeCompare(b.name ?? b.address)
        : r.sort === 'newest' ? b.lastMs - a.lastMs
          : r.sort === 'neverOpened' ? b.neverOpened - a.neverOpened || b.mail - a.mail
            : b.mail - a.mail || b.lastMs - a.lastMs);
    const at = Number(r.cursor ?? 0);
    const limit = r.limit ?? 200;
    return { items: rows.slice(at, at + limit), nextCursor: at + limit < rows.length ? String(at + limit) : null, total: rows.length, counting };
  }

  async function searchServer(r: { jobId: string; addresses: string[]; accountIds?: string[] }) {
    const ids = d.accounts.filter((a) => a.enabled && (!r.accountIds || r.accountIds.includes(a.id))).map((a) => a.id);
    const end = (p: Partial<JobProgress>) => d.emit({ type: 'job:progress', jobId: r.jobId, done: 0, total: ids.length, failed: 0, finished: false, ...p });
    for (let i = 0; i < ids.length; i++) {
      end({ done: i });
      await wait(0, 900);
      if (cancelled.has(r.jobId)) {
        end({ done: i, finished: true, stopped: true });
        return { found: 0, stopped: true, perAccount: ids.map((accountId) => ({ accountId, found: 0, more: false })) };
      }
    }
    const first = ids[0]!;
    const n = Math.min(2000, onServer);
    const more = onServer > n;
    onServer -= n;
    const inbox = d.folders.find((f) => f.accountId === first && f.role === 'inbox')!;
    const added: number[] = [];
    const address = lower(r.addresses[0]);
    for (let i = 0; i < n; i++) {
      const id = d.nextId();
      added.push(id);
      d.messages.push({
        id, accountId: first, folderId: inbox.id, uid: id, messageIdHeader: `<old${id}@x>`, subject: `Older issue ${i + 1}`,
        from: { name: nameOf(address) ?? address, address }, to: [{ address: d.accounts[0]!.email }], cc: [], date: Date.now() - (100 + i) * DAY,
        snippet: 'An older newsletter that was only on the server.', seen: true, flagged: false, answered: false, draft: false, hasAttachments: false, size: 3000, bodyCached: false,
      });
    }
    d.messages.sort((a, b) => b.date - a.date || b.id - a.id);
    d.changed({ added, folderIds: [inbox.id] });
    const failed = state === 'serverFails' && ids.length > 1;
    end({ done: ids.length, failed: failed ? 1 : 0, finished: true });
    return {
      found: n,
      stopped: false,
      perAccount: ids.map((accountId, i) => ({
        accountId, found: i === 0 ? n : 0, more: i === 0 && more,
        ...(failed && i === 1 ? { error: { code: 'HOST_UNREACHABLE' as const, message: 'The server cannot be reached.', retryable: true } } : {}),
      })),
    };
  }

  const handlers: Record<string, Handler> = {
    'senders.list': (r: SendersListReq) => (broken ? wait(0, 300).then(() => no('DB_ERROR', 'The senders could not be read (fake).')) : wait(list(r), 200)),
    'senders.unsubscribeInfo': async (r: { addresses: string[]; accountIds?: string[] }) => {
      if (state === 'offline') return no('HOST_UNREACHABLE', "You're offline.", true);
      const out = [];
      for (const address of addressesOf(r.addresses).filter((a) => newsletters.has(a))) {
        for (const a of d.accounts.filter((x) => !r.accountIds || r.accountIds.includes(x.id))) {
          const m = d.messages.find((x) => x.accountId === a.id && lower(x.from?.address) === address);
          if (m) out.push({ address, accountId: a.id, messageId: m.id, info: await d.unsubscribeInfo(m.id) });
        }
      }
      return wait(out, 400);
    },
    'cleanup.preview': (r: CleanupTargets) => (broken ? wait(0, 300).then(() => no('DB_ERROR', 'The mail could not be counted (fake).')) : wait(preview(r), 250)),
    'cleanup.run': (r: CleanupRunReq) => {
      void runJob(r);
      return wait({ started: true }, 20);
    },
    'cleanup.searchServer': (r: { jobId: string; addresses: string[] }) => searchServer(r),
    'senderChoice.list': () => wait([...choices.values()].sort((a, b) => (a.name ?? a.address).localeCompare(b.name ?? b.address)), 100),
    'senderChoice.set': (r: { addresses: string[]; choice: SenderChoiceValue; personOk?: boolean }) => {
      const res = setChoice(r.addresses, r.choice, r.personOk === true);
      told();
      return wait(res, 100);
    },
    'senderChoice.remove': (r: { addresses: string[] }) => {
      const gone = r.addresses.map((a) => choices.get(lower(a))).filter((c): c is SenderChoice => !!c);
      for (const c of gone) choices.delete(c.address);
      told();
      return wait(gone, 100);
    },
    'senderChoice.restore': (r: { choices: SenderChoice[] }) => {
      for (const c of r.choices) if (!choices.has(c.address)) choices.set(c.address, c);
      told();
      return wait(undefined, 60);
    },
    'cleanupLog.list': (r: { cursor?: number | null; limit?: number }) => {
      const shown = log.filter((e) => e.count > 0);
      const at = r.cursor ? shown.findIndex((e) => e.id === r.cursor) + 1 : 0;
      const limit = r.limit ?? 50;
      const page = shown.slice(at, at + limit);
      return wait({ items: page.map(({ items: _i, before: _b, ...e }) => e), nextCursor: at + limit < shown.length ? page[page.length - 1]!.id : null, today: today() }, 150);
    },
    'cleanupLog.items': (r: { id: number }) => {
      const e = log.find((x) => x.id === r.id);
      if (!e) return no('NOT_FOUND', 'That entry is no longer there.');
      return wait({ subjects: e.items.slice(0, 50).map((i) => i.subject), more: Math.max(0, e.count - 50) }, 100);
    },
    'cleanupLog.undo': (r: { id: number }) => {
      const e = log.find((x) => x.id === r.id);
      if (!e) return no('NOT_FOUND', 'This can no longer be undone.');
      const { ids: _ids, ...res } = undoEntry(e);
      return wait(res, 300);
    },
  };

  const api = {
    /** The answer, or undefined when the channel is not about senders. */
    handle(channel: string, req: unknown): Promise<unknown> | undefined {
      const h = handlers[channel];
      return h ? Promise.resolve(h(req as never)) : undefined;
    },
    cancel: (jobId: string) => void cancelled.add(jobId),
    /** `messages.undo` with a token of a clean-up. Undefined: not one of ours. */
    undo(token: string): Promise<unknown> | undefined {
      const e = log.find((x) => `cleanup:${x.id}` === token);
      if (!e) return token.startsWith('cleanup:') ? no('NOT_FOUND', 'Too late to undo.') : undefined;
      const { ids, asked, gone, later, unsure } = undoEntry(e);
      for (const [a, c] of e.before ?? []) {
        if (c) choices.set(a, c);
        else choices.delete(a);
      }
      delete e.before;
      told();
      return wait({ restored: ids, asked, gone, later, unsure }, 200);
    },
    /** The user moved these to Trash. */
    deleted(mails: Mail[]): void {
      if (!d.settings.offerCleanup) return;
      let best: { address: string; count: number; accountId: string } | null = null;
      for (const m of mails.filter((x) => !x.seen)) {
        const address = lower(m.from?.address);
        const set = unopened.get(address) ?? new Set();
        unopened.set(address, set.add(m.id));
        if (set.size < 3 || offered.has(address) || people.has(address) || choices.has(address) || own().has(address)) continue;
        if (!best || set.size >= best.count) best = { address, count: set.size, accountId: m.accountId };
      }
      if (!best) return;
      offered.add(best.address);
      d.emit({ type: 'cleanup:offer', ...best, name: nameOf(best.address) });
    },
    /** These came back from Trash. */
    restored(mails: Mail[]): void {
      for (const m of mails) {
        const address = lower(m.from?.address);
        const set = unopened.get(address);
        if (!set?.delete(m.id) || set.size !== 2 || !offered.delete(address)) continue;
        d.emit({ type: 'cleanup:offerWithdrawn', address });
      }
    },
    seed(): void {
      seedSenders(d, { people, newsletters });
      setChoice(['deals@quickcart.example'], { mode: 'trash' }, false);
      setChoice(['digest@devnotes.example'], { mode: 'newest' }, false);
      setChoice(['alerts@statuspage.example'], { mode: 'age', days: 7 }, false);
      setChoice(['ana@rossi.example'], { mode: 'trash' }, true);
      const ana = choices.get('ana@rossi.example')!;
      Object.assign(ana, { personOk: false, paused: true });
      for (const c of choices.values()) c.createdAt -= 11 * DAY;
      auto('deals@quickcart.example', 3);
      auto('alerts@statuspage.example', 2, 1);
      auto('digest@devnotes.example', 4, 3);
      const old = log.find((e) => e.address === 'digest@devnotes.example')!;
      undoEntry(old);
      const more = entryOf('clean', 'news@brightloop.example', 12, []);
      log.push({ ...more, ts: Date.now() - DAY, count: 214, gone: 0, items: [] });
      log.sort((a, b) => b.ts - a.ts);
      if (state === 'counting') startCounting();
    },
  };
  (window as unknown as { __fakeSenders: (name: string) => void }).__fakeSenders = (name) => {
    if (name === 'offer') d.emit({ type: 'cleanup:offer', address: 'news@brightloop.example', name: 'Brightloop Weekly', count: 3, accountId: d.accounts[0]!.id });
    else if (name === 'withdraw') d.emit({ type: 'cleanup:offerWithdrawn', address: 'news@brightloop.example' });
    else if (name === 'auto') auto('deals@quickcart.example', 1);
    else if (name === 'counting') startCounting();
    else if (name === 'undoGone') halfUndo = 'gone';
    else if (name === 'undoUnsure') halfUndo = 'unsure';
    else if (name === 'ok') {
      broken = false;
      d.emit({ type: 'senders:changed' });
    }
  };
  return api;
}

const NAMES = [
  'Brightloop Weekly', 'QuickCart Deals', 'DevNotes Digest', 'StatusPage Alerts', 'Hollow Books', 'Northwind Travel', 'Pixel Market', 'Green Table', 'City Tickets',
  'Runner Club', 'Loft Furniture', 'Cloud Metrics', 'Daily Brief', 'Photo Prints', 'Garden Box', 'Fit Studio', 'Music Hall', 'Paper Goods', 'Coffee Roasters',
  'Bike Repair', 'Language App', 'Film Friday', 'Tiny Toys', 'Tech Jobs', 'Weather Watch', 'Bank Notices', 'Parcel Tracking', 'A Very Long Newsletter Name That Never Seems To End And Then Goes On',
];
const ADDRESSES: Record<string, string> = {
  'Brightloop Weekly': 'news@brightloop.example',
  'QuickCart Deals': 'deals@quickcart.example',
  'DevNotes Digest': 'digest@devnotes.example',
  'StatusPage Alerts': 'alerts@statuspage.example',
};

/** 28 noisy senders (Brightloop on two accounts, in three places, with a flagged and a pinned one) and a person. */
function seedSenders(d: FakeSendersDeps, known: { people: Set<string>; newsletters: Set<string> }): void {
  const folder = (accountId: string, name: string) => d.folders.find((f) => f.accountId === accountId && (f.role === name || f.name === name))!.id;
  const add = (accountId: string, place: string, from: { name: string; address: string }, i: number, o: Partial<Mail> = {}) => {
    const id = d.nextId();
    d.messages.push({
      id, accountId, folderId: folder(accountId, place), uid: id, messageIdHeader: `<snd${id}@x>`, subject: `${from.name}: issue ${i + 1}`, from,
      to: [{ address: d.accounts.find((a) => a.id === accountId)!.email }], cc: [], date: Date.now() - i * 2.3 * DAY - id * 60_000,
      snippet: 'This week: five short stories, one long read and a discount for readers.', seen: i % 9 === 4, flagged: false, answered: false, draft: false,
      hasAttachments: false, size: 4000, bodyCached: true, ...o,
    });
  };
  NAMES.forEach((name, n) => {
    const address = ADDRESSES[name] ?? `hello@${name.toLowerCase().replace(/[^a-z]+/g, '').slice(0, 30)}.example`;
    known.newsletters.add(address);
    const from = { name, address };
    if (n === 0) {
      for (let i = 0; i < 27; i++) add('a1', i < 15 ? 'inbox' : i < 22 ? 'archive' : i < 25 ? 'Projects' : 'Receipts', from, i, i === 3 ? { flagged: true } : i === 5 ? { pinned: true } : {});
      for (let i = 0; i < 7; i++) add('a2', i < 5 ? 'inbox' : 'archive', from, i);
      for (let i = 0; i < 4; i++) add('a1', 'trash', from, i + 27);
      return;
    }
    const count = Math.max(1, Math.round(20 / n) + (n % 4));
    for (let i = 0; i < count; i++) add(n % 3 === 0 ? 'a2' : 'a1', i % 5 === 4 ? 'archive' : 'inbox', from, i);
  });
  const ana = { name: 'Ana Rossi', address: 'ana@rossi.example' };
  known.people.add(ana.address);
  for (let i = 0; i < 9; i++) add(i % 3 ? 'a1' : 'a2', 'inbox', ana, i, { subject: `Re: Lunch on Friday (${i + 1})`, seen: true, answered: i === 2 });
  d.messages.sort((a, b) => b.date - a.date || b.id - a.id);
}
