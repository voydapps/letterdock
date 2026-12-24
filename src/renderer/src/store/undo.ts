// Undo of moves, archives, deletes and spam (DESIGN-SPEC 0.8 C5): one stack of steps, and one toast
// that grows while new steps arrive. Ctrl+Z takes back the last step, then the one before it.
import { create } from 'zustand';
import { UNDO_MAX_STEPS, UNDO_WINDOW_MS, type AppEvent, type UndoKind } from '../../../shared/ipc';
import { asAppError, call } from '../lib/api';
import { toast, toastError, useToasts } from './toasts';
import { useList } from './list';

/** 'other' is snooze, pin and mute: Ctrl+Z takes them back, but they keep their own toast. */
export type StepKind = UndoKind | 'other';

export interface UndoStep {
  seq: number;
  /** One action may need several tokens (a big selection is sent in parts). */
  tokens: string[];
  /** How many messages the step moved. */
  count: number;
  kind: StepKind;
  at: number;
  /** Said instead of "32 messages restored." when this step is undone. */
  after?: string;
}

/** What the toast says after an undo. It replaces the counts until the next action. */
export interface UndoResult {
  text: string;
  /** Some messages could not be restored: the line stays until it is closed. */
  partial: boolean;
}

/** How far back Ctrl+Z goes. */
export const CTRL_Z_STEPS = 20;

interface UndoState {
  /** Oldest first. */
  steps: UndoStep[];
  /** The number of the newest step ever added. */
  seq: number;
  /** The steps the visible toast covers ("Undo all"). Empty when no toast is on screen. */
  shown: number[];
  result: UndoResult | null;
  /** Replaces the counted words until the next action ("1,500 messages moved to Trash. Stopped."). */
  note: string | null;
  /** Said to screen readers (the toast itself is not a live region, so 20 deletes are read once). */
  announce: string;
  /** Changes with every new action: the toast restarts its 10 seconds. */
  stamp: number;
  push: (step: {
    tokens: string[];
    count: number;
    kind: StepKind;
    note?: string;
    after?: string;
  }) => void;
  /** The token was used elsewhere (History): its step goes away. */
  drop: (token: string) => void;
  /** The "x" of the toast, or its time ran out. Nothing is undone. */
  hide: () => void;
}

export const useUndo = create<UndoState>((set) => ({
  steps: [],
  seq: 0,
  shown: [],
  result: null,
  note: null,
  announce: '',
  stamp: 0,
  push: ({ tokens, count, kind, note, after }) => {
    if (tokens.length === 0 || count <= 0) return;
    set((s) => {
      const seq = s.seq + 1;
      const step: UndoStep = {
        seq,
        tokens,
        count,
        kind,
        at: Date.now(),
        ...(after ? { after } : {}),
      };
      const steps = [...s.steps, step].slice(-UNDO_MAX_STEPS);
      if (kind === 'other') return { steps, seq };
      // A toast that shows the outcome of an undo starts over with the new action.
      const shown = [...(s.result ? [] : s.shown), seq];
      return {
        steps,
        seq,
        shown,
        result: null,
        note: note ?? null,
        stamp: s.stamp + 1,
        announce: note ?? summaryText(steps, shown),
      };
    });
  },
  drop: (token) =>
    set((s) => {
      taken.delete(token);
      const gone = new Set(s.steps.filter((x) => x.tokens.includes(token)).map((x) => x.seq));
      if (gone.size === 0) return {};
      const shown = s.shown.filter((x) => !gone.has(x));
      return { steps: s.steps.filter((x) => !gone.has(x.seq)), shown, note: null };
    }),
  hide: () => set({ shown: [], result: null, announce: '' }),
}));

const word = (n: number) => (n === 1 ? 'message' : 'messages');
export const countMessages = (n: number) => `${n.toLocaleString('en-US')} ${word(n)}`;

/**
 * What an Undo brought back, saying only what is known. `unsure`: the server did not confirm yet.
 * `notTrash`: the mail was moved to another folder than Trash (or to several).
 */
