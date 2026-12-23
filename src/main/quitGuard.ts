// The questions Letterdock asks before it closes (DESIGN-SPEC 3.11.5). Pure parts, so they can be tested.
import type { QuitInfo, SendNowResult } from '../shared/internal';

export interface QuitQuestion {
  message: string;
  detail: string;
}

export const QUIT_BUTTONS = ['Keep Letterdock open', 'Quit anyway'] as const;

const count = (n: number, one: string, many: string) => (n === 1 ? one : many.replace('#', String(n)));

/** Mail that cannot leave while Letterdock is closed. Null: nothing to ask. */
export function quitQuestion(info: Pick<QuitInfo, 'scheduled' | 'waiting'> | null): QuitQuestion | null {
  const scheduled = info?.scheduled ?? 0;
  const waiting = info?.waiting ?? 0;
  if (scheduled === 0 && waiting === 0) return null;
  const parts = [
    ...(scheduled > 0 ? [count(scheduled, 'a scheduled message', '# scheduled messages')] : []),
    ...(waiting > 0 ? [count(waiting, 'a message that is not sent yet', '# messages that are not sent yet')] : []),
  ];
  const detail = [
    ...(scheduled > 0 ? ["Letterdock can't send scheduled messages while it is closed."] : []),
    ...(waiting > 0
      ? [`There is no connection right now. Letterdock sends ${count(waiting, 'it', 'them')} the next time it is open and online.`]
      : []),
  ].join('\n');
  return { message: `You have ${parts.join(' and ')}.`, detail };
}

/** After the last try to send: what is still here. `known`: messages the user already accepted to leave behind. */
export function unsentQuestion(r: SendNowResult | null, known: number): QuitQuestion | null {
  if (!r) return null;
  if (r.failed > 0) {
    return {
      message: count(r.failed, "A message couldn't be sent.", "# messages couldn't be sent."),
      detail: `${count(r.failed, 'It is', 'They are')} in the Outbox and ${count(r.failed, 'needs', 'need')} your decision.`,
    };
  }
  if (r.unsent <= known) return null;
  return {
    message: count(r.unsent, 'A message is not sent yet.', '# messages are not sent yet.'),
    detail: `Letterdock tries again the next time you open it.`,
  };
}

export function stuckQuestion(windows: number): QuitQuestion {
  return {
    message: count(windows, 'A message window is still open.', '# message windows are still open.'),
    detail: 'If you quit now, the last changes in it can be lost.',
  };
}
