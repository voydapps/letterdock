// After a send: bring the copy in the Sent folder to this PC soon, not at the next regular sync. Gmail and
// Outlook put the copy there themselves, some seconds later, and nobody tells us when.
//
// This only syncs the Sent folder. It knows nothing about the Outbox, and nothing waits for it: when it cannot
// look (offline, the app closes, no Sent folder), or the copy does not come, the regular sync finds the mail.
import type { EngineContext } from '../context';
import type { SessionManager } from '../imap/sessionManager';

/** The first look, and the pauses before the next ones. After the last one it stops. */
const LOOK_AFTER_MS = [2000, 5000, 15_000, 45_000];

interface Mail {
  /** Looks so far, and when the next one is due (monotonic clock). */
  looks: number;
  at: number;
}
/** One per account. */
interface Watch {
  /** By Message-ID. */
  mails: Map<string, Mail>;
  timer: ReturnType<typeof setTimeout> | null;
  looking: boolean;
}

export class SentWatch {
  private watches = new Map<string, Watch>();
  private stopped = false;

  constructor(
    private readonly ctx: EngineContext,
    private readonly sessions: SessionManager,
  ) {}

  /** The server took this mail, and its copy is in Sent or will be. Never throws. */
  expect(accountId: string, messageId: string): void {
    if (this.stopped) return;
    try {
      let w = this.watches.get(accountId);
      if (!w) this.watches.set(accountId, (w = { mails: new Map(), timer: null, looking: false }));
      w.mails.set(messageId, { looks: 0, at: performance.now() + this.delays[0]! });
      this.plan(accountId, w);
    } catch (e) {
      this.failed(e);
    }
  }

  start(): void {
    this.stopped = false;
  }

  /** The app closes: forget everything. A look that runs now is not waited for. */
  stop(): void {
    this.stopped = true;
    for (const w of this.watches.values()) if (w.timer) clearTimeout(w.timer);
    this.watches.clear();
  }

  private get delays(): readonly number[] {
    return this.ctx.sentSyncDelaysMs ?? LOOK_AFTER_MS;
  }

  /** One timer for all mails of the account: for the one that is due first. */
  private plan(accountId: string, w: Watch): void {
    if (w.looking) return; // it plans the next look itself
    if (w.timer) clearTimeout(w.timer);
    const at = Math.min(...[...w.mails.values()].map((m) => m.at));
    w.timer = setTimeout(() => {
      w.timer = null;
      void this.look(accountId, w);
    }, Math.max(0, at - performance.now()));
    w.timer.unref?.();
  }

  private async look(accountId: string, w: Watch): Promise<void> {
    w.looking = true;
    try {
      this.dropFound(accountId, w);
      const sent = this.ctx.folders.rowByRole(accountId, 'sent');
      const session = this.sessions.has(accountId) ? this.sessions.get(accountId) : null;
      if (!sent || sent.selectable !== 1 || !session?.isReady()) w.mails.clear();
      if (w.mails.size === 0) return;
      // Mails sent in a row share a look: it also counts for a mail that has at most half its pause left.
      // The others keep their own time, so later mails do not use up the looks of an earlier one.
      const now = performance.now();
      const due = [...w.mails].filter(([, m]) => m.at - now <= this.delays[m.looks]! / 2);
      // (A sync that runs already is shared: there is never more than one of a folder.)
      await session!.syncFolderById(sent!.id, 'sync').catch(() => undefined);
      if (this.stopped) return;
      this.dropFound(accountId, w);
      for (const [id, m] of due) {
        const pause = this.delays[++m.looks];
        if (pause === undefined) w.mails.delete(id);
        else m.at = performance.now() + pause;
      }
    } catch (e) {
      w.mails.clear();
      this.failed(e);
    } finally {
      w.looking = false;
      if (this.watches.get(accountId) === w) {
        if (w.mails.size > 0) this.plan(accountId, w);
        else this.watches.delete(accountId);
      }
    }
  }

  private failed(e: unknown): void {
    this.ctx.log.debug({ err: String((e as Error)?.message ?? e) }, 'could not look for a sent mail');
  }

  /** Forget the mails that are in the Sent folder here. */
  private dropFound(accountId: string, w: Watch): void {
    const there = this.ctx.db.prepare(
      `SELECT 1 FROM message m JOIN folder f ON f.id = m.folder_id
        WHERE m.message_id = ? AND f.account_id = ? AND f.role = 'sent' AND m.uid > 0 LIMIT 1`,
    );
    for (const id of w.mails.keys()) if (there.get(id, accountId)) w.mails.delete(id);
  }
}
