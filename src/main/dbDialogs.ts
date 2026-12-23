// The dialogs about the mail database: what they say, and what each button does. The texts are plain
// data, so tests can read them; index.ts gives the Electron parts.
import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron';
import type { DbProblem, DbRepairSummary } from '../shared/internal';
import type { DbDecision } from './engineHost';

export const NEWEST_VERSION_URL = 'https://github.com/voydapps/letterdock/releases/latest';

export interface DbDialogChoice {
  label: string;
  decision: DbDecision;
  /** Open the download page first. */
  openDownload?: boolean;
}

export interface DbDialogText {
  message: string;
  detail: string;
  /** The first one is the default. The last one is what closing the dialog means. */
  choices: DbDialogChoice[];
}

const QUIT: DbDialogChoice = { label: 'Quit', decision: { action: 'quit' } };
const RETRY: DbDialogChoice = { label: 'Try again', decision: { action: 'retry' } };
const repair = (label: string): DbDialogChoice => ({ label, decision: { action: 'recover', recovery: 'repair' } });

const day = (at: number): string => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

const REPAIR_TEXT =
  'Your mail is safe on your mail server.\n\n' +
  'Letterdock can repair this now. It keeps your accounts, passwords, settings, rules, quick replies, scheduled messages and drafts, ' +
  'as far as they can still be read. Then it downloads your mail again. This can take a while.\n\n' +
  'The damaged file is not deleted. It moves to the folder "damaged" next to your mail.';

export function dbProblemText(p: DbProblem, running: boolean, dataDir: string): DbDialogText {
  switch (p.kind) {
    case 'corrupt':
      return running
        ? {
            message: 'Letterdock found damage in its mail database.',
            detail: REPAIR_TEXT,
            choices: [repair('Repair now'), { label: 'Later', decision: { action: 'later' } }],
          }
        : { message: 'Letterdock cannot read its mail database.', detail: REPAIR_TEXT, choices: [repair('Repair now'), QUIT] };
    case 'newer':
      return {
        message: 'This version of Letterdock is too old for your mail.',
        detail:
          'A newer version of Letterdock used your mail database last. Install the newest version and everything is there again.\n\n' +
          'You can also stay with this version. Then Letterdock makes a new database, keeps your accounts, rules, scheduled messages and drafts, ' +
          'and downloads your mail again. The old file is not deleted.',
        choices: [
          { label: 'Get the newest version', decision: { action: 'quit' }, openDownload: true },
          repair('Stay with this version'),
          QUIT,
        ],
      };
    case 'missing':
      return {
        message: 'Letterdock cannot find its mail database.',
        detail:
          `The file mail.db is gone. There is a backup${p.backupAt ? ` from ${day(p.backupAt)}` : ''} with your accounts, rules, ` +
          'scheduled messages and drafts. Letterdock can use it and download your mail again.',
        choices: [repair('Use the backup'), { label: 'Start empty', decision: { action: 'recover', recovery: 'fresh' } }, QUIT],
      };
    case 'full':
      return {
        message: 'Your disk is full.',
        detail: `Letterdock needs some free space to open your mail. Free at least 500 MB on the drive of this folder, then choose "Try again".\n\n${dataDir}`,
        choices: [RETRY, QUIT],
      };
    case 'locked':
      return {
        message: 'Another program is using your mail database.',
        detail:
          'This can be a backup program or a virus scanner. It can also be a Letterdock that is still closing. ' +
          'Wait a moment, then choose "Try again".',
        choices: [RETRY, QUIT],
      };
    default:
      return {
        message: 'Letterdock cannot open its mail database.',
        detail:
          'Try again first. If that does not help, choose "Repair". ' +
          'It keeps your accounts, rules, scheduled messages and drafts, and downloads your mail again. The old file is not deleted.\n\n' +
          `Technical information: ${p.detail}`,
        choices: [RETRY, repair('Repair'), QUIT],
      };
  }
}

