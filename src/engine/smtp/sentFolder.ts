// The Sent folder as proof: is a message with this Message-ID there? Used after a crash or a broken
// connection, for normal and for scheduled mail.
import type { FolderRole } from '../../shared/ipc';
import { toAppError } from '../../shared/errors';
import type { EngineContext } from '../context';
import { isTransientRefusal } from '../imap/errors';
import type { SessionManager } from '../imap/sessionManager';

/** A connection that hangs must not hold up the user's "Send again" for minutes. */
const LOOK_TIMEOUT_MS = 20_000;

export class SentFolder {
  constructor(
    private readonly ctx: EngineContext,
    private readonly sessions: SessionManager,
  ) {}

  private ready(accountId: string): boolean {
    return this.sessions.has(accountId) && this.sessions.get(accountId).isReady();
  }

  /**
   * true: it is there, so it was sent. false: it is not there; that proves nothing (many servers keep no
   * copy, some change the Message-ID). null: could not look (offline, no such folder, the search failed).
   * `role`: look in another folder instead.
   */
  async has(accountId: string, messageId: string, role: FolderRole = 'sent'): Promise<boolean | null> {
    const sent = this.ctx.folders.rowByRole(accountId, role);
    if (!sent || !this.ready(accountId)) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((r) => {
      timer = setTimeout(() => r(null), LOOK_TIMEOUT_MS);
    });
    try {
      const look = this.sessions.get(accountId).run('user', async (c) => {
        await c.mailboxOpen(sent.path, { readOnly: true });
        const uids = await c.search({ header: { 'message-id': messageId } }, { uid: true });
        // imapflow answers a refused search with `false`: that is "could not look", not "nothing found".
        return Array.isArray(uids) ? uids.length > 0 : null;
      });
      return await Promise.race([look, late]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Put a copy in Sent. 'later': no connection, try again when the account is online. 'refused': the server
   * does not want it (a full mailbox, no rights): give up. `check`: look first, an earlier try may have
   * worked although its answer got lost.
   */
  async save(accountId: string, messageId: string, copy: Buffer, check: boolean): Promise<'done' | 'later' | 'refused'> {
    const sent = this.ctx.folders.rowByRole(accountId, 'sent');
    if (!sent) return 'done'; // nowhere to put it
    if (!this.ready(accountId)) return 'later';
    if (check) {
      const there = await this.has(accountId, messageId);
      if (there === null) return 'later';
      if (there) return 'done';
    }
    const session = this.sessions.get(accountId);
    try {
      const refused = await session.run('user', async (c) => {
        try {
          return (await c.append(sent.path, copy, ['\\Seen'], new Date())) === false;
        } catch (e) {
          const no = e as { responseStatus?: string; serverResponseCode?: string; responseText?: string };
          const answer = { code: no.serverResponseCode, text: no.responseText };
          if (!no.responseStatus || isTransientRefusal(answer)) throw e;
          this.ctx.log.warn(answer, 'sent, but the server refused a copy in Sent');
          return true;
        }
      });
      if (refused) return 'refused';
    } catch (e) {
      this.ctx.log.info({ err: toAppError(e).code }, 'sent; the copy in Sent waits for the connection');
      // The answer may be lost although the server kept the copy: the next try looks first.
      return 'later';
    }
    void session.syncFolderById(sent.id, 'background').catch(() => undefined);
    return 'done';
  }
}
