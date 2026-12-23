import { describe, expect, it } from 'vitest';
import type { Folder } from '../../src/shared/ipc';
import { useApp } from '../../src/renderer/src/store/app';
import {
  folderConflictNotice,
  foundMailText,
  notBackText,
} from '../../src/renderer/src/lib/queueFailures';

describe('the line about mail that was missing', () => {
  it('uses the right form for one and for more', () => {
    expect(foundMailText(1)).toBe('Letterdock found 1 message that was missing.');
    expect(foundMailText(3)).toBe('Letterdock found 3 messages that were missing.');
  });
});

describe('the line after an undo that did not bring everything back', () => {
  it('uses the right form for one and for more', () => {
    expect(notBackText(1)).toBe(
      '1 message is not back after all: it was moved or deleted on another device.',
    );
    expect(notBackText(2)).toBe(
      '2 messages are not back after all: they were moved or deleted on another device.',
    );
  });
});

describe('a new folder that the server refuses', () => {
  const e = {
    type: 'folder:conflict',
    accountId: 'a',
    op: 'create',
    folderName: 'D',
    reason: 'refused',
  } as const;
  it('says where the mail for it is, when that is not its old place', () => {
    useApp.setState({ folders: [{ id: 7, role: 'trash', name: 'Papierkorb' } as Folder] });
    const text = "your account refused to create the folder 'D', so the change was undone.";
    expect(folderConflictNotice(e).text).toBe(text);
    expect(folderConflictNotice({ ...e, mailTo: 7 }).text).toBe(
      `${text} Mail that you moved into it from a deleted folder is now in Trash.`,
    );
  });
});

describe('a folder that was not deleted because it still holds mail', () => {
  it('does not blame the server, and says what to do', () => {
    const n = folderConflictNotice({
      type: 'folder:conflict',
      accountId: 'a',
      op: 'delete',
      folderName: 'Projects',
      reason: 'notEmpty',
    });
    expect(n).toEqual({
      text: "'Projects' was not deleted: it still holds mail. Open it to look, then try again. If you see no new mail there, delete the folder on the website of your mail provider.",
      tone: 'info',
    });
  });

  it('says it when it could not be found out', () => {
    const n = folderConflictNotice({
      type: 'folder:conflict',
      accountId: 'a',
      op: 'delete',
      folderName: 'Projects',
      reason: 'notChecked',
    });
    expect(n).toEqual({
      text: "'Projects' was not deleted: Letterdock could not check if it holds mail that you have not seen. Try again when the account is connected. If that does not help, delete the folder on the website of your mail provider.",
      tone: 'info',
    });
  });
});