export function restoreWords(r: {
  asked: number;
  restored: number;
  gone?: number;
  later?: number;
  unsure?: number;
  /** Of `unsure`: known to be still where they were moved to. */
  still?: number;
  /** Of `unsure`: one that looks the same is there, but it is not certain. */
  maybe?: number;
  notTrash?: boolean;
}): string {
  const n = (v: number) => v.toLocaleString('en-US');
  if (r.restored >= r.asked && !r.later && !r.unsure)
    return `${countMessages(r.restored)} restored.`;
  if (r.asked === 1) {
    const at = r.notTrash ? 'where it was moved to' : 'in Trash';
    if (r.later) return 'The message can be restored when you are online.';
    const why = r.gone
      ? `It is no longer ${at}.`
      : r.still
        ? `It is still ${at}.`
        : r.maybe
          ? `It may still be ${at}. Please look there.`
          : 'It could not be checked yet.';
    return `The message was not restored. ${why}`;
  }
  const place = (v: number) =>
    !r.notTrash ? 'in Trash' : v === 1 ? 'where it was moved to' : 'where they were moved to';
  const is = (v: number) => `${n(v)} ${v === 1 ? 'is' : 'are'}`;
  const still = r.still ?? 0;
  const maybe = r.maybe ?? 0;
  const unsure = (r.unsure ?? 0) - still - maybe;
  return [
    `${n(r.restored)} of ${n(r.asked)} restored.`,
    r.gone ? `${is(r.gone)} no longer ${place(r.gone)}.` : '',
    still > 0 ? `${is(still)} still ${place(still)}.` : '',
    maybe > 0 ? `${n(maybe)} may still be ${place(maybe)}. Please look there.` : '',
    r.later ? `${n(r.later)} can be restored when you are online.` : '',
    unsure > 0 ? `${n(unsure)} could not be checked yet.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** The server refused what the History had said. `asked`: how many the entry has. */
export function stillThereText(count: number, maybe: number, asked: number): string {
  if (asked === 1)
    return restoreWords({
      asked,
      restored: 0,
      unsure: 1,
      ...(maybe > 0 ? { maybe } : { still: 1 }),
    });
  const it = count === 1 ? 'It' : 'They';
  const where =
    maybe > 0
      ? 'may still be in Trash. Please look there.'
      : `${count === 1 ? 'is' : 'are'} still in Trash.`;
  return `${countMessages(count)} could not be put back. ${it} ${where}`;
}

/** They are back, but the server did not let Letterdock delete the ones it had copied them from. */
export function copiesText(count: number, notTrash = false): string {
  const one = count === 1;
  const place = !notTrash ? 'in Trash' : one ? 'where it was moved to' : 'where they were moved to';
  const what = one ? 'A copy also stays' : `${count.toLocaleString('en-US')} copies also stay`;
  return `${what} ${place}, because the mail server does not let Letterdock delete ${one ? 'it' : 'them'} there.`;
}

const KIND_WORDS: Record<UndoKind, string> = {
  delete: 'deleted',
  archive: 'archived',
  spam: 'moved to Spam',
  move: 'moved',
};
const KIND_ORDER: UndoKind[] = ['delete', 'archive', 'spam', 'move'];

export interface UndoSummary {
  /** "20 messages deleted" */
  title: string;
  /** Only for mixed kinds: "20 deleted, 3 archived" */
  detail: string | null;
  count: number;
  /** "Undo" for one action, "Undo all" for more. */
  action: 'Undo' | 'Undo all';
}

export function summarize(steps: UndoStep[], shown: number[]): UndoSummary | null {
  const covered = new Set(shown);
  const byKind = new Map<UndoKind, number>();
  let count = 0;
  let n = 0;
  for (const s of steps) {
    if (!covered.has(s.seq) || s.kind === 'other') continue;
    byKind.set(s.kind, (byKind.get(s.kind) ?? 0) + s.count);
    count += s.count;
    n++;
  }
  if (n === 0) return null;
  const kinds = KIND_ORDER.filter((k) => byKind.has(k));
  const one = kinds.length === 1 ? kinds[0]! : null;
  return {
    title: `${countMessages(count)} ${KIND_WORDS[one ?? 'move']}`,
    detail: one
      ? null
      : kinds.map((k) => `${byKind.get(k)!.toLocaleString('en-US')} ${KIND_WORDS[k]}`).join(', '),
    count,
    action: n === 1 ? 'Undo' : 'Undo all',
  };
}

function summaryText(steps: UndoStep[], shown: number[]): string {
  const s = summarize(steps, shown);
  return s ? (s.detail ? `${s.title}: ${s.detail}` : s.title) : '';
}

// The growing toast lives in the main window. Other windows say the outcome in a plain toast.
let hosts = 0;
export function registerUndoHost(): () => void {
  hosts++;
  return () => {
    hosts--;
  };
}

/** Such a window shows one outcome: a correction takes the place of "restored". */
let plain = 0;

/** Put the outcome of an undo where the user can see it. */
function showResult(result: UndoResult): void {
  if (hosts === 0) {
    useToasts.getState().dismiss(plain);
    plain = toast(result.text, result.partial ? { duration: 0 } : {});
  } else useUndo.setState((c) => ({ shown: [], result, stamp: c.stamp + 1, announce: result.text }));
}

/** What was taken back last, by token: the server may still refuse it. */
const taken = new Map<string, { step: UndoStep; out: Outcome }>();

// Undo calls run one after the other: a second Ctrl+Z must not overtake the first.
let chain: Promise<unknown> = Promise.resolve();
function queued<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn);
  chain = next.catch(() => undefined);
  return next;
}

interface Outcome {
  asked: number;
  restored: number;
  failed: number;
  /** Of `failed`, as far as the engine said it. */
  gone: number;
  later: number;
  unsure: number;
  still: number;
  maybe: number;
  /** Of `restored`: a copy also stays where they were moved to. */
  copies: number;
  /** Where the mail was taken from, when all steps say the same. */
  kinds: Set<StepKind>;
  /** What can be undone again: the server did not say yet where that mail is. */
  again: UndoStep[];
  error: { code: string; message: string } | null;
}

/** Send the tokens of these steps back, newest first. Toasts of other kinds lose their Undo button. */
async function takeBack(steps: UndoStep[]): Promise<Outcome> {
  const out: Outcome = {
    asked: 0,
    restored: 0,
    failed: 0,
    gone: 0,
    later: 0,
    unsure: 0,
    still: 0,
    maybe: 0,
    copies: 0,
    kinds: new Set(),
    again: [],
    error: null,
  };
  for (const step of [...steps].reverse()) {
    dropToastsFor(step.tokens);
    out.kinds.add(step.kind);
    let restored = 0;
    let open = 0;
    // What the engine was asked to put back. It does not say that when it failed: then the count of the step.
    let asked = 0;
    let told = true;
    const tokens: string[] = [];
    for (const token of [...step.tokens].reverse()) {
      try {
        const r = await call('messages.undo', { undoToken: token });
        restored += r.restored.length;
        taken.delete(token);
        if (r.restored.length > 0) taken.set(token, { step, out });
        asked += r.asked ?? r.restored.length;
        if (r.asked === undefined) told = false;
        out.gone += r.gone ?? 0;
        out.later += r.later ?? 0;
        out.unsure += r.unsure ?? 0;
        out.still += r.still ?? 0;
        out.maybe += r.maybe ?? 0;
        const rest = (r.later ?? 0) + (r.unsure ?? 0) - (r.maybe ?? 0); // (another try does not help those)
        if (rest === 0) continue;
        tokens.unshift(token);
        open += rest;
      } catch (e) {
        const err = asAppError(e);
        out.error = { code: err.code, message: err.message };
        if (err.retryable) tokens.unshift(token);
        told = false;
      }
    }
    out.restored += restored;
    if (step.kind !== 'other' && tokens.length > 0) {
      out.again.push({ ...step, tokens, count: open || Math.max(1, step.count - restored) });
    }
    // Snooze, pin and mute count rows in other ways: only an error counts against them.
    if (!told) asked = Math.max(asked, step.count);
    if (step.kind !== 'other') {
      out.failed += asked - restored;
      out.asked += asked;
    } else if (restored === 0 && (!told || asked > 0)) out.failed += step.count;
  }
  for (const k of taken.keys()) if (taken.size > UNDO_MAX_STEPS) taken.delete(k);
  return out;
}

function dropToastsFor(tokens: string[]): void {
  useToasts.setState((s) => ({
    items: s.items.filter((i) => !i.undoToken || !tokens.includes(i.undoToken)),
  }));
}

/** Steps that the same Undo can finish later go back to their place (Ctrl+Z takes them again). */
function keepForLater(o: Outcome): void {
  if (o.again.length === 0) return;
  useUndo.setState((s) => ({
    steps: [...s.steps, ...o.again].sort((a, b) => a.seq - b.seq).slice(-UNDO_MAX_STEPS),
  }));
}

/**
 * The server refused what an undo had said, or it kept a copy (`undo:changed`): correct the words, and offer a refused
 * step again. Waits for an undo that is running, because its words come first. `others`: also tell about copies of an
 * undo that this window did not ask for (the History, or before a restart).
 */
export function undoChanged(
  e: Pick<Extract<AppEvent, { type: 'undo:changed' }>, 'refused' | 'copies'>,
  others = false,
): Promise<void> {
  if (!e.refused && !e.copies) return Promise.resolve();
  return queued(async () => {
    const outs = new Set<Outcome>();
    for (const { undoToken, count } of e.copies ?? []) {
      const t = undoToken === null ? undefined : taken.get(undoToken);
      if (t) {
        t.out.copies += count;
        outs.add(t.out);
      } else if (others) {
        const notTrash = !undoToken?.startsWith('cleanup:');
        toast(`${countMessages(count)} restored. ${copiesText(count, notTrash)}`, { duration: 0 });
      }
    }
    for (const { undoToken, count, maybe } of e.refused ?? []) {
      const t = taken.get(undoToken);
      if (!t) continue; // (another window, or the History)
      const { out, step } = t;
      const n = Math.min(count, out.restored);
      out.asked = Math.max(out.asked, out.restored);
      out.restored -= n;
      out.failed += n;
      out.unsure += n;
      out.maybe += Math.min(maybe, n);
      out.still += n - Math.min(maybe, n);
      outs.add(out);
      if (step.kind !== 'other') offerAgain({ ...step, tokens: [undoToken], count: n });
    }
    for (const out of outs) {
      const result = resultOf(out);
      if (!result) continue;
      // A new action in the meantime owns the toast.
      if (useUndo.getState().shown.length === 0) showResult(result);
      else toast(result.text, { duration: 0 });
    }
  });
}

function offerAgain(step: UndoStep): void {
  useUndo.setState((s) => {
    const cur = s.steps.find((x) => x.seq === step.seq);
    if (!cur)
      return { steps: [...s.steps, step].sort((a, b) => a.seq - b.seq).slice(-UNDO_MAX_STEPS) };
    const tokens = [...new Set([...step.tokens, ...cur.tokens])];
    return {
      steps: s.steps.map((x) =>
        x === cur ? { ...cur, tokens, count: cur.count + step.count } : x,
      ),
    };
  });
}

/** Restored n of them: the words for the toast. Null when nothing came back (an error is shown). */
function resultOf(o: Outcome): UndoResult | null {
  const notTrash = !(o.kinds.size === 1 && o.kinds.has('delete'));
  const copies = o.copies > 0 ? ` ${copiesText(o.copies, notTrash)}` : '';
  // The server refused the move, or the user took the mail back: it is not lost.
  if (o.asked + o.restored + o.failed === 0 && !o.error)
    return { text: 'Nothing to restore. Your mail is where it was before.', partial: false };
  const error = o.error && o.error.code !== 'NOT_FOUND' ? o.error.message : null;
  if (o.restored === 0 && o.later + o.unsure === 0 && (error || o.gone === 0 || o.asked === 0)) {
    toastError(error ?? "It's too late to undo this.");
    return null;
  }
  if (o.failed > 0) {
    return {
      text:
        restoreWords({
          asked: o.asked,
          restored: o.restored,
          gone: o.gone,
          later: o.later,
          unsure: o.unsure,
          still: o.still,
          maybe: o.maybe,
          notTrash,
        }) + copies,
      partial: true,
    };
  }
  return { text: `${countMessages(o.restored)} restored.${copies}`, partial: copies !== '' };
}

function ownWords(result: UndoResult | null, steps: UndoStep[]): UndoResult | null {
  const after = steps.find((s) => s.after)?.after;
  return result && !result.partial && after
    ? { ...result, text: `${result.text} ${after}` }
    : result;
}

/** "Undo" / "Undo all" of the growing toast: every step it covers. */
export function undoShown(): Promise<void> {
  const s = useUndo.getState();
  const covered = new Set(s.shown);
  const steps = s.steps.filter((x) => covered.has(x.seq));
  if (steps.length === 0) return Promise.resolve();
  // Gone at once, so a second click or Ctrl+Z cannot take the same steps again.
  useUndo.setState({
    steps: s.steps.filter((x) => !covered.has(x.seq)),
    shown: [],
    result: null,
    announce: '',
  });
  return queued(async () => {
    const out = await takeBack(steps);
    keepForLater(out);
    const result = ownWords(resultOf(out), steps);
    // A new action in the meantime owns the toast again.
    if (result && useUndo.getState().shown.length === 0) showResult(result);
    void useList.getState().refresh();
  });
}

/** Undo one step by one of its tokens (the Undo button of the snooze, pin and mute toasts). */
export function undoWithToken(token: string): Promise<void> {
  const s = useUndo.getState();
  const step = s.steps.find((x) => x.tokens.includes(token)) ?? {
    seq: 0,
    tokens: [token],
    count: 1,
    kind: 'other' as const,
    at: Date.now(),
  };
  return undoStep(step);
}

function undoStep(step: UndoStep): Promise<void> {
  const before = useUndo.getState();
  const wasShown = before.shown.includes(step.seq);
  const shown = before.shown.filter((x) => x !== step.seq);
  useUndo.setState({ steps: before.steps.filter((x) => x.seq !== step.seq), shown, note: null });
  return queued(async () => {
    const out = await takeBack([step]);
    keepForLater(out);
    const result = ownWords(resultOf(out), [step]);
    if (result) {
      const cur = useUndo.getState();
      const rest = summarize(cur.steps, cur.shown);
      if (wasShown && rest) {
        // The toast stays with a smaller number.
        useUndo.setState({
          stamp: cur.stamp + 1,
          announce: `${result.text} ${rest.count.toLocaleString('en-US')} still ${stillWord(cur)}.`,
        });
        if (result.partial) toastError(result.text);
      } else showResult(result);
    }
    void useList.getState().refresh();
  });
}

function stillWord(s: Pick<UndoState, 'steps' | 'shown'>): string {
  const sum = summarize(s.steps, s.shown);
  if (!sum || sum.detail) return 'moved';
  return sum.title.replace(/^[\d,]+ messages? /, '');
}

/** Ctrl+Z (Gmail "z"): the last step only. Works up to 20 steps back, for 10 minutes. */
export function undoLast(): Promise<void> {
  const s = useUndo.getState();
  const step = s.steps[s.steps.length - 1];
  if (!step || step.seq <= s.seq - CTRL_Z_STEPS || Date.now() - step.at > UNDO_WINDOW_MS) {
    toast('Nothing to undo.');
    return Promise.resolve();
  }
  return undoStep(step);
}
