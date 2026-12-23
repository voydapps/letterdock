// Random folder changes without a connection: create, rename, delete, mail moved in and out, subfolders, and only a few
// names, so that they collide all the time. After every step this PC shows what the user did. When everything is sent,
// the server has the same folders with the same mail, and no change met a surprise there.
// Pins, stars and snoozes stay with their mail. In every second round the server refuses some of the renames for good:
// then a folder can have another name than the user gave it, and it still is the same folder with the same mail.
import pino from 'pino';
import { afterEach, expect, it } from 'vitest';
import type { ApplyActionRes } from '../../src/shared/ipc';
import { createHarness, waitFor, waitForInboxCursors, type Harness } from '../fakes/engineHarness';
import { rawMessage, startFakeImap, type FakeImapServer } from '../fakes/fakeImapServer';
import { mulberry32 } from '../fakes/offlineMailbox';

const SEEDS = Number(process.env['RANDOM_SEEDS'] ?? 40);
const FROM = Number(process.env['RANDOM_FROM'] ?? 1);
const NAMES = ['A', 'B', 'C'];
const ROUNDS = 2;
const STEPS = 12;
let server: FakeImapServer | null = null;
let h: Harness | null = null;
afterEach(async () => {
  await h?.cleanup();
  await server?.close().catch(() => undefined);
  h = server = null;
});

