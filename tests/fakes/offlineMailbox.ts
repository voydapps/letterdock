// The real engine on a made-up mailbox, without any server: every change waits in the queue. Fast, so tests
// can try many random mailboxes.
import { createEngine, type Engine } from '../../src/engine/engine';
import { openDatabase, type Db } from '../../src/engine/db/connection';
import { nullLogger } from '../../src/engine/logger';
import type { HeaderInput } from '../../src/engine/db/repos/messageRepo';
import { DEFAULT_SETTINGS } from '../../src/main/settings';
import type { AppEvent, AppSettings, FolderRole, JobProgress } from '../../src/shared/ipc';
import { header, makeAccount } from '../helpers';

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const FOLDERS: [string, FolderRole | null][] = [
  ['INBOX', 'inbox'],
  ['Sent', 'sent'],
  ['Drafts', 'drafts'],
  ['Trash', 'trash'],
  ['Junk', 'junk'],
  ['Archive', 'archive'],
  ['Projects', null],
  ['Shopping', null],
];

export interface OfflineMailbox {
  engine: Engine;
  db: Db;
  events: AppEvent[];
  settings: AppSettings;
  call<T>(channel: string, req?: unknown): Promise<T>;
  addAccount(id: string, o?: { gmail?: boolean; noTrash?: boolean }): void;
  folder(accountId: string, path: string): number;
  add(accountId: string, path: string, h: Partial<HeaderInput>): number;
  /** Many at once: thousands of single ones take long. */
  addAll(accountId: string, list: { path: string; h: Partial<HeaderInput> }[]): void;
  /** Everything that matters about every message, by id. */
  state(): Map<number, string>;
  /** Start a job and wait for its last event. */
  job(channel: string, req: Record<string, unknown>): Promise<JobProgress>;
  /** Run `fn` once, right after the first part of a big change that did something. Not by a timer: that can be late. */
  afterFirstPart(fn: () => void): void;
  close(): Promise<void>;
}

let jobs = 0;

export function offlineMailbox(o: { now?: () => number; db?: Db; settings?: Partial<AppSettings> } = {}): OfflineMailbox {
  const db = o.db ?? openDatabase(':memory:');
  const events: AppEvent[] = [];
  const listeners = new Set<(e: AppEvent) => void>();
  const settings: AppSettings = { ...DEFAULT_SETTINGS, ...o.settings };
  const engine = createEngine({
    dataDir: '',
    db,
    send: (e) => {
      events.push(e);
      for (const l of [...listeners]) l(e);
    },
    log: nullLogger(),
    settings: () => settings,
    secrets: {
      getCredential: async () => ({ kind: 'password', password: 'x' }),
      set: async () => undefined,
      delete: async () => undefined,
      peekOAuthSession: () => Promise.reject(new Error('no')),
      adoptOAuthSession: () => Promise.reject(new Error('no')),
    },
    now: o.now,
    online: false,
    actionRetryDelaysMs: [],
  });
  const { ctx } = engine;
  let uid = 0;
  const box: OfflineMailbox = {
    engine,
    db,
    events,
    settings,
    call: <T>(channel: string, req?: unknown) => engine.handle(channel, req) as Promise<T>,
    addAccount(id, a = {}) {
      ctx.accounts.insert(makeAccount({ id, email: `me@${id}.example`, username: id, ...(a.gmail ? { provider: 'gmail' } : {}) }), 1);
      const folders = FOLDERS.filter(([, r]) => !(a.noTrash && r === 'trash')).map(([p, r]): [string, FolderRole | null] =>
        a.gmail && r === 'archive' ? ['All Mail', 'all'] : [p, r],
      );
      ctx.folders.syncListed(
        id,
        folders.map(([path, role]) => ({ path, name: path, delimiter: '/', role, subscribed: true, selectable: true })),
      );
      db.prepare('UPDATE folder SET uidvalidity = 7, uidnext = 1000000 WHERE account_id = ?').run(id);
    },
    folder(accountId, path) {
      const f = ctx.folders.rowByPath(accountId, path);
      if (!f) throw new Error(`no folder ${path}`);
      return f.id;
    },
    add(accountId, path, h) {
      const n = ++uid;
      const res = ctx.messages.upsertHeaders([header({ uid: n, folderId: box.folder(accountId, path), accountId, ...h })]);
      return res.added[0]!;
    },
    addAll(accountId, list) {
      const at = new Map([...new Set(list.map((x) => x.path))].map((p) => [p, box.folder(accountId, p)]));
      ctx.messages.upsertHeaders(list.map(({ path, h }) => header({ uid: ++uid, folderId: at.get(path)!, accountId, ...h })));
    },
    state() {
      const rows = db
        .prepare(
          `SELECT id, folder_id, uid, message_id, flag_seen, flag_flagged, flag_deleted, pinned_at, snoozed_until FROM message`,
        )
        .all() as { id: number }[];
      return new Map(rows.map((r) => [r.id, JSON.stringify(r)]));
    },
    job(channel, req) {
      const jobId = (req["jobId"] as string | undefined) ?? `job-${++jobs}`;
      return new Promise((resolve, reject) => {
        const on = (e: AppEvent) => {
          if (e.type !== 'job:progress' || e.jobId !== jobId || !e.finished) return;
          listeners.delete(on);
          resolve(e);
        };
        listeners.add(on);
        engine.handle(channel, { ...req, jobId }).catch(reject);
      });
    },
    afterFirstPart(fn) {
      const { actions } = engine;
      const real = actions.applyPart;
      actions.applyPart = async (...a) => {
        const r = await real.apply(actions, a);
        if (r.res.succeeded.length > 0 && actions.applyPart !== real) {
          actions.applyPart = real;
          fn();
        }
        return r;
      };
    },
    async close() {
      await engine.shutdown().catch(() => undefined);
    },
  };
  return box;
}

/** Ids whose state differs between two moments (also rows that came or went). */
export function changedIds(before: Map<number, string>, after: Map<number, string>): number[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter((id) => before.get(id) !== after.get(id)).sort((a, b) => a - b);
}
