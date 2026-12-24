import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  Account,
  AppError,
  DiscoverRes,
  NewAccountInput,
  ProviderId,
  ServerEndpoint,
  TestAccountReq,
  TestAccountRes,
  UpdateAccountReq,
} from '../../shared/ipc';
import { AppException, toAppError } from '../../shared/errors';
import { domainOf, findProviderByDomain, findProviderByHost, resolveUsername } from '../../shared/providers';
import type { EngineContext } from '../context';
import { isDiskFull } from '../db/dbErrors';
import { longTask } from '../longTask';
import type { Credential } from '../../shared/internal';
import { createImapClient } from '../imap/connectionPool';
import { pruneToWindow, setWidenPending } from '../imap/history';
import { createSmtpTransport } from '../smtp/transport';
import { classifyLoginError, mapNetworkError } from '../imap/errors';
import type { SessionManager } from '../imap/sessionManager';
import { defaultBadge } from '../db/repos/accountRepo';
import { discoverConfig, isValidEmail, type DiscoverDeps } from './autodiscover';

/** Light-mode palette from DESIGN-SPEC 1.7; auto-assigned in order. */
export const ACCOUNT_COLORS = [
  '#0F6CBD',
  '#0E7C7B',
  '#107C10',
  '#5E7C00',
  '#9A6700',
  '#C74B00',
  '#C42B1C',
  '#C239B3',
  '#5B4BD1',
  '#3B4BA8',
  '#8A5A44',
  '#5B6670',
];

export function pickColor(used: (string | null)[]): string {
  const usedSet = new Set(used.filter(Boolean).map((c) => c!.toUpperCase()));
  const free = ACCOUNT_COLORS.find((c) => !usedSet.has(c));
  return free ?? ACCOUNT_COLORS[used.length % ACCOUNT_COLORS.length];
}

/** 1-2 visible characters, or null when empty. */
export function normalizeBadge(raw: string | undefined | null): string | null {
  const chars = [...(raw ?? '').trim()].slice(0, 2).join('');
  return chars ? chars.toUpperCase() : null;
}

function guessProvider(email: string, imapHost: string): ProviderId {
  return findProviderByHost(imapHost)?.id ?? findProviderByDomain(domainOf(email))?.id ?? 'generic';
}

function validateEndpoint(e: ServerEndpoint, label: string): void {
  if (!e.host.trim() || /[\s/]/.test(e.host)) {
    throw new AppException('INVALID_INPUT', `Enter a valid ${label} server name.`);
  }
  if (!Number.isInteger(e.port) || e.port < 1 || e.port > 65535) {
    throw new AppException('INVALID_INPUT', `Enter a valid ${label} port.`);
  }
}

/** kv: the password of an account that was removed is still to be deleted. */
const SECRET_GONE = 'secret.gone:';

export class AccountService {
  constructor(
    private readonly ctx: EngineContext,
    private readonly sessions: SessionManager,
    private readonly discoverDeps: DiscoverDeps,
  ) {}

  list(): Account[] {
    return this.ctx.accounts.list();
  }

  async discover(email: string): Promise<DiscoverRes> {
    return { config: await discoverConfig(email, this.discoverDeps) };
  }

  /** Work out the credential and login name for a test / add request. */
  private async credentialFor(
    i: Pick<
      NewAccountInput,
      'authType' | 'password' | 'oauthSessionId' | 'oauthProvider' | 'username' | 'email'
    >,
  ): Promise<{ cred: Credential; username: string; oauthEmail?: string }> {
    if (i.authType === 'password') {
      if (!i.password) throw new AppException('INVALID_INPUT', 'Enter the password.');
      return {
        cred: { kind: 'password', password: i.password },
        username: resolveUsername(i.username, i.email),
      };
    }
    if (i.oauthProvider !== undefined && i.oauthProvider !== 'microsoft') {
      throw new AppException('UNSUPPORTED', 'Only Sign in with Microsoft is available.');
    }
    if (!i.oauthSessionId) {
      throw new AppException('INVALID_INPUT', 'Sign in with Microsoft first.');
    }
    const info = await this.ctx.secrets.peekOAuthSession(i.oauthSessionId);
    return {
      cred: { kind: 'oauth', accessToken: info.accessToken, expiresAt: info.expiresAt },
      username: resolveUsername(i.username, info.email),
      oauthEmail: info.email,
    };
  }

