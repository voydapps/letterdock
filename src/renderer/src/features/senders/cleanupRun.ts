// Runs a clean-up: the progress toast, one undo step with its own words, and what went wrong.
import type { CleanupRunReq, JobProgress } from '../../../../shared/ipc';
import { asAppError, call } from '../../lib/api';
import { jobBusy, waitForJob } from '../../lib/bulk';
import { LIST_KEEP_PLACE_EVENT } from '../../lib/shortcuts';
import { useList } from '../../store/list';
import { countMessages, useUndo } from '../../store/undo';
import { toast, toastError } from '../../store/toasts';

export interface CleanupRun {
  req: Omit<CleanupRunReq, 'jobId'>;
  /** How many messages the question showed. */
  total: number;
  /** "from Brightloop Weekly" */
  from: string;
  /** A second line in the toast, for example "Unsubscribed.". */
  extra?: string;
  /** Said after "32 messages restored.". */
  afterUndo?: string;
}

/**
 * The callers check `jobBusy()` before they close their question. A job can still start in between
 * (while unsubscribing), or the engine can refuse: then nothing that was chosen is dropped silently.
 */
export async function runCleanup(o: CleanupRun): Promise<boolean> {
  if (jobBusy()) {
    await notMoved(o, null);
    return false;
  }
  const jobId = crypto.randomUUID();
  const end = await waitForJob(jobId, 'Moving to Trash', o.total, () =>
    call('cleanup.run', { ...o.req, jobId }),
  );
  if (end instanceof Error) {
    await notMoved(o, end.message);
    return false;
  }
  await reloadList();
  const moved = end.undoCount ?? 0;
  // A move the server did not confirm yet. The engine names the field when it has it.
  const unsure = (end as JobProgress & { unsure?: number }).unsure ?? 0;
  const later = unsure > 0 ? `${unsure.toLocaleString('en-US')} could not be checked yet.` : '';
  if (moved > 0 && end.undoToken) {
    const title = `${countMessages(moved)} ${o.from} moved to Trash${end.stopped ? '. Stopped.' : ''}`;
    useUndo.getState().push({
      tokens: [end.undoToken],
      count: moved,
      kind: 'delete',
      note: [title, later, o.extra].filter(Boolean).join('\n'),
      ...(o.afterUndo ? { after: o.afterUndo } : {}),
    });
  } else if (!end.error && !end.failed) {
    toast(later || (end.choicesSaved ? 'Saved.' : 'No messages to move.'));
  }
  if (o.req.choice && !end.choicesSaved) toastError('The choice for new mail was not saved.');
  if (end.failed > 0 || end.error) {
    toastError(
      end.failed > 0
        ? `${moved.toLocaleString('en-US')} moved. ${end.failed.toLocaleString('en-US')} failed.`
        : end.error!.message,
      {
        actionLabel: 'Try again',
        onAction: () => void runCleanup({ ...o, total: end.failed || o.total }),
      },
    );
  }
  return true;
}

/** The move did not start: the choice for new mail is still saved, and the move is offered again. */
async function notMoved(o: CleanupRun, why: string | null): Promise<void> {
  const { choice, ...rest } = o.req;
  let saved = false;
  if (choice) {
    try {
      await call('senderChoice.set', {
        addresses: rest.addresses,
        choice,
        ...(rest.includeProtected ? { personOk: true } : {}),
      });
      saved = true;
    } catch {
      // Said below, and "Try again" sends the choice once more.
    }
  }
  const words = [
    o.extra,
    why,
    'No mail was moved.',
    choice ? `The choice for new mail was ${saved ? '' : 'not '}saved.` : '',
  ];
  toastError(words.filter(Boolean).join(' '), {
    actionLabel: 'Try again',
    onAction: () => void runCleanup({ ...o, req: saved ? rest : o.req }),
  });
}

/** Read the list again and keep the keyboard at the same place when the rows it was on are gone. */
async function reloadList(): Promise<void> {
  const before = useList.getState();
  const at = before.items.findIndex((m) => m.id === (before.focusId ?? before.selectedIds[0]));
  try {
    await useList.getState().refresh();
  } catch {
    return;
  }
  const after = useList.getState();
  if (at < 0 || after.focusId !== null || after.items.length === 0) return;
  const row = after.items[Math.min(at, after.items.length - 1)]!;
  after.setFocus(row.id);
  window.dispatchEvent(new CustomEvent(LIST_KEEP_PLACE_EVENT, { detail: row.id }));
}

/** An error as a short sentence. */
export const wordsOf = (e: unknown) => asAppError(e).message;
