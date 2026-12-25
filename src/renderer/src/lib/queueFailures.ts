// Errors from the offline action queue (DESIGN-SPEC 4.4.1). The engine undoes a change that the server
// refuses for good and sends `action:failed`. Several at once become one toast with a Details list.
import type { AppEvent, MessageId, SelectionCut } from '../../../shared/ipc';
import { subjectLine } from '../../../shared/personName';
import { call } from './api';
import { useApp } from '../store/app';
import { toast, toastError } from '../store/toasts';

type Failed = Extract<AppEvent, { type: 'action:failed' }>;
type Dropped = Extract<AppEvent, { type: 'pending:dropped' }>;

const BATCH_MS = 300;
let buffer: Failed[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

function accountName(accountId: string | undefined): string {
  const a = accountId ? useApp.getState().accounts.find((x) => x.id === accountId) : undefined;
  return a ? a.displayName : 'your account';
}

/** What became of the mail. `copyIn`: the server copied it, and did not let Letterdock remove the first one. */
export const whatNow = (copyIn: number | undefined): string =>
  copyIn === undefined
    ? 'The change was undone.'
    : `The server does not let Letterdock take it out of its folder, so it stays there. ${copyText(copyIn)}`;
const copyText = (folderId: number): string => `A copy is in ${folderText(folderId)}.`;
function folderText(folderId: number): string {
  const f = useApp.getState().folders.find((x) => x.id === folderId);
  return f?.role === 'trash' ? 'Trash' : f?.role === 'inbox' ? 'the Inbox' : f ? `'${f.name}'` : 'the other folder';
}

/** "Couldn't delete 'Subject' on Work Outlook." */
function failureSentence(kind: Failed['kind'], subject: string, account: string): string {
  const s = `'${subject}'`;
  switch (kind) {
    case 'delete':
      return `Couldn't delete ${s} on ${account}.`;
    case 'move':
      return `Couldn't move ${s} on ${account}.`;
    case 'read':
      return `Couldn't change the read state of ${s} on ${account}.`;
    case 'flag':
      return `Couldn't change the flag of ${s} on ${account}.`;
    default:
      return `Couldn't save a change to ${s} on ${account}.`;
  }
}

const KIND_NOUN: Record<NonNullable<Failed['kind']>, string> = {
  delete: 'Delete',
  move: 'Move',
  read: 'Read state',
  flag: 'Flag',
};

const subjectOf = (s: string | undefined): string => (s === undefined ? 'a message' : subjectLine(s));

async function subjectsOf(ids: MessageId[]): Promise<Map<MessageId, string>> {
  const map = new Map<MessageId, string>();
  if (ids.length === 0) return map;
  try {
    const headers = await call('messages.getHeaders', { messageIds: ids });
    for (const h of headers) map.set(h.id, h.subject);
  } catch {
    /* fall back to a general text */
  }
  return map;
}

async function flush(): Promise<void> {
  timer = null;
  const batch = buffer;
  buffer = [];
  if (batch.length === 0) return;
  const subjects = await subjectsOf([...new Set(batch.flatMap((f) => f.messageIds))]);
  const byAccount = new Map<string, Failed[]>();
  for (const f of batch) byAccount.set(f.accountId ?? '', [...(byAccount.get(f.accountId ?? '') ?? []), f]);
  for (const [accountId, list] of byAccount) {
    const account = accountName(accountId || undefined);
    // One line per message that was undone.
    const lines = list.flatMap((f) =>
      (f.messageIds.length > 0 ? f.messageIds : [-1]).map((id) => ({
        kind: f.kind,
        subject: subjectOf(f.subjects?.[id] ?? subjects.get(id)),
        reason: f.error.message,
        copyIn: f.copyIn,
      })),
    );
    if (lines.length === 1) {
      const l = lines[0]!;
      toastError(`${failureSentence(l.kind, l.subject, account)} ${whatNow(l.copyIn)}`);
    } else {
      toastError(`${lines.length} changes couldn't be saved to ${account} and were undone.`, {
        details: lines.map((l) => `${l.kind ? KIND_NOUN[l.kind] : 'Change'}: ${l.subject}. ${l.reason}${l.copyIn === undefined ? '' : ` ${copyText(l.copyIn)}`}`),
      });
    }
  }
}

export function reportQueueFailure(e: Failed): void {
  buffer.push(e);
  if (!timer) timer = setTimeout(() => void flush(), BATCH_MS);
}

/** Queued changes the engine had to drop. Only a rebuilt mailbox is worth telling the user. */
export function reportDroppedChanges(e: Dropped): void {
  if (e.reason !== 'uidvalidity') return;
  toast(
    `Some changes to ${accountName(e.accountId)} were not sent, because the server rebuilt its mailbox. Please make them again.`,
    { duration: 6000 },
  );
}

/** The line after the check for mail that was missing on this PC. */
export const foundMailText = (n: number): string =>
  `Letterdock found ${n} ${n === 1 ? 'message that was' : 'messages that were'} missing.`;

let started = false;
/** At the start, and when the engine started again: was a "Select all" cut off? The line stays until the user closes it. */
export async function tellCutOff(): Promise<void> {
  const cut = await call('selection.cutOff').catch(() => undefined);
  if (cut === undefined) return; // (the engine is not ready: `engine:restarted` comes)
  const first = !started;
  started = true;
  if (cut) toast(cutOffText(cut, first ? 'Letterdock was closed' : 'The mail engine stopped'), { duration: 0 });
}

export function cutOffText({ action, moved, gone, stayed }: SelectionCut, what = 'Letterdock was closed'): string {
  const n = (x: number, one: string, more: string) => `${x.toLocaleString('en-US')} ${x === 1 ? one : more}`;
  const parts: string[] = [];
  if (moved > 0) {
    if (action === 'delete') parts.push(n(moved, 'is in Trash', 'are in Trash'));
    else if (action === 'spam') parts.push(n(moved, 'is in Spam', 'are in Spam'));
    else parts.push(n(moved, 'was moved', 'were moved'));
  }
  if (gone > 0) parts.push(n(gone, 'was deleted for good', 'were deleted for good'));
  return `${what} while it ${moved > 0 ? 'moved' : 'deleted'} messages: ${[...parts, `${stayed.toLocaleString('en-US')} stayed`].join(', ')}. Select the rest again to finish.`;
}

/** After an undo that said "restored": the server did not have these where the undo took them from. */
export const notBackText = (n: number): string =>
  n === 1
    ? '1 message is not back after all: it was moved or deleted on another device.'
    : `${n.toLocaleString('en-US')} messages are not back after all: they were moved or deleted on another device.`;

/** Message for the "Back online" toast. */
export function backOnlineText(): string {
  const waiting = Object.values(useApp.getState().statuses).reduce((n, s) => n + (s.pendingCount ?? 0), 0);
  return waiting > 0
    ? `Back online. Syncing ${waiting} ${waiting === 1 ? 'change' : 'changes'}...`
    : 'Back online. Syncing...';
}

// ---------- folder conflicts ----------
type FolderConflict = Extract<AppEvent, { type: 'folder:conflict' }>;

/** Mail that could not go back, because its old folder is deleted too. */
function mailNow(folderId: number | undefined): string {
  if (folderId === undefined) return '';
  const inbox = useApp.getState().folders.find((f) => f.id === folderId)?.role === 'inbox';
  return ` Mail that you moved into it from a deleted folder is now in ${inbox ? 'the Inbox' : 'Trash'}.`; // (it is always one of the two)
}

/** The words and tone of the notice for a folder change that met a difference on the server. */
export function folderConflictNotice(e: FolderConflict): { text: string; tone: 'info' | 'danger' } {
  const name = `'${e.folderName}'`;
  const account = accountName(e.accountId);
  const verb = { create: 'create', rename: 'rename', delete: 'delete', empty: 'empty' }[e.op];
  switch (e.reason) {
    case 'exists':
      return e.resolvedName
        ? { text: `Folder ${name} already existed on the server, so yours is now '${e.resolvedName}'.`, tone: 'info' }
        : { text: `A folder named ${name} already exists on ${account}, so the change was not made.`, tone: 'info' };
    case 'gone':
      return e.op === 'delete'
        ? { text: `Folder ${name} was already gone from the server. It is removed from this PC too.${mailNow(e.mailTo)}`, tone: 'info' }
        : { text: `Folder ${name} is gone from the server, so the change was dropped and the folder is removed from this PC.${mailNow(e.mailTo)}`, tone: 'info' };
    case 'notEmpty':
      return { text: `${name} was not deleted: it still holds mail. Open it to look, then try again. If you see no new mail there, delete the folder on the website of your mail provider.`, tone: 'info' };
    case 'notChecked':
      return { text: `${name} was not deleted: Letterdock could not check if it holds mail that you have not seen. Try again when the account is connected. If that does not help, delete the folder on the website of your mail provider.`, tone: 'info' };
    default:
      return { text: `${account} refused to ${verb} the folder ${name}, so the change was undone.${mailNow(e.mailTo)}`, tone: 'danger' };
  }
}

export function reportFolderConflict(e: FolderConflict): void {
  const n = folderConflictNotice(e);
  if (n.tone === 'danger') toastError(n.text);
  else toast(n.text, { duration: e.reason === 'notEmpty' || e.reason === 'notChecked' ? 12_000 : 7000 });
}