  /** Test IMAP login + LIST and SMTP verify, independently. Never throws for server problems. */
  async test(req: TestAccountReq): Promise<TestAccountRes> {
    const i = req.input;
    let who: Awaited<ReturnType<AccountService['credentialFor']>>;
    try {
      who = await this.credentialFor(i);
    } catch (e) {
      const err = toAppError(e);
      return { imap: { ok: false, error: err }, smtp: { ok: false, error: err } };
    }
    const [imap, smtp] = await Promise.all([
      this.testImap(who.username, who.cred, i.imap),
      this.testSmtp(who.username, who.cred, i.smtp),
    ]);
    return { imap, smtp };
  }

  private async testImap(
    username: string,
    cred: Credential,
    endpoint: ServerEndpoint,
  ): Promise<{ ok: boolean; error?: AppError }> {
    const client = createImapClient(
      { imap: endpoint, username },
      cred,
      this.ctx.log,
      this.ctx.imapTrustedCa,
    );
    try {
      await client.connect();
      await client.list({ listOnly: true });
      return { ok: true };
    } catch (e) {
      const no = classifyLoginError(e);
      if (no && (no.kind === 'refused' || no.locked)) this.sessions.noteRefusedTest(endpoint.host);
      return { ok: false, error: mapNetworkError(e, 'imap') };
    } finally {
      try {
        await client.logout();
      } catch {
        client.close();
      }
    }
  }

