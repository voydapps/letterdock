// Random work on a made-up mailbox with a server that is not always kind: moves, clean-ups, "Select all", undo at any
// moment, a phone that sets flags, lost answers, folders that are rebuilt or deleted, Gmail with one mail in several
// folders. Whatever happens:
//   - mail the user did not choose does not change;
//   - no mail disappears from the server without an order to delete it for good, and none is there twice;
//   - undo and the History report only what is true on the server;
//   - at the end this PC and the server show the same;
//   - a pin, a star and a snooze stay with mail that the user did not move;
//   - without MOVE, when the server never lets us delete the first one: Delete again and again makes one copy.
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import type { MessageRow } from '../../src/engine/db/repos/messageRepo';
import { gapStep, newGapWork, type GapAnswer, type GapWork } from '../../src/engine/imap/gapCheck';
import type { GapHost } from '../../src/engine/imap/gapRunner';
import { rowKey } from '../../src/engine/messages/identity';
import type { ApplyActionRes, CleanupLogRes, SelectionSnapshot, UndoRes } from '../../src/shared/ipc';
import type * as gapCheck from '../../src/engine/imap/gapCheck';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { DEFAULT_PLUGINS, rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { mulberry32 } from '../fakes/offlineMailbox';

/** Did the app ask for its check for missing mail, because it could not read a mail again? */
const asked = vi.hoisted(() => ({ check: false }));
vi.mock('../../src/engine/imap/gapCheck', async (original) => {
  const real = await original<typeof gapCheck>();
  const askGapCheck: typeof real.askGapCheck = (ctx, folder) => {
    asked.check = true;
    real.askGapCheck(ctx, folder);
  };
  return { ...real, askGapCheck };
});

const NEWS = 'news@shop.example';
const SEEDS = Number(process.env['RANDOM_SEEDS'] ?? 24);
const FIRST = Number(process.env['RANDOM_FROM'] ?? 1);
const STEPS = 14;
let server: FakeImapServer | null = null;
let h: Harness | null = null;
let phone: ReturnType<typeof setInterval> | null = null;
/** Rounds in which only the check for missing mail showed everything. */
const byCheck: number[] = [];
/** How often the rare things really happened. */
const ran = { rescued: 0, waited: 0, clicks: 0, undone: 0, viaFolder: 0, brokeOff: 0 };
afterEach(async () => {
  if (phone) clearInterval(phone);
  phone = null;
  await h?.cleanup();
  await server?.close().catch(() => undefined);
  h = server = null;
});

afterAll(() => {
  if (process.env['RANDOM_COUNT']) process.stderr.write(`random moves: ${JSON.stringify({ ...ran, byCheck })}\n`);
  if (SEEDS >= 24) expect(Math.min(...Object.values(ran))).toBeGreaterThan(0);
});

interface Mail {
  /** Where it was at first. */
  home: string;
  /** Where it must be: after a move or an undo that said yes. Null: not known exactly. */
  at: string | null;
  chosen: boolean;
  mayDie: boolean;
  flags: Set<string>;
}
interface Step {
  token: string;
  /** Where the mails were before. */
  from: Map<number, { name: string; path: string }>;
}

it.each(Array.from({ length: SEEDS }, (_, i) => i + FIRST))('random work %i', { timeout: 60_000 }, async (seed) => {
  const rnd = mulberry32(seed * 104_729);
  const pick = <T>(l: readonly T[]): T => l[Math.floor(rnd() * l.length)]!;
  const some = <T>(l: readonly T[], share: number): T[] => l.filter(() => rnd() < share);
  const kind = (['plain', 'noUidPlus', 'noMove', 'gmail'] as const)[seed % 4]!;
  /** For what was added later: the steps of a seed stay what they were. */
  const rnd2 = mulberry32(seed * 7_919);
  const rnd3 = mulberry32(seed * 104_729);
  const said: string[] = [kind];
  const say = (s: string) => void said.push(s);

  // ---------- the mailbox ----------
  const all = kind === 'gmail' ? 'All Mail' : null;
  const TRASH = 'Trash';
  const homes = ['INBOX', 'INBOX', 'INBOX', 'Projects', 'Shopping'];
  const mails = new Map<string, Mail>();
  const start = Date.now() - 86_400_000;
  const rawOf = new Map<string, { raw: string; flags: string[]; internaldate: Date }>();
  const boxes: Record<string, { raw: string; flags: string[]; internaldate: Date }[]> = { INBOX: [], Projects: [], Shopping: [] };
  for (let i = 0; i < 16; i++) {
    const name = `Mail ${i}`;
    const home = pick(homes);
    const at = new Date(start + i * 60_000);
    let raw = rawMessage({ subject: name, messageId: `<m${i}@x>`, from: rnd() < 0.7 ? `News <${NEWS}>` : 'Bob <bob@x.example>', date: at });
    if (i % 8 === 7 && kind !== 'gmail') raw = raw.replace(/^Message-ID:.*\r\n/im, '');
    const flags = rnd() < 0.15 ? ['\\Flagged'] : [];
    rawOf.set(name, { raw, flags, internaldate: at });
    boxes[home]!.push(rawOf.get(name)!);
    mails.set(name, { home, at: home, chosen: false, mayDie: false, flags: new Set(flags) });
  }
  const { INBOX, ...folders } = boxes;
  if (all) folders[all] = [...rawOf.values()];
  else folders['Junk'] = [];
  server = await startFakeImap({
    inbox: INBOX!,
    folders,
    gmailLayout: kind === 'gmail',
    plugins:
      kind === 'noUidPlus' ? DEFAULT_PLUGINS.filter((p) => p !== 'UIDPLUS')
      : kind === 'noMove' ? DEFAULT_PLUGINS.filter((p) => p !== 'MOVE')
      : DEFAULT_PLUGINS,
  });
  const srv = server;
  asked.check = false;
  h = await createHarness(srv);
  const { engine } = h;
  const acc = (await h.addAccount()).id;
  await waitFor('all folders synced', () => {
    const f = engine.ctx.folders.rowsForAccount(acc);
    return f.length > 5 && f.every((x) => x.uidvalidity !== null || x.role === 'all');
  });
  await waitForInboxCursors(h, [acc]);
  if (kind === 'gmail') engine.ctx.db.prepare("UPDATE account SET provider = 'gmail' WHERE id = ?").run(acc);

  const call = <T>(ch: string, req?: unknown) => engine.handle(ch, req) as Promise<T>;
  const nameIn = (raw: unknown) => /Subject: (.*)\r?\n/.exec(String(raw))![1]!;
  const on = (path: string) => (srv.raw.getMailbox(path)?.messages ?? []).map((m) => ({ name: nameIn(m.raw), uid: m.uid, flags: m.flags }));
  const paths = () => ['INBOX', 'Projects', 'Shopping', 'Shop', 'Archive', TRASH, ...(all ? [all] : ['Junk'])].filter((p) => srv.raw.getMailbox(p) !== undefined);
  const row = (path: string) => engine.ctx.folders.rowByPath(acc, path);
  /** Also pinned mail, which the page lists apart. */
  const rows = (path: string) =>
    engine.ctx.db
      .prepare('SELECT id, subject FROM message WHERE folder_id = ? AND flag_deleted = 0 ORDER BY date_ms DESC')
      .all(row(path)?.id ?? -1) as { id: number; subject: string }[];
  const visible = (more: string[] = []) => ['INBOX', 'Projects', 'Shopping', ...more].flatMap((path) => rows(path).map((m) => ({ id: m.id, name: m.subject, path })));
  const whereOnServer = (name: string) => paths().filter((p) => on(p).some((m) => m.name === name));

  /**
   * What Gmail does by itself: a mail in Trash is in no other folder, every other one is in All Mail; one set of flags.
   * In one step: a list that is acted on later would take away mail that was moved in the meantime.
   */
  const gmailRules = () => {
    const c = [...srv.raw.connections][0];
    if (!all || !c) return;
    const inTrash = new Set(on(TRASH).map((m) => m.name));
    const labels = ['INBOX', 'Projects', 'Shopping', 'Archive'].filter((p) => srv.raw.getMailbox(p));
    for (const p of [...labels, all]) {
      if (on(p).some((m) => inTrash.has(m.name))) c.expungeSpecificMessages(srv.mailbox(p), (m) => inTrash.has(nameIn(m.raw)));
    }
    const inAll = new Set(on(all).map((m) => m.name));
    for (const p of labels) {
      for (const m of on(p)) {
        if (inAll.has(m.name)) continue;
        inAll.add(m.name);
        srv.deliver(all, { ...rawOf.get(m.name)!, flags: [...m.flags].filter((f) => f !== '\\Recent') });
      }
    }
  };
  if (all) phone = setInterval(gmailRules, 5);

  /** One step of the check for missing mail, as the app runs it. */
  const gap = (path: string, work: GapWork): Promise<GapAnswer> =>
    (engine.sessions.get(acc) as unknown as { gaps: { host: GapHost } }).gaps.host.step(row(path)!.id, (c) =>
      gapStep(engine.ctx, c, row(path)?.id ?? -1, () => 90, work),
    );

  // ---------- the work ----------
  const twoOfIt = new Set<string>();
  const steps: Step[] = [];
  let online = true;
  let jobs = 0;
  /** In some runs the server refuses moves for good: then it is not known where the mail must be, only that it lives. */
  const refuses = rnd() < 0.3;
  /** Without MOVE: from some time on it copies, and does not let us delete the first one. Then a mail is in two folders. */
  const keepsFirst = kind === 'noMove' && rnd2() < 0.5;
  /** Marked as deleted when their folder was rebuilt (that breaks the line): an Empty was cut off in the middle. */
  const cutOff = new Set<string>();
  const net = async (on_: boolean) => {
    online = on_;
    await call('system.networkChanged', { online: on_ });
    await waitFor('the state', () => (engine.sessions.statuses()[0]?.state === 'offline') !== on_);
  };
  const job = async (channel: string, req: object) => {
    const jobId = `j${++jobs}`;
    await call(channel, { jobId, ...req });
    return waitFor('job finished', () => h!.eventsOfType('job:progress').find((e) => e.jobId === jobId && e.finished));
  };
  const moved = (list: { id: number; name: string; path: string }[], to: string | null, token?: string) => {
    for (const m of list) {
      const mail = mails.get(m.name)!;
      Object.assign(mail, { chosen: true, at: to });
      // The user sees it and moves it out: whatever became of an Empty before that, from now on it must live.
      if (to !== null && to !== TRASH && to !== 'Junk') mail.mayDie = false;
    }
    if (token) steps.push({ token, from: new Map(list.map((m) => [m.id, m])) });
  };
  const clean = async () => {
    const before = visible(['Archive', 'Shop']);
    const end = await job('cleanup.run', { addresses: [NEWS], includeProtected: false });
    // What it took is in its History entry (a folder that is rebuilt in the meantime gives every row another id).
    const took = new Set(
      end.undoToken ? (engine.ctx.db.prepare('SELECT subject FROM cleanup_item WHERE log_id = (SELECT max(id) FROM cleanup_log)').pluck().all() as string[]) : [],
    );
    const gone = [...took].map((name) => before.find((m) => m.name === name) ?? { id: -1, name, path: '' });
    say(`clean-up: ${end.done}`);
    // A flag that the phone set in the meantime keeps a mail, so it is not known yet which ones go.
    moved(gone, null, end.undoToken);
    // (What the server did not let go is not in the History, and a copy of it can be in Trash.)
    if (keepsFirst) moved(before, null);
  };
  /** The next delete: the mail is marked, then the line drops, and the next try is refused. Then the mail is shown again. */
  const deleteBreaksOff = () => {
    say('the next delete breaks off, and then the server says no');
    const cmds = ['UID EXPUNGE', 'EXPUNGE'];
    srv.rejectNext(cmds, {
      before: () => {
        ran.brokeOff++;
        say('(a delete broke off)');
        srv.dropConnections();
        srv.rejectNext(cmds, { code: 'NOPERM' });
      },
    });
  };
  // ---------- what the user puts on a mail ----------
  const until = Date.now() + 86_400_000;
  const marks = new Map<string, { pin?: true; sleep?: true }>();
  /** The phone changed the star just when ours was on the wire: it is not known which one was last. */
  const bothAtOnce = new Set<string>();
  /** Our star waits (in the queue, or until its mail is read again): it is sent later, so it wins against the phone. */
  const starWaits = (name: string): boolean => {
    const ours = engine.actions.queue.forAccount(acc).filter((o) => o.kind === 'flag' && o.p.col === 'flag_flagged' && o.p.key === keyOf(name));
    if (ours.some((o) => o.inFlight)) bothAtOnce.add(name);
    const notes = engine.ctx.db.prepare("SELECT v FROM kv WHERE k LIKE 'marks_wait%'").pluck().all() as string[];
    const waiting = notes.flatMap((v) => (JSON.parse(v) as { list: { mail: { key: string }; col?: string }[] }).list);
    return ours.length > 0 || waiting.some((w) => w.col === 'flag_flagged' && w.mail.key === keyOf(name));
  };
  const keys = new Map((engine.ctx.db.prepare('SELECT * FROM message').all() as MessageRow[]).map((r) => [r.subject, rowKey(r)]));
  const keyOf = (name: string) => keys.get(name)!;
  const asleep = (id: number) => engine.ctx.messages.row(id)?.snoozed_until != null;
  const mark = async () => {
    const list = visible();
    const m = list[Math.floor(rnd2() * list.length)];
    if (!m) return;
    const what = Math.floor(rnd2() * 3);
    if (what === 1) {
      // (Gmail: one set of flags for all copies; the test server has one for each.)
      if (all || (kind === 'noMove' && whereOnServer(m.name).length > 1) || twoOfIt.has(m.name)) return;
      const { flags } = mails.get(m.name)!;
      const flagged = engine.ctx.messages.row(m.id)!.flag_flagged === 0;
      if (flagged === flags.has('\\Flagged')) return; // (the phone was faster)
      say(`${flagged ? 'star' : 'no star'} ${m.name}`);
      if (flagged) flags.add('\\Flagged');
      else flags.delete('\\Flagged');
      await call('messages.apply', { messageIds: [m.id], action: { type: 'flag', flagged } });
      return;
    }
    say(`${what === 0 ? 'pin' : 'snooze'} ${m.name}`);
    if (what === 0) engine.ctx.db.prepare('UPDATE message SET pinned_at = 5 WHERE id = ?').run(m.id);
    else await call('snooze.set', { messageIds: [m.id], until });
    marks.set(m.name, { ...marks.get(m.name), ...(what === 0 ? { pin: true } : { sleep: true }) });
  };
  /** The user presses Delete again: the mail is still there. */
  const again = async () => {
    const list = visible().filter((m) => mails.get(m.name)!.chosen);
    const m = list[Math.floor(rnd2() * list.length)];
    if (!m) return;
    say(`delete ${m.name} again and again`);
    const inTrash = () => on(TRASH).filter((x) => x.name === m.name).length;
    const before = inTrash();
    for (let i = 0; i < 3; i++) {
      const now = visible().find((x) => x.name === m.name && x.path === m.path);
      if (!now) return;
      await call('messages.apply', { messageIds: [now.id], action: { type: 'delete' } });
      moved([now], null);
      if (online) await engine.actions.flush(acc);
    }
    if (online) expect([m.name, inTrash() - before <= 1]).toEqual([m.name, true]);
  };
  /** The user empties `p`. What he sees in another folder is not emptied, wherever the server has it at the moment. */
  const empty = (p: string): { done: Promise<unknown>; waits: boolean } => {
    const out = new Set(visible(['Archive', TRASH, 'Junk'].filter((x) => x !== p)).map((m) => m.name));
    for (const name of [...rows(p).map((m) => m.subject), ...on(p).map((m) => m.name)]) {
      if (!out.has(name)) Object.assign(mails.get(name)!, { chosen: true, mayDie: true, at: null });
    }
    const before = engine.actions.queue.folderOps(acc).length;
    const done = call('folders.empty', { folderId: row(p)!.id }).catch(() => undefined);
    const waits = engine.actions.queue.folderOps(acc).length === before;
    say(`empty ${p} (${rows(p).map((m) => m.subject.slice(5)).join(',')})${waits ? ', it waits' : ''}`);
    return { done, waits };
  };
  const moveTo = async (list: { id: number; name: string; path: string }[], dest: string) => {
    const mine = list.filter((m) => m.path !== dest);
    if (mine.length === 0) return;
    const r = await call<ApplyActionRes>('messages.apply', { messageIds: mine.map((m) => m.id), action: { type: 'move', destFolderId: row(dest)!.id } });
    const ok = new Set(r.succeeded);
    say(`move ${mine.map((m) => m.name.slice(5)).join(',')} to ${dest}${r.failed.length > 0 ? ` (${r.failed.length} failed)` : ''}`);
    moved(mine.filter((m) => ok.has(m.id)), dest, r.undoToken);
  };
  const rubbish = () => pick([TRASH, TRASH, ...(all ? [] : ['Junk'])]);
  const actions: [number, () => Promise<unknown>][] = [
    [4, async () => {
      const list = some(visible(), 0.25);
      await moveTo(list, pick(['Projects', 'Shopping', 'INBOX', TRASH, 'Archive', ...(all ? [] : ['Junk'])].filter((p) => row(p))));
    }],
    [2, async () => {
      // Mail is taken out of Trash or Spam, the folder is emptied, and the mail is moved again.
      const p = rubbish();
      if (rows(p).length === 0) await moveTo(some(visible(), 0.4), p);
      if (online && rnd() < 0.7) await engine.actions.flush(acc);
      if (online && rnd() < 0.6) await net(false);
      const names = new Set(some(rows(p), 0.6).map((m) => m.subject));
      if (names.size === 0) return;
      const mine = (path: string) => rows(path).filter((m) => names.has(m.subject)).map((m) => ({ id: m.id, name: m.subject, path }));
      const first = pick(['INBOX', 'Projects']);
      await moveTo(mine(p), first);
      for (const m of mine(first)) mails.get(m.name)!.mayDie = false;
      const { done } = empty(p);
      if (rnd() < 0.5) await done;
      if (rnd() < 0.8) await moveTo(some(mine(first), 0.7), pick(['INBOX', 'Projects', 'Archive', p].filter((x) => row(x) && x !== first)));
      ran.rescued++;
      await done;
    }],
    [2, async () => {
      // Mail is deleted right after the user pressed Empty, while the server is at work on something else.
      const p = rubbish();
      if (!online && rnd() < 0.7) await net(true);
      const other = pick(visible());
      if (other) await call('messages.apply', { messageIds: [other.id], action: { type: 'markRead', read: rnd() < 0.5 } });
      const { done, waits } = empty(p);
      if (waits) ran.waited++;
      await moveTo(some(visible(), 0.2), p);
      await done;
    }],
    [5, async () => {
      // The user clicks on without waiting: the server is slow with "read", or the line breaks then. What he wants is
      // what he clicked, in that order: mail that he took out before he pressed Empty is not emptied.
      if (!online) await net(true);
      const p = rubbish();
      const item = (path: string) => (m: { id: number; subject: string }) => ({ id: m.id, name: m.subject, path });
      const back = rnd() < 0.4;
      const put = back ? some(visible().filter((m) => m.path !== 'Shopping'), 0.4) : [];
      const from = new Map(put.map((m) => [m.name, m.path]));
      let token: string | undefined;
      if (back) {
        const n = steps.length;
        await moveTo(put, p);
        if (steps.length > n) token = steps.pop()!.token; // (none when it was only taken back)
      } else if (rows(p).length < 2) await moveTo(some(visible(), 0.4), p);
      if (rnd() < 0.8) await engine.actions.flush(acc);
      const there = rows(p).map(item(p)).filter((m) => !token || from.has(m.name));
      const opened = pick(there);
      if (!opened) return;
      const hold = srv.holdCommands(['UID STORE']);
      const doing: Promise<unknown>[] = [
        call('messages.apply', { messageIds: [opened.id], action: { type: 'markRead', read: engine.ctx.messages.row(opened.id)!.flag_seen === 0 } }),
      ];
      for (let i = 0; i < 40 && hold.held() === 0; i++) await new Promise((x) => setTimeout(x, 1));
      const slow = hold.held() > 0;
      const click = (list: typeof there, dest: string) => {
        say(`click: ${list.map((m) => m.name.slice(5)).join(',')} to ${dest}`);
        moved(list, dest);
        doing.push(
          call<ApplyActionRes>('messages.apply', { messageIds: list.map((m) => m.id), action: { type: 'move', destFolderId: row(dest)!.id } }).then((x) => {
            for (const f of x.failed) mails.get(list.find((m) => m.id === f.id)!.name)!.at = null;
          }),
        );
      };
      say(`open ${opened.name}${slow ? ', and the server is slow' : ''}`);
      const via = !token && row('Shopping') !== null && rnd() < 0.4;
      // (What he sees now: the folder may have been read anew since then. An undo is about what its token holds.)
      const now = new Map(rows(p).map((m) => [m.subject, m.id]));
      const inToken = new Set(token ? (engine.actions as unknown as { undoStore: Map<string, { entries: { subject: string }[] }> }).undoStore.get(token)?.entries.map((e) => e.subject) : []);
      const out = (token ? there.filter((m) => inToken.has(m.name)) : [opened, ...some(there.filter((m) => m !== opened), 0.4)])
        .filter((m) => now.has(m.name))
        .map((m) => ({ ...m, id: now.get(m.name)! }));
      if (token) {
        say(`click: undo ${out.map((m) => m.name.slice(5)).join(',')}`);
        doing.push(call('messages.undo', { undoToken: token }).catch(() => undefined));
      } else if (out.length > 0) click(out, via ? 'Shopping' : pick(['INBOX', 'Projects']));
      const wanted = new Map(out.map((m) => [m.name, token || via ? null : mails.get(m.name)!.at]));
      if (via) {
        say('click: delete Shopping');
        for (const m of [...rows('Shopping').map((x) => x.subject), ...on('Shopping').map((x) => x.name)]) Object.assign(mails.get(m)!, { chosen: true, mayDie: true, at: null });
        doing.push(call('folders.delete', { folderId: row('Shopping')!.id }).catch(() => undefined));
      }
      doing.push(empty(p).done);
      for (const [name, at] of wanted) Object.assign(mails.get(name)!, { chosen: true, mayDie: false, at });
      if (rnd() < 0.4) {
        const late = some(visible().filter((m) => !wanted.has(m.name) && m.path !== 'Shopping' && !mails.get(m.name)!.mayDie), 0.3);
        if (late.length > 0) click(late, p);
      }
      if (rnd() < 0.5) await new Promise((x) => setTimeout(x, Math.floor(rnd() * 8)));
      hold.release();
      if (rnd() < 0.3) srv.dropConnections();
      if (slow) {
        ran.clicks++;
        if (token) ran.undone++;
        if (via) ran.viaFolder++;
      }
      await Promise.all(doing);
    }],
    [2, clean],
    [1, async () => {
      const list = rows('INBOX').filter((m) => !asleep(m.id)).map((m) => ({ id: m.id, name: m.subject, path: 'INBOX' }));
      const out = some(list, 0.3);
      const s = await call<SelectionSnapshot>('selection.create', { scope: { kind: 'folder', folderId: row('INBOX')!.id }, unreadOnly: false, grouped: false });
      const end = await job('selection.apply', { selectionId: s.selectionId, action: { type: 'delete' }, excludeIds: out.map((m) => m.id) });
      say(`select all but ${out.map((m) => m.name.slice(5)).join(',')}: ${end.done}`);
      const inTrash = new Set(rows(TRASH).map((m) => m.subject));
      const chosen = list.filter((m) => !out.some((o) => o.id === m.id));
      moved(chosen, TRASH, end.undoToken);
      for (const m of chosen) if (!inTrash.has(m.name)) mails.get(m.name)!.at = null; // the folder was read anew in the meantime
    }],
    [4, async () => {
      if (steps.length === 0) return;
      const s = steps.splice(Math.floor(rnd() * steps.length), 1)[0]!;
      const r = await call<UndoRes>('messages.undo', { undoToken: s.token }).catch((e: { appError?: { code: string; retryable?: boolean } }) => {
        if (!['NOT_FOUND', 'HOST_UNREACHABLE'].includes(e.appError?.code ?? '')) throw e;
        if (e.appError!.retryable) steps.push(s); // the token must still work
        return { restored: [] } as UndoRes;
      });
      if (r.later || r.unsure) steps.push(s);
      if (r.asked !== undefined) expect(r.asked).toBe(r.restored.length + r.gone! + r.later! + r.unsure!);
      for (const id of r.restored) {
        // (A row that was made again has another id: find the mail by its name.)
        const subject = engine.ctx.messages.row(id)?.subject; // (null: it is being read from the server again)
        const m = [...s.from.values()].find((x) => x.name === subject);
        // Gmail puts it back in the folder it was taken from: that can be All Mail.
        const path = all ? engine.ctx.folders.row(engine.ctx.messages.row(id)?.folder_id ?? -1)?.path : m?.path;
        if (m) Object.assign(mails.get(m.name)!, { at: path && row(path) && path !== 'Shopping' && path !== all ? path : null, mayDie: false });
      }
      if (r.restored.length > 0) for (const m of s.from.values()) if (!r.restored.some((id) => engine.ctx.messages.row(id)?.subject === m.name) && mails.get(m.name)!.at === TRASH) mails.get(m.name)!.at = null;
      say(`undo: ${r.restored.length} of ${s.from.size}${r.later || r.unsure ? `, ${r.later}+${r.unsure} later` : ''}`);
    }],
    [3, async () => {
      // The phone flags or unflags a mail.
      const p = pick(paths().filter((x) => x !== all));
      const m = pick(on(p));
      if (!m) return;
      const flag = pick(['\\Flagged', '\\Flagged', '\\Answered']);
      const { flags } = mails.get(m.name)!;
      const add = !flags.has(flag);
      const oursWins = flag === '\\Flagged' && starWaits(m.name);
      // Without MOVE a mail can be in two folders for a while, and then the flag is only on one of the two.
      if (kind === 'noMove' && whereOnServer(m.name).length > 1) twoOfIt.add(m.name);
      if (oursWins) say('(ours is sent later)');
      else if (add) flags.add(flag);
      else flags.delete(flag);
      say(`phone ${add ? 'sets' : 'takes'} ${flag} ${m.name}`);
      for (const x of all ? paths() : [p]) {
        const box = srv.mailbox(x) as unknown as { HIGHESTMODSEQ?: number; messages: { raw: unknown; flags: string[]; MODSEQ?: number }[] };
        for (const c of box.messages) {
          if (nameIn(c.raw) !== m.name) continue;
          c.flags = [...c.flags.filter((f) => f !== flag), ...(add ? [flag] : [])];
          c.MODSEQ = box.HIGHESTMODSEQ = (box.HIGHESTMODSEQ ?? 1) + 1;
        }
      }
    }],
    [2, async () => {
      say('answers get lost');
      srv.loseAnswers(kind === 'noMove' ? ['UID COPY', 'UID EXPUNGE'] : ['UID MOVE'], 1);
    }],
    [2, async () => {
      const code = refuses && rnd() < 0.7 ? undefined : 'INUSE';
      say(`the server says ${code ? 'not now' : 'no'}`);
      srv.rejectNext([kind === 'noMove' ? 'UID COPY' : 'UID MOVE'], { times: 1 + Math.floor(rnd() * 3), text: 'No.', ...(code ? { code } : {}) });
    }],
    [2, async () => {
      const p = rubbish();
      if (rnd() < 0.5) {
        // Right behind moves into it that did not run yet.
        if (online) await net(false);
        const list = some(visible(), 0.3);
        await call('messages.apply', { messageIds: list.map((m) => m.id), action: { type: p === TRASH ? 'delete' : 'spam' } });
        moved(list, p);
        say(`offline, ${list.map((m) => m.name.slice(5)).join(',')} to ${p}${refuses ? ', the server will say no' : ''}`);
        if (refuses) srv.rejectNext([kind === 'noMove' ? 'UID COPY' : 'UID MOVE'], { times: 2, text: 'No.' });
      }
      await empty(p).done;
    }],
    [2, async () => {
      const p = pick(paths().filter((x) => x !== all));
      say(`${p} is rebuilt`);
      const now = on(p).map((m) => ({ ...rawOf.get(m.name)!, flags: [...m.flags].filter((f) => f !== '\\Recent') }));
      for (const m of on(p)) if (m.flags.includes('\\Deleted')) cutOff.add(m.name);
      srv.resetMailbox(p, now.reverse());
      srv.dropConnections(); // a server can not do this under an open connection
    }],
    [2, async () => {
      say(online ? 'offline' : 'online');
      await net(!online);
    }],
    [2, async () => {
      if (online) void engine.sessions.get(acc).syncFolderById(row(pick(['INBOX', 'Projects', TRASH]))!.id).catch(() => undefined);
    }],
    [1, async () => {
      const f = row('Shopping');
      if (!f) return;
      for (const m of rows('Shopping')) {
        const mail = mails.get(m.subject)!;
        mail.chosen = true;
        mail.at = null;
      }
      let name = 'Shopping';
      if (rnd() < 0.5) {
        name = 'Shop';
        say('rename Shopping, and make a new folder');
        await call('folders.rename', { folderId: f.id, newName: name }).catch(() => undefined);
        if (row(name) && rnd() < 0.7) await clean();
        await call('folders.create', { accountId: acc, name: 'Fresh', parentPath: null }).catch(() => undefined);
        if (!row(name)) return;
      }
      say(`delete ${name} (${rows(name).map((m) => m.subject.slice(5)).join(',')})`);
      // Mail that is on its way into the folder goes back; what is in it and shown there is deleted with it.
      const shown = new Set(rows(name).map((m) => m.subject));
      const inIt = () => ['Shopping', 'Shop'].forEach((p) => on(p).forEach((m) => shown.has(m.name) && (mails.get(m.name)!.mayDie = true)));
      inIt();
      const deleted = call('folders.delete', { folderId: f.id }).catch(() => undefined);
      for (let i = 0; i < 3000 && row(name)?.id === f.id; i++) await new Promise((r) => setTimeout(r, 1)).then(inIt);
      await deleted;
    }],
    [2, async () => {
      const p = pick(['INBOX', 'Projects', 'Shopping', 'Shopping', TRASH]);
      if (!online || !row(p)) return;
      const work = newGapWork();
      const run = gap(p, work).then((a) => say(`(missing mail in ${p}: ${a}, ${work.found} found)`), () => undefined);
      if (rnd() < 0.5) await run;
    }],
    [1, async () => {
      const m = pick(visible());
      if (!m || m.path === 'Shopping') return;
      say(`pin ${m.name}`);
      engine.ctx.db.prepare('UPDATE message SET pinned_at = 5 WHERE id = ?').run(m.id);
      marks.set(m.name, { ...marks.get(m.name), pin: true });
    }],
    [2, () => new Promise((r) => setTimeout(r, Math.floor(rnd() * 60)))],
  ];
  const wheel = actions.flatMap(([n, f]) => Array.from({ length: n }, () => f));
  const map = () => paths().map((p) => `${p}: ${on(p).map((m) => m.name.slice(5)).join(',')}`).join(' | ');
  say(map());
  try {
    for (let i = 0; i < STEPS; i++) {
      await pick(wheel)();
      if (rnd2() < 0.4) await mark();
      if (kind !== 'noMove' && rnd3() < 0.1) deleteBreaksOff();
      if (keepsFirst && i > 3 && rnd2() < 0.4) await again();
      if (keepsFirst && i === 3) {
        say('from now on it does not let us delete');
        srv.rejectNext(['UID STORE'], { code: 'NOPERM', times: 1e6, when: (c) => JSON.stringify(c.attributes).includes('\\\\Deleted') });
      }
      if (process.env['RANDOM_MAP']) say(`    ${map()}`);
    }

    // ---------- the end: everything gets through ----------
    say('end');
    srv.allowCommands();
    if (!online) await net(true);
    await waitFor('queue empty', async () => {
      await engine.actions.flush(acc);
      return engine.actions.count(acc) === 0;
    });
    // (See cutOff: the server has it marked as deleted, and then nobody shows it.)
    // A server that copied a mail and only marks the first one as deleted, for ever: that counts as moved.
    const isMarked = (m: { flags: Iterable<string> }) => [...m.flags].includes('\\Deleted');
    const copyLives = (name: string) => paths().some((p) => on(p).some((x) => x.name === name && !isMarked(x)));
    const half = (m: { name: string; flags: Iterable<string> }) =>
      isMarked(m) && ((cutOff.has(m.name) && mails.get(m.name)!.mayDie) || (keepsFirst && (mails.get(m.name)!.mayDie || copyLives(m.name))));
    const live = (path: string) => on(path).filter((m) => !half(m));
    // Nothing waits any more, so nothing else is hidden (a sync would not always notice).
    const hidden = engine.ctx.db.prepare('SELECT subject FROM message WHERE flag_deleted = 1').pluck().all() as string[];
    expect(hidden.filter((name) => !paths().some((x) => on(x).some((m) => m.name === name && half(m))))).toEqual([]);
    const same = () =>
      (!all || !on(TRASH).some((m) => whereOnServer(m.name).length > 1)) &&
      paths().filter((p) => p !== all).every((p) => JSON.stringify(rows(p).map((m) => m.subject).sort()) === JSON.stringify(live(p).map((m) => m.name).sort()));
    const shown = async () => {
      if (engine.sessions.statuses()[0]?.state !== 'online') return false;
      gmailRules();
      for (const p of paths()) if (row(p) && p !== all) await engine.sessions.get(acc).syncFolderById(row(p)!.id).catch(() => undefined);
      return same();
    };
    // A copy that stays because the server does not let us delete it can be found by the app's own check for missing mail
    // only (it runs 15 seconds after a sync; here it is off until now). So can mail that the app could not read again when
    // its place in the folder was not known any more: the app asks for that check itself then.
    const early = (keepsFirst || asked.check) && !(await waitFor('the same', shown, 2_000).then(() => true, () => false));
    if (early) {
      byCheck.push(seed);
      engine.ctx.gapCheckDelayMs = 30;
      engine.ctx.gapPauseMs = 1;
    }
    await waitFor('this PC and the server show the same', shown, 15_000).catch(() => {
      const show = (f: (p: string) => string[]) => Object.fromEntries(paths().map((p) => [p, f(p).sort()]));
      expect(show((p) => rows(p).map((m) => m.subject))).toEqual(show((p) => live(p).map((m) => m.name)));
    });

    // A star that waited until its mail was read again goes out now.
    await waitFor('queue empty again', async () => {
      await engine.actions.flush(acc);
      return engine.actions.count(acc) === 0;
    });

    // Nothing is missing here, and the check for missing mail brings no second copy.
    for (const p of paths()) {
      if (p === all || !row(p) || row(p)!.uidnext === null) continue;
      const work = newGapWork();
      await waitFor(`${p} checked`, async () => (await gap(p, work).catch(() => 'later')) === 'done');
      expect([p, 'missing', work.found]).toEqual([p, 'missing', 0]);
      expect([p, rows(p).map((m) => m.subject).sort()]).toEqual([p, live(p).map((m) => m.name).sort()]);
    }

    for (const [name, m] of mails) {
      const at = whereOnServer(name).filter((p) => p !== all);
      const copies = paths().filter((p) => p !== all).flatMap((p) => on(p)).filter((x) => x.name === name);
      const anywhere = whereOnServer(name).length;
      if (!m.mayDie) expect([name, 'is there', anywhere > 0]).toEqual([name, 'is there', true]);
      if (copies.length > 1 && keepsFirst) twoOfIt.add(name);
      if (!twoOfIt.has(name)) expect([name, 'once', copies.length <= 1]).toEqual([name, 'once', true]);
      if (!m.chosen) expect([name, at]).toEqual([name, [m.home]]);
      const mine = marks.get(name);
      if (!m.chosen && mine && !m.mayDie) {
        const r = engine.ctx.db.prepare('SELECT pinned_at, snoozed_until FROM message WHERE subject = ? AND folder_id = ?').raw().get(name, row(m.home)!.id);
        expect([name, r]).toEqual([name, [mine.pin ? 5 : null, mine.sleep ? until : null]]);
      }
      if (m.at !== null && !refuses && !keepsFirst && !m.mayDie && !twoOfIt.has(name)) expect([name, at]).toEqual([name, [m.at]]);
      if (copies[0] && !twoOfIt.has(name)) {
        const known = (f: string) => f === '\\Answered' || (f === '\\Flagged' && !bothAtOnce.has(name));
        expect([name, [...copies[0].flags].filter(known).sort()]).toEqual([name, [...m.flags].filter(known).sort()]);
      }
    }
    for (const p of paths().filter((x) => x !== all)) {
      const real = new Map(on(p).map((m) => [m.uid, m.name]));
      for (const m of rows(p)) expect([p, m.subject, real.get(engine.ctx.messages.row(m.id)!.uid)]).toEqual([p, m.subject, m.subject]);
    }
    // The History: what it lists as "in Trash" and nobody touched since is in Trash.
    for (const e of (await call<CleanupLogRes>('cleanupLog.list', {})).items) {
      expect(e.count).toBeGreaterThanOrEqual(e.asked);
      const open = engine.ctx.db.prepare('SELECT subject FROM cleanup_item WHERE log_id = ? AND state = 0').pluck().all(e.id) as string[];
      for (const s of open) if (mails.get(s)!.at === null && !mails.get(s)!.mayDie) say(`history ${e.id}: ${s} is in ${whereOnServer(s).join('+')}`);
    }
  } catch (e) {
    say(map());
    throw new Error(`${(e as Error).message}\n--- what happened ---\n${said.join('\n')}`, { cause: e });
  }
});