const count = (n: number, one: string, many: string): string | null => (n > 0 ? `${n} ${n === 1 ? one : many}` : null);

export function repairedText(s: DbRepairSummary): { message: string; detail: string } {
  const kept = [
    count(s.accounts, 'account', 'accounts'),
    count(s.rules, 'rule', 'rules'),
    count(s.scheduled, 'scheduled message', 'scheduled messages'),
    count(s.drafts, 'draft that is not on the server yet', 'drafts that are not on the server yet'),
    count(s.marked, 'pinned or snoozed message', 'pinned or snoozed messages'),
  ].filter((x) => x !== null);
  const lines = [
    s.accounts > 0
      ? `Kept: ${kept.join(', ')}. Your mail is downloading again now.`
      : 'Your accounts could not be read. Please add them again. Your mail is still on your mail server.',
  ];
  if (s.backupAt !== null) {
    lines.push(`Some parts come from the backup of ${day(s.backupAt)}. Newer changes in them are lost. Please check your scheduled messages.`);
  }
  if (s.outbox > 0) {
    lines.push(
      `${s.outbox === 1 ? 'One message was' : `${s.outbox} messages were`} not sent yet and ${s.outbox === 1 ? 'waits' : 'wait'} in the Outbox. ` +
        'Look in your Sent folder before you send again.',
    );
  }
  if (s.looseFiles > 0 && s.looseDir) {
    lines.push(
      `${s.looseFiles === 1 ? 'The entry of one unsent message was lost. Its file is' : `The entries of ${s.looseFiles} unsent messages were lost. Their files are`} here. ` +
        `You can open them with Letterdock:\n${s.looseDir}`,
    );
  }
  if (s.movedTo) lines.push(`The old file is here. You can delete it when everything looks right:\n${s.movedTo}`);
  return { message: 'Your mail database is ready again.', detail: lines.join('\n\n') };
}

export const SLOW_START_TEXT = {
  message: 'Letterdock is still preparing your mail.',
  detail: 'After an update this can take a few minutes, mostly with a very large mailbox. Your mail opens by itself when it is done.',
  buttons: ['Keep waiting', 'Quit'],
};

export interface DbDialogDeps {
  show: (o: MessageBoxOptions) => Promise<MessageBoxReturnValue>;
  openUrl: (url: string) => Promise<unknown>;
  showFile: (path: string) => void;
  quit: () => void;
  dataDir: string;
}

const BASE = { title: 'Letterdock', noLink: true };

export class DbDialogs {
  constructor(private readonly d: DbDialogDeps) {}

  async problem(p: DbProblem, running: boolean): Promise<DbDecision> {
    const t = dbProblemText(p, running, this.d.dataDir);
    const res = await this.d.show({
      ...BASE,
      type: running ? 'warning' : 'error',
      message: t.message,
      detail: t.detail,
      buttons: t.choices.map((c) => c.label),
      defaultId: 0,
      cancelId: t.choices.length - 1,
    });
    const c = t.choices[res.response] ?? t.choices[t.choices.length - 1]!;
    if (c.openDownload) await this.d.openUrl(NEWEST_VERSION_URL).catch(() => undefined);
    if (c.decision.action === 'quit') this.d.quit();
    return c.decision;
  }

  async slowStart(done: AbortSignal): Promise<void> {
    const res = await this.d.show({ ...BASE, type: 'info', ...SLOW_START_TEXT, defaultId: 0, cancelId: 0, signal: done });
    if (!done.aborted && res.response === 1) this.d.quit();
  }

  async repaired(s: DbRepairSummary): Promise<void> {
    const t = repairedText(s);
    const buttons = s.movedTo ? ['OK', 'Show the old file'] : ['OK'];
    const res = await this.d.show({ ...BASE, type: 'info', ...t, buttons, defaultId: 0, cancelId: 0 });
    if (res.response === 1 && s.movedTo) this.d.showFile(s.movedTo);
  }
}