  private async testSmtp(
    username: string,
    cred: Credential,
    endpoint: ServerEndpoint,
  ): Promise<{ ok: boolean; error?: AppError }> {
    const transport = createSmtpTransport(endpoint, username, cred, this.ctx);
    try {
      await transport.verify();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: mapNetworkError(e, 'smtp') };
    } finally {
      transport.close();
    }
  }

  async add(input: NewAccountInput): Promise<Account> {
    const email = input.email.trim();
    if (!isValidEmail(email))
      throw new AppException('INVALID_INPUT', 'Enter a valid email address.');
    validateEndpoint(input.imap, 'incoming (IMAP)');
    validateEndpoint(input.smtp, 'outgoing (SMTP)');
    const oauth = input.authType === 'oauth2';
    const who = await this.credentialFor({ ...input, email });
    if (oauth && who.oauthEmail && who.oauthEmail.toLowerCase() !== email.toLowerCase()) {
      throw new AppException(
        'INVALID_INPUT',
        `You signed in as ${who.oauthEmail}, but the address you entered is ${email}. Enter the same address.`,
      );
    }
    const username = who.username;
    if (this.ctx.accounts.list().some((a) => a.email.toLowerCase() === email.toLowerCase())) {
      throw new AppException('INVALID_INPUT', 'This account has already been added.');
    }

    // Never save an account whose login does not work.
    const imapResult = await this.testImap(username, who.cred, input.imap);
    if (!imapResult.ok)
      throw new AppException(imapResult.error!.code, imapResult.error!.message, imapResult.error);

    const existing = this.ctx.accounts.list();
    const displayName = input.displayName.trim() || email;
    const account: Account = {
      id: randomUUID(),
      email,
      displayName,
      color: input.color ?? pickColor(existing.map((a) => a.color)),
      provider: guessProvider(email, input.imap.host),
      authType: oauth ? 'oauth2' : 'password',
      oauthProvider: oauth ? 'microsoft' : null,
      imap: input.imap,
      smtp: input.smtp,
      username,
      syncDays: input.syncDays ?? 90,
      signature: null,
      enabled: true,
      sortOrder: this.ctx.accounts.nextSortOrder(),
      badge: normalizeBadge(input.badge) ?? defaultBadge(displayName),
      inUnified: true,
    };
    if (oauth) {
      // Main moves the tokens from the sign-in session to this account.
      await this.ctx.secrets.adoptOAuthSession(input.oauthSessionId!, account.id);
    } else {
      await this.ctx.secrets.set(account.id, { password: input.password });
    }
    try {
      this.ctx.accounts.insert(account, this.ctx.now());
    } catch (e) {
      try {
        this.noteGone(account.id);
      } catch {
        /* the same full disk */
      }
      await this.forgetSecret(account.id);
      if (isDiskFull(e)) throw e; // has its own text
      throw new AppException('DB_ERROR', 'Could not save the account.', { details: String(e) });
    }
    this.sessions.addAndStart(account);
    this.ctx.hub.emit({ type: 'accounts:changed' });
    return account;
  }

  async update(req: UpdateAccountReq): Promise<Account> {
    const cur = this.ctx.accounts.get(req.accountId);
    if (!cur) throw new AppException('NOT_FOUND', 'Account not found.');
    const p = req.patch;
    if (p.imap) validateEndpoint(p.imap, 'incoming (IMAP)');
    if (p.smtp) validateEndpoint(p.smtp, 'outgoing (SMTP)');
    if (
      p.syncDays !== undefined &&
      (!Number.isInteger(p.syncDays) || p.syncDays < 1 || p.syncDays > 3650)
    ) {
      throw new AppException('INVALID_INPUT', 'Sync days must be between 1 and 3650.');
    }
    if (p.badge !== undefined) {
      const badge = normalizeBadge(p.badge);
      if (!badge) throw new AppException('INVALID_INPUT', 'Enter one or two characters for the badge.');
      p.badge = badge;
    }
    // The checks and the test run first; nothing is changed when they fail.
    const newPassword = await this.passwordForNewServer(cur, req);
    const next =
      newPassword === null
        ? this.ctx.accounts.update(req.accountId, p)!
        : await this.moveToNewServer(cur, p, newPassword);
    const connectionChanged =
      p.imap !== undefined || p.username !== undefined || p.enabled !== undefined || newPassword !== null;
    const days = p.syncDays !== undefined && p.syncDays !== cur.syncDays;
    if (days && next.syncDays < cur.syncDays) {
      // Narrower window: forget older mail on this PC only (never on the server). Done before the
      // session is restarted, so no running sync can add it back.
      setWidenPending(this.ctx, next.id, false);
      this.sessions.updateAccount(next);
      // With a session, this waits for a widening that is running (and stops it) first.
      if (this.sessions.has(next.id)) await this.sessions.get(next.id).pruneHistory(next.syncDays);
      else await pruneToWindow(this.ctx, next.id, next.syncDays);
    } else if (days) {
      // Wider window: the session fetches the older headers once it can reach the server.
      setWidenPending(this.ctx, next.id, true);
    }
    if (p.inUnified !== undefined && p.inUnified !== cur.inUnified) {
      // The unified views, their counts and the badge change at once. The account's Inbox is
      // reported as changed so an open unified list reloads (its own folders look the same).
      const inbox = this.ctx.folders.rowByRole(next.id, 'inbox');
      this.ctx.hub.changed({ folderIds: inbox ? [inbox.id] : [] });
      this.ctx.hub.touchCounts();
    }
    if (connectionChanged) await this.sessions.applyUpdate(next, newPassword !== null);
    else if (days) {
      this.sessions.updateAccount(next);
      if (next.syncDays > cur.syncDays && this.sessions.has(next.id)) {
        void this.sessions.get(next.id).widenHistory();
      }
    }
    this.ctx.hub.emit({ type: 'accounts:changed' });
    return next;
  }

  /** Refuses when another edit changed the servers since `a` was read: a tested password is only good for those. */
  private sameServers(a: Account): void {
    const now = this.ctx.accounts.get(a.id);
    if (!now) throw new AppException('NOT_FOUND', 'Account not found.');
    if (now.imap.host !== a.imap.host || now.smtp.host !== a.smtp.host || now.username !== a.username) {
      throw new AppException('INVALID_INPUT', 'The servers of this account were just changed. Try again.');
    }
  }

  /** Put the old password back. Without one, or when that fails, none is left and the user is asked to sign in. */
  private async keepPassword(accountId: string, password: string | null): Promise<void> {
    const { secrets, accounts, log } = this.ctx;
    if (password !== null && accounts.get(accountId)) {
      const saved = await secrets.set(accountId, { password }).then(
        () => true,
        () => false,
      );
      if (saved) return;
    }
    await secrets
      .delete(accountId)
      .catch((e) => log.error({ accountId, err: String(e) }, 'could not remove a password'));
  }

  /**
   * Save new servers and their password as one step. No sign-in (receiving or sending) can start in
   * between: it waits at the gate and then gets the new pair, or the old one when this failed.
   */
  private async moveToNewServer(cur: Account, p: UpdateAccountReq['patch'], password: string): Promise<Account> {
    const { secrets, signInGate, accounts } = this.ctx;
    try {
      return await signInGate.change(cur.id, async () => {
        // A login that is under way has the old password: end it, so it cannot meet the new servers.
        if (this.sessions.has(cur.id)) await this.sessions.get(cur.id).stop('connecting');
        this.sameServers(cur); // the password was tested with these
        const old = await secrets.getCredential(cur.id).catch(() => null);
        try {
          await secrets.set(cur.id, { password });
          const next = accounts.update(cur.id, p);
          if (!next) throw new AppException('NOT_FOUND', 'Account not found.');
          return next;
        } catch (e) {
          // The new password may be stored already, and the old servers must never get it: put the old
          // one back. When that fails, have none: the account then asks the user to sign in.
          await this.keepPassword(cur.id, old?.kind === 'password' ? old.password : null);
          throw e;
        }
      });
    } catch (e) {
      await this.sessions.restart(cur.id, false); // goes on as before
      throw e;
    }
  }

  /**
   * Another incoming or outgoing server, or another user name: the saved password belongs to the old one and is never
   * sent to the new one. The user types the password again, and it must work on the new servers. Returns it, or null
   * when the edit does not touch the servers.
   */
  private async passwordForNewServer(cur: Account, req: UpdateAccountReq): Promise<string | null> {
    const p = req.patch;
    const host = (h: string) => h.trim().toLowerCase().replace(/\.$/, '');
    const newImap = p.imap !== undefined && host(p.imap.host) !== host(cur.imap.host);
    const newSmtp = p.smtp !== undefined && host(p.smtp.host) !== host(cur.smtp.host);
    const renamed = p.username !== undefined && p.username.trim() !== cur.username.trim();
    if (!newImap && !newSmtp && !renamed) return null;
    if (cur.authType === 'oauth2') {
      throw new AppException('UNSUPPORTED', 'The servers of a Microsoft account cannot be changed. Remove the account and add it again.');
    }
    if (!req.password) {
      throw new AppException('INVALID_INPUT', 'Enter the password again. A saved password is never sent to another server.');
    }
    const username = resolveUsername(p.username ?? cur.username, cur.email);
    const cred: Credential = { kind: 'password', password: req.password };
    // Like "Add account": receiving must work. Sending is checked when its server is new.
    const [imap, smtp] = await Promise.all([
      this.testImap(username, cred, p.imap ?? cur.imap),
      newSmtp ? this.testSmtp(username, cred, p.smtp!) : { ok: true, error: undefined },
    ]);
    for (const r of [imap, smtp]) if (!r.ok) throw new AppException(r.error!.code, r.error!.message, r.error);
    return req.password;
  }

  async updateCredentials(accountId: string, password: string): Promise<void> {
    const a = this.ctx.accounts.get(accountId);
    if (!a) throw new AppException('NOT_FOUND', 'Account not found.');
    if (a.authType === 'oauth2') {
      throw new AppException(
        'UNSUPPORTED',
        'This account signs in with Microsoft. Use "Sign in again" instead.',
      );
    }
    if (!password) throw new AppException('INVALID_INPUT', 'Enter the password.');
    const test = await this.testImap(resolveUsername(a.username, a.email), { kind: 'password', password }, a.imap);
    if (!test.ok) throw new AppException(test.error!.code, test.error!.message, test.error);
    await this.ctx.signInGate.change(accountId, async () => {
      this.sameServers(a); // the password was tested with these
      await this.ctx.secrets.set(accountId, { password });
    });
    this.ctx.log.info({ accountId }, 'credentials updated; reconnecting');
    // Drops the old connection and the sign-in-again state and connects at once (no waiting timer).
    await this.sessions.restart(accountId);
  }

  async remove(accountId: string): Promise<void> {
    const a = this.ctx.accounts.get(accountId);
    if (!a) throw new AppException('NOT_FOUND', 'Account not found.');
    await this.sessions.remove(accountId);
    const forgetPlans = this.ctx.scheduler?.forgetAccount(accountId);
    const hadRules = this.ctx.rules?.hasRulesFor(accountId) ?? false;
    const outboxFiles = this.ctx.db
      .prepare('SELECT raw_path FROM outbox WHERE account_id = ?')
      .all(accountId) as { raw_path: string }[];
    const ids = this.ctx.messages.idsForAccount(accountId);
    this.ctx.onAccountRemoving?.(accountId);
    try {
      longTask('remove account', () => {
        this.ctx.db.transaction(() => {
          this.noteGone(accountId); // (the app may stop before the password is deleted)
          this.ctx.accounts.remove(accountId); // cascades folders, messages, bodies, attachments
          this.ctx.messages.ftsDeleteMany(ids);
        })();
      });
    } catch (e) {
      // A full disk: nothing was removed, so the account goes on.
      this.ctx.onAccountRemoved?.(); // (new backups end the note that says it is gone)
      await this.sessions.restart(accountId, false);
      throw e;
    }
    // It is gone. What cannot be cleaned up now is no reason to say that it is not.
    const also = async (what: string, run: () => unknown) => {
      try {
        await run();
      } catch (e) {
        this.ctx.log.warn({ accountId, what, err: toAppError(e).code }, 'something of a removed account could not be cleaned up');
      }
    };
    for (const f of outboxFiles) await rm(f.raw_path, { force: true }).catch(() => undefined);
    await also('files of scheduled messages', () => forgetPlans?.());
    this.ctx.contacts.removeAccount(accountId);
    if (hadRules) await also('rules', () => this.ctx.rules?.afterAccountRemoved()); // its rules went with it (cascade)
    this.ctx.pendingOps?.forgetAccount(accountId);
    await this.forgetSecret(accountId);
    // A file that is open in another program stays for now; the clean-up job deletes it later.
    await rm(join(this.ctx.dataDir, 'attachments', accountId), { recursive: true, force: true }).catch(() => undefined);
    this.ctx.onAccountRemoved?.();
    this.ctx.hub.emit({ type: 'accounts:changed' });
    this.ctx.hub.changed({ removed: ids });
  }

  /** Write down that the password of this account must be deleted. */
  private noteGone(accountId: string): void {
    this.ctx.db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run(SECRET_GONE + accountId, '1');
  }

  /** The account is gone either way. When its password cannot be deleted now, the next start tries again. */
  private async forgetSecret(accountId: string): Promise<void> {
    try {
      await this.ctx.secrets.delete(accountId);
    } catch (e) {
      this.ctx.log.warn({ accountId, err: toAppError(e).code }, 'the saved password of a removed account could not be deleted; trying again at the next start');
      return;
    }
    try {
      this.ctx.db.prepare('DELETE FROM kv WHERE k = ?').run(SECRET_GONE + accountId);
    } catch {
      /* a full disk: the next start asks once more */
    }
  }

  /**
   * At the start: passwords that could not be deleted when their account was removed. Only what is on that list, never
   * "all without an account": with an empty database that would be every password.
   */
  async forgetLeftSecrets(): Promise<void> {
    const keys = this.ctx.db.prepare('SELECT k FROM kv WHERE k > ? AND k < ?').pluck().all(SECRET_GONE, `${SECRET_GONE}~`) as string[];
    for (const k of keys) {
      const id = k.slice(SECRET_GONE.length);
      if (this.ctx.accounts.get(id)) this.ctx.db.prepare('DELETE FROM kv WHERE k = ?').run(k); // it was not removed after all
      else await this.forgetSecret(id);
    }
  }

  reorder(orderedIds: string[]): void {
    this.ctx.accounts.reorder(orderedIds);
    this.ctx.hub.emit({ type: 'accounts:changed' });
  }
}
