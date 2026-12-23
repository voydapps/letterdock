import { describe, expect, it } from 'vitest';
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
