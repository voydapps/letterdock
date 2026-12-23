// The texts and buttons of the dialogs about the mail database.
import { describe, expect, it } from 'vitest';
import { DbDialogs, dbProblemText, NEWEST_VERSION_URL, repairedText } from '../../src/main/dbDialogs';
import type { DbProblemKind, DbRepairSummary } from '../../src/shared/internal';

const kinds: DbProblemKind[] = ['corrupt', 'newer', 'missing', 'full', 'locked', 'other'];
const text = (kind: DbProblemKind, running = false) => dbProblemText({ kind, detail: 'SQLITE_X', backupAt: null }, running, 'C:\\Data');
const summary: DbRepairSummary = { movedTo: 'C:\\Data\\damaged\\mail-1.db', backupAt: null, accounts: 2, rules: 1, scheduled: 3, drafts: 0, outbox: 0, marked: 4, looseFiles: 0, looseDir: null };

function dialogs(response: number) {
  const done: string[] = [];
  const shown: { buttons?: string[]; defaultId?: number; cancelId?: number }[] = [];
  const d = new DbDialogs({
    show: async (o) => {
      shown.push(o);
      return { response, checkboxChecked: false };
    },
    openUrl: async (u) => done.push(`url ${u}`),
    showFile: (p) => done.push(`file ${p}`),
    quit: () => done.push('quit'),
    dataDir: 'C:\\Data',
  });
  return { d, done, shown };
}

describe('database dialogs', () => {
  it('every problem has a clear message and a way out', () => {
    for (const k of kinds) {
      const t = text(k);
      expect(t.message.length, k).toBeGreaterThan(10);
      expect(t.choices[t.choices.length - 1]!.decision, k).toEqual({ action: 'quit' });
      expect(new Set(t.choices.map((c) => c.label)).size, k).toBe(t.choices.length);
    }
  });

  it('a repair always says that the old file stays', () => {
    for (const t of [text('corrupt'), text('corrupt', true), text('newer'), text('other')]) {
      expect(t.detail).toMatch(/is not deleted/);
      expect(t.choices.some((c) => c.decision.action === 'recover')).toBe(true);
    }
    // Problems that go away by themselves offer no repair.
    for (const t of [text('full'), text('locked')]) expect(t.choices.map((c) => c.label)).toEqual(['Try again', 'Quit']);
    expect(text('corrupt', true).choices[1]!.label).toBe('Later');
  });

  it('buttons do what they say', async () => {
    const a = dialogs(0);
    expect(await a.d.problem({ kind: 'newer', detail: '' }, false)).toEqual({ action: 'quit' });
    expect(a.done).toEqual([`url ${NEWEST_VERSION_URL}`, 'quit']);
    const b = dialogs(1);
    expect(await b.d.problem({ kind: 'missing', detail: '', backupAt: 0 }, false)).toEqual({ action: 'recover', recovery: 'fresh' });
    expect(b.done).toEqual([]);
    expect(b.shown[0]).toMatchObject({ buttons: ['Use the backup', 'Start empty', 'Quit'], defaultId: 0, cancelId: 2 });
    const c = dialogs(1);
    await c.d.repaired(summary);
    expect(c.done).toEqual(['file C:\\Data\\damaged\\mail-1.db']);
  });

  it('the slow-start dialog closes itself without quitting', async () => {
    const over = new AbortController();
    over.abort();
    const a = dialogs(1);
    await a.d.slowStart(over.signal);
    expect(a.done).toEqual([]);
    const b = dialogs(1);
    await b.d.slowStart(new AbortController().signal);
    expect(b.done).toEqual(['quit']);
  });

  it('tells what was kept', () => {
    expect(repairedText(summary).detail).toBe(
      'Kept: 2 accounts, 1 rule, 3 scheduled messages, 4 pinned or snoozed messages. Your mail is downloading again now.\n\n' +
        'The old file is here. You can delete it when everything looks right:\nC:\\Data\\damaged\\mail-1.db',
    );
    const bad = repairedText({ ...summary, accounts: 0, outbox: 1, backupAt: new Date(2026, 11, 20).getTime() });
    expect(repairedText({ ...summary, looseFiles: 2, looseDir: 'C:\\Data\\damaged\\unsent-1' }).detail).toContain('The entries of 2 unsent messages were lost. Their files are here.');
    expect(bad.detail).toContain('Please add them again');
    expect(bad.detail).toContain('backup of 20 December 2026');
    expect(bad.detail).toContain('One message was not sent yet and waits in the Outbox.');
  });
});