it.each(Array.from({ length: SEEDS }, (_, i) => FROM + i))(
  'random folders %i',
  { timeout: 60_000 },
  async (seed) => {
    const rnd = mulberry32(seed * 7_919);
    const pick = <T>(l: readonly T[]): T => l[Math.floor(rnd() * l.length)]!;
    /** For what was added later: the steps of a seed stay what they were. */
    const rnd2 = mulberry32(seed * 104_729);
    const said: string[] = [];
    const start = Date.now() - 86_400_000;
    let n = 0;
    const some = (count: number) =>
      Array.from({ length: count }, () => ({
        raw: rawMessage({
          subject: `M${++n}`,
          messageId: `<m${n}@x>`,
          date: new Date(start + n * 60_000),
        }),
      }));
    server = await startFakeImap({ inbox: some(3), folders: { A: some(2), B: some(2) } });
    const srv = server;
    (srv.raw as unknown as { createMailbox(path: string): void }).createMailbox('A/B');
    srv.deliver('A/B', some(1)[0]!);
    const errors: string[] = [];
    h = await createHarness(srv, {
      log: pino({ level: 'error' }, { write: (s: string) => void errors.push(s) }),
    });
    const { engine } = h;
    const acc = (await h.addAccount()).id;
    const synced = () =>
      engine.ctx.folders
        .rowsForAccount(acc)
        .every((x) => x.uidvalidity !== null || x.selectable !== 1);
    await waitFor(
      'all folders synced',
      () => engine.ctx.folders.rowsForAccount(acc).length > 7 && synced(),
    );
    await waitForInboxCursors(h, [acc]);
    // The other folders of the test server stay out of it.
    const fixed = new Set(
      engine.ctx.folders
        .rowsForAccount(acc)
        .map((f) => f.path)
        .filter((p) => p !== 'INBOX' && p !== 'Trash' && !/^[ABC](\/|$)/.test(p)),
    );

    const call = <T>(ch: string, req?: unknown) => engine.handle(ch, req) as Promise<T>;
    const nameIn = (raw: unknown) => /Subject: (.*)\r?\n/.exec(String(raw))![1]!;
    const show = (m: Map<string, string[]>) =>
      [...m].map(([path, l]) => `${path}: ${l.sort().join(' ')}`).sort();
    const onServer = () => {
      const c = [...srv.raw.connections][0]!;
      const all = Object.values(
        (
          c as unknown as {
            server: {
              folderCache: Record<
                string,
                { path: string; flags: string[]; messages: { raw: unknown; flags: string[] }[] }
              >;
            };
          }
        ).server.folderCache,
      );
      return show(
        new Map(
          all
            .filter((f) => !fixed.has(f.path) && !f.flags.includes('\\Noselect'))
            .map((f) => [f.path, f.messages.map((m) => nameIn(m.raw))]),
        ),
      );
    };
    const rows = () =>
      engine.ctx.folders
        .rowsForAccount(acc)
        .filter((f) => !fixed.has(f.path) && f.selectable === 1);
    const subjects = (folderId: number) =>
      engine.ctx.db
        .prepare('SELECT subject FROM message WHERE folder_id = ? AND flag_deleted = 0')
        .pluck()
        .all(folderId) as string[];
    const here = () => show(new Map(rows().map((f) => [f.path, subjects(f.id)])));

    // ---------- what the user sees ----------
    interface Box {
      path: string;
      mails: Set<string>;
    }
    /** By the id of the row here. */
    let boxes = new Map<number, Box>();
    /** Mail that was in its folder at the last sync: it is deleted with the folder. Other mail goes back. */
    let settled = new Map<string, number>();
    /** Made since the last sync. */
    const fresh = new Set<number>();
    // Pins and snoozes end when the user moves the mail; they are there again when it goes back because its new folder
    // is deleted, but for what he pinned or snoozed there since. A star stays.
    interface Marks {
      pin: number | null;
      until: number | null;
    }
    const until = Date.now() + 86_400_000;
    const none: Marks = { pin: null, until: null };
    const marks = new Map<string, Marks>();
    const stars = new Set<string>();
    /** Where the server has mail that was moved since, and what it had there. */
    const origin = new Map<string, Marks & { box: number }>();
    const left = (m: string, from: number, to: number) => {
      const o = origin.get(m);
      if (o?.box === to) origin.delete(m);
      else if (!o) origin.set(m, { box: from, ...(marks.get(m) ?? none) });
      marks.delete(m);
    };
    const wentBack = (m: string, to: number) => {
      const o = origin.get(m);
      const now = marks.get(m) ?? none;
      marks.delete(m);
      const inTrash = boxes.get(to)?.path === 'Trash'; // (nothing new follows it there)
      if (o?.box === to) marks.set(m, inTrash ? { pin: o.pin, until: o.until } : { pin: now.pin ?? o.pin, until: now.until ?? o.until });
      origin.delete(m);
    };
    const folderGone = (id: number) => {
      for (const [m, o] of origin) if (o.box === id) origin.delete(m); // (its number can be another folder's soon)
    };
    const marksHere = () =>
      engine.ctx.db
        .prepare(
          'SELECT subject, pinned_at, snoozed_until, flag_flagged FROM message WHERE flag_deleted = 0 ORDER BY subject',
        )
        .raw()
        .all();
    const marksModel = () =>
      [...boxes.values()]
        .flatMap((b) => [...b.mails])
        .sort((a, b) => (a < b ? -1 : 1))
        .map((m) => {
          const { pin, until: u } = marks.get(m) ?? none;
          return [m, pin, u, stars.has(m) ? 1 : 0];
        });
    const mark = async () => {
      const all = [...boxes.values()].flatMap((b) => [...b.mails]);
      if (all.length === 0) return;
      const m = all[Math.floor(rnd2() * all.length)]!;
      const id = engine.ctx.db
        .prepare('SELECT id FROM message WHERE subject = ? AND flag_deleted = 0')
        .pluck()
        .get(m) as number;
      const what = Math.floor(rnd2() * 3);
      said.push(`${['pin', 'star', 'snooze'][what]} ${m}`);
      if (what === 0) {
        engine.ctx.db.prepare('UPDATE message SET pinned_at = 5 WHERE id = ?').run(id);
        marks.set(m, { ...(marks.get(m) ?? none), pin: 5 });
      } else if (what === 1) {
        const flagged = !stars.delete(m);
        if (flagged) stars.add(m);
        await call('messages.apply', { messageIds: [id], action: { type: 'flag', flagged } });
      } else {
        const r = await call<{ snoozed: number[] }>('snooze.set', { messageIds: [id], until }); // (not in Trash)
        if (r.snoozed.length > 0) marks.set(m, { ...(marks.get(m) ?? none), until });
      }
    };
    const starsOnServer = () => {
      const c = [...srv.raw.connections][0] as unknown as {
        server: { folderCache: Record<string, { messages: { raw: unknown; flags: string[] }[] }> };
      };
      return Object.values(c.server.folderCache)
        .flatMap((f) => f.messages)
        .filter((m) => m.flags.includes('\\Flagged'))
        .map((m) => nameIn(m.raw))
        .sort();
    };
    const learn = () => {
      fresh.clear();
      boxes = new Map(rows().map((f) => [f.id, { path: f.path, mails: new Set(subjects(f.id)) }]));
      settled = new Map([...boxes].flatMap(([id, b]) => [...b.mails].map((m) => [m, id] as const)));
    };
    const model = () => show(new Map([...boxes.values()].map((b) => [b.path, [...b.mails]])));
    /** (A folder that is only the place of others is not in the model.) */
    const paths = () => [
      ...[...boxes.values()].map((b) => b.path),
      ...engine.ctx.folders
        .rowsForAccount(acc)
        .flatMap((f) => (f.selectable === 1 ? [] : [f.path])),
    ];
    const taken = (path: string) => paths().includes(path);
    const folders = () => [...boxes].filter(([, b]) => b.path !== 'INBOX' && b.path !== 'Trash');
    /**
     * The test server makes a parent that is missing into a real folder when a folder below it gets a new name.
     * That empty folder is nothing the user asked for.
     */
    const asked = (list: string[]) => {
      const known = [...boxes.values()].map((b) => b.path);
      return list.filter(
        (l) =>
          !(
            l.endsWith(': ') &&
            !known.includes(l.slice(0, -2)) &&
            known.some((p) => p.startsWith(`${l.slice(0, -2)}/`))
          ),
      );
    };
    /** The change works, or it says that the name is taken: never anything else. */
    const change = async (ok: boolean, what: string, run: () => Promise<unknown>) => {
      said.push(ok ? what : `${what} (taken)`);
      if (ok) return run();
      await expect(run()).rejects.toMatchObject({
        appError: { code: 'INVALID_INPUT', message: 'A folder with this name already exists.' },
      });
      return null;
    };

    const create = async () => {
      const parent =
        rnd() < 0.4
          ? pick(folders().filter(([, b]) => !b.path.includes('/')))?.[1].path
          : undefined;
      const name = pick(NAMES);
      const path = parent ? `${parent}/${name}` : name;
      const made = (await change(!taken(path), `create ${path}`, () =>
        call('folders.create', { accountId: acc, name, parentPath: parent ?? null }),
      )) as { id: number } | null;
      if (!made) return;
      boxes.set(made.id, { path, mails: new Set() });
      fresh.add(made.id);
    };
    const rename = async () => {
      const f = pick(folders());
      if (!f) return;
      const [id, b] = f;
      const to = b.path.replace(/[^/]+$/, pick(NAMES));
      if (to === b.path) return;
      const from = b.path;
      if (
        !(await change(
          !paths().some((p) => p === to || p.startsWith(`${to}/`)),
          `rename ${from} to ${to}`,
          () => call('folders.rename', { folderId: id, newName: to.split('/').pop() }),
        ))
      )
        return;
      for (const x of boxes.values())
        if (x.path === from || x.path.startsWith(`${from}/`))
          x.path = to + x.path.slice(from.length);
    };
    const remove = async () => {
      const f = pick(folders());
      if (!f) return;
      const [id, b] = f;
      await change(true, `delete ${b.path}`, () => call('folders.delete', { folderId: id }));
      boxes.delete(id);
      folderGone(id);
      // A folder in it stays. When the parent was renamed before, it can have its old name again. Only when both were
      // never on the server, it goes too.
      const lost = [...b.mails];
      for (const [child, x] of [...boxes]) {
        if (!x.path.startsWith(`${b.path}/`)) continue;
        const now = engine.ctx.folders.row(child)?.path;
        if (now === undefined) {
          expect([x.path, fresh.has(id) && fresh.has(child)]).toEqual([x.path, true]);
          boxes.delete(child);
          folderGone(child);
          lost.push(...x.mails);
          continue;
        }
        expect(now.split('/').pop()).toBe(x.path.split('/').pop());
        x.path = now;
      }
      // Mail that was moved in goes back to where it came from. What was in it all the time is deleted.
      for (const m of lost) {
        const back = [...boxes].find(([x]) => subjects(x).includes(m));
        expect([m, back !== undefined]).toEqual([m, settled.get(m) !== id]);
        back?.[1].mails.add(m);
        if (back) wentBack(m, back[0]);
      }
    };
    const move = async () => {
      const from = pick([...boxes.values()].filter((b) => b.mails.size > 0));
      const fromId = [...boxes].find(([, b]) => b === from)?.[0];
      const [destFolderId, to] = pick([...boxes].filter(([, b]) => b !== from)) ?? [];
      if (!from || !to) return;
      const list = [...from.mails].filter(() => rnd() < 0.6);
      if (list.length === 0) return;
      const ids = list.map(
        (s) =>
          engine.ctx.db
            .prepare('SELECT id FROM message WHERE subject = ? AND flag_deleted = 0')
            .pluck()
            .get(s) as number,
      );
      const r = (await change(true, `move ${list.join(' ')} to ${to.path}`, () =>
        call('messages.apply', { messageIds: ids, action: { type: 'move', destFolderId } }),
      )) as ApplyActionRes;
      expect(r.failed).toEqual([]);
      for (const m of list) {
        from.mails.delete(m);
        to.mails.add(m);
        left(m, fromId!, destFolderId);
      }
    };
    const wheel = [create, create, rename, rename, rename, remove, move, move];

    learn();
    try {
      for (let round = 0; round < ROUNDS; round++) {
        await call('system.networkChanged', { online: false });
        await waitFor('offline', () => engine.sessions.statuses()[0]?.state === 'offline');
        said.push(`offline: ${model().join(' | ')}`);
        for (let i = 0; i < STEPS; i++) {
          await pick(wheel)();
          expect(here()).toEqual(model());
          expect(marksHere()).toEqual(marksModel());
          if (rnd2() < 0.4) await mark();
        }
        h.events.length = 0;
        const refuses = rnd2() < 0.5;
        if (refuses)
          srv.rejectNext(['RENAME'], { code: 'NOPERM', times: 1e6, when: () => rnd2() < 0.6 });
        await call('system.networkChanged', { online: true });
        await waitFor('queue empty', async () => {
          await engine.actions.flush(acc);
          return engine.actions.count(acc) === 0;
        });
        srv.allowCommands();
        const met = h.eventsOfType('folder:conflict');
        said.push(
          `online${met.map((e) => `, ${e.op} ${e.folderName} ${e.reason} ${e.resolvedName ?? ''}`).join('')}`,
        );
        if (refuses) {
          for (const e of met)
            expect([e, ['refused', 'exists'].includes(e.reason)]).toEqual([e, true]);
          // The names are what they could be. The folders are the same ones, and what is in them too.
          for (const [id, b] of boxes) {
            const now = engine.ctx.folders.row(id);
            expect([b.path, now !== null, subjects(id).sort()]).toEqual([
              b.path,
              true,
              [...b.mails].sort(),
            ]);
            b.path = now!.path;
          }
        } else expect(met).toEqual([]);
        expect(asked(onServer())).toEqual(model());
        expect(h.eventsOfType('action:failed')).toEqual([]);
        expect(h.eventsOfType('pending:dropped')).toEqual([]);
        expect(marksHere()).toEqual(marksModel());
        expect(errors).toEqual([]);
        origin.clear();
        await engine.sessions.get(acc).discoverFolders();
        for (const f of rows()) await engine.sessions.get(acc).syncFolderById(f.id);
        expect(asked(here())).toEqual(model());
        expect(marksHere()).toEqual(marksModel());
        expect(starsOnServer()).toEqual(
          [...stars].filter((m) => marksModel().some(([x]) => x === m)).sort(),
        );
        await waitFor('all folders synced', synced);
        learn();
      }
    } catch (e) {
      throw new Error(`${(e as Error).message}\n--- what happened ---\n${said.join('\n')}`, {
        cause: e,
      });
    }
  },
);
