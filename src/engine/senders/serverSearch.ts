// "Look on the server too" (DESIGN-SPEC 0.8 C1): the headers of older mail from some senders, so a clean-up can
// take it. The server searches for a piece of text, so every hit is compared with the exact address here.
import type { ImapFlow } from 'imapflow';
import type { AccountId, CleanupServerRes, FolderId } from '../../shared/ipc';
import { toAppError } from '../../shared/errors';
import type { EngineContext } from '../context';
import type { FolderRow } from '../db/repos/folderRepo';
import { uidsAreValid } from '../imap/findByMessageId';
import { fetchedToHeader } from '../imap/parse';
import type { SessionManager } from '../imap/sessionManager';
import { chunk, FETCH_BATCH } from '../imap/syncDiff';
import { fetchHeaders, learnContacts } from '../imap/syncFolder';
import type { JobControl, JobEnd } from '../messages/jobs';
import { senderAddress } from './senderMail';

/** Newest messages per account that one search takes. */
export const SERVER_MAX = 2000;

export class ServerSearch {
  constructor(
    private readonly ctx: EngineContext,
    private readonly sessions: SessionManager,
    /** Accounts where All Mail holds everything. */
    private readonly gmail: () => ReadonlySet<AccountId>,
  ) {}

  private folders(accountId: AccountId): FolderRow[] {
    const rows = this.ctx.folders
      .rowsForAccount(accountId)
      .filter((f) => f.selectable === 1 && (f.role === null || f.role === 'inbox' || f.role === 'archive' || f.role === 'all'))
      .filter((f) => !this.ctx.pendingOps?.isFolderPending?.(accountId, f.id));
    const all = rows.find((f) => f.role === 'all');
    return all && this.gmail().has(accountId) ? [all] : rows;
  }

  async run(addresses: string[], accountIds: AccountId[], ctl: JobControl): Promise<{ res: CleanupServerRes; end: JobEnd }> {
    const wanted = new Set(addresses.map(senderAddress).filter(Boolean));
    const todo = accountIds.map((id) => ({ id, folders: this.folders(id) }));
    const total = todo.reduce((n, t) => n + t.folders.length, 0);
    let done = 0;
    ctl.progress({ done, total });
    const perAccount = await Promise.all(
      todo.map(async ({ id, folders }): Promise<CleanupServerRes['perAccount'][number]> => {
        let found = 0;
        let more = false;
        try {
          for (const f of folders) {
            if (ctl.cancelled) break;
            const r = await this.sessions.get(id).run('user', (c) => this.searchFolder(c, f, wanted, SERVER_MAX - found, ctl));
            found += r.found;
            more ||= r.more;
            ctl.progress({ done: ++done, total });
          }
          return { accountId: id, found, more };
        } catch (e) {
          return { accountId: id, found, more, error: toAppError(e) };
        }
      }),
    );
    const res: CleanupServerRes = { found: perAccount.reduce((n, a) => n + a.found, 0), perAccount, stopped: ctl.cancelled };
    const failed = perAccount.filter((a) => a.error).length;
    return { res, end: { done, total, failed, ...(ctl.cancelled ? { stopped: true } : {}) } };
  }

  private async searchFolder(
    c: ImapFlow,
    folder: FolderRow,
    wanted: ReadonlySet<string>,
    max: number,
    ctl: JobControl,
  ): Promise<{ found: number; more: boolean }> {
    const mb = await c.mailboxOpen(this.ctx.pendingOps?.serverPath?.(folder) ?? folder.path, { readOnly: true });
    if (mb.exists === 0) return { found: 0, more: false };
    // Gmail's All Mail is never synced; every other folder is, and a rebuilt one waits for its sync.
    const synced = !(folder.role === 'all' && this.gmail().has(folder.account_id));
    if (!uidsAreValid(this.ctx, folder, Number(mb.uidValidity), synced)) return { found: 0, more: false };
    const uids = new Set<number>();
    for (const address of wanted) {
      for (const u of (await c.search({ from: address }, { uid: true })) || []) uids.add(u);
    }
    const missing = [...uids].filter((u) => this.ctx.messages.idAt(folder.id, u) === null).sort((a, b) => b - a);
    let found = 0;
    for (const part of chunk(missing.slice(0, Math.max(0, max)), FETCH_BATCH)) {
      if (ctl.cancelled) break;
      const rows = (await fetchHeaders(c, part))
        .map((m) => fetchedToHeader(folder.account_id, folder.id, m))
        .filter((h) => wanted.has(senderAddress(h.from?.address)));
      const { added } = this.ctx.messages.upsertHeaders(rows);
      found += added.length;
      learnContacts(this.ctx, added);
      this.tell(folder.id, added);
    }
    return { found, more: missing.length > Math.max(0, max) };
  }

  private tell(folderId: FolderId, added: number[]): void {
    if (added.length === 0) return;
    this.ctx.folders.recomputeCounts(folderId);
    this.ctx.hub.changed({ folderIds: [folderId], added });
  }
}
