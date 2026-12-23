// The questions before closing: when they are asked and what they say.
import { describe, expect, it } from 'vitest';
import { QUIT_BUTTONS, quitQuestion, stuckQuestion, unsentQuestion } from '../../src/main/quitGuard';

describe('quit questions', () => {
  it('asks only when something cannot leave while Letterdock is closed', () => {
    expect(quitQuestion(null)).toBeNull(); // the engine does not answer: do not trap the user
    expect(quitQuestion({ scheduled: 0, waiting: 0 })).toBeNull();
  });

  it('scheduled messages: how many, and why', () => {
    expect(quitQuestion({ scheduled: 1, waiting: 0 })!.message).toBe('You have a scheduled message.');
    const q = quitQuestion({ scheduled: 2, waiting: 0 })!;
    expect(q.message).toBe('You have 2 scheduled messages.');
    expect(q.detail).toBe("Letterdock can't send scheduled messages while it is closed.");
  });

  it('messages that wait for the connection are part of the same question', () => {
    expect(quitQuestion({ scheduled: 0, waiting: 1 })).toEqual({
      message: 'You have a message that is not sent yet.',
      detail: 'There is no connection right now. Letterdock sends it the next time it is open and online.',
    });
    const both = quitQuestion({ scheduled: 1, waiting: 3 })!;
    expect(both.message).toBe('You have a scheduled message and 3 messages that are not sent yet.');
    expect(both.detail.split('\n')).toHaveLength(2);
  });

  it('after the last try: only what the user does not know yet', () => {
    expect(unsentQuestion(null, 0)).toBeNull();
    expect(unsentQuestion({ unsent: 0, failed: 0 }, 0)).toBeNull();
    expect(unsentQuestion({ unsent: 2, failed: 0 }, 2)).toBeNull();
    expect(unsentQuestion({ unsent: 1, failed: 0 }, 0)!.message).toBe('A message is not sent yet.');
    expect(unsentQuestion({ unsent: 0, failed: 2 }, 0)!.message).toBe("2 messages couldn't be sent.");
  });

  it('"Keep Letterdock open" is the first (default) button', () => {
    expect(QUIT_BUTTONS).toEqual(['Keep Letterdock open', 'Quit anyway']);
    expect(stuckQuestion(1).message).toBe('A message window is still open.');
  });
});
