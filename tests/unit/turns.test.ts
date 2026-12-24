import { describe, expect, it } from 'vitest';
import { Turns } from '../../src/engine/messages/turns';

/** Is the wait over? (Nothing here takes real time.) */
const over = async (p: Promise<unknown>): Promise<boolean> => {
  let done = false;
  void p.then(() => (done = true));
  await new Promise((r) => setImmediate(r));
  return done;
};

describe('the order of the clicks', () => {
  it('waits for what was clicked before, never for what came later', async () => {
    const t = new Turns();
    const first = t.take(['a']);
    const empty = t.take(['a'], { folders: true });
    const later = t.take(['a']);
    const wait = t.before(empty);
    expect(await over(wait)).toBe(false);
    first.end();
    expect(await over(wait)).toBe(true);
    later.end();
  });

  it('an action of another account holds nobody up; one of both accounts does', async () => {
    const t = new Turns();
    t.take(['b']);
    const empty = t.take(['a'], { folders: true });
    expect(await over(t.before(empty))).toBe(true);
    empty.end();
    const both = t.take(['a', 'b']);
    const wait = t.before(t.take(['a']));
    expect(await over(wait)).toBe(false);
    both.end();
    expect(await over(wait)).toBe(true);
  });

  it('"delete for good" waits only for actions about the same mail, and for those whose mail is not known', async () => {
    const t = new Turns();
    t.take(['a'], { ids: [1, 2] });
    expect(await over(t.before(t.take(['a'], { ids: [3] })))).toBe(true);
    expect(await over(t.before(t.take(['a'], { ids: [2, 3] })))).toBe(false);
    const undo = t.take(['a']);
    const wait = t.before(t.take(['a'], { ids: [9] }));
    expect(await over(wait)).toBe(false);
    undo.end();
    expect(await over(wait)).toBe(true);
  });

  it('a new folder waits only for other changes of folders', async () => {
    const t = new Turns();
    t.take(['a']);
    const folder = t.take(['a'], { folders: true });
    const wait = t.before(t.take(['a'], { folders: true }), { folders: true });
    expect(await over(wait)).toBe(false);
    folder.end();
    expect(await over(wait)).toBe(true);
  });

  it('an action that fails gives its place back, and closing the app frees everybody', async () => {
    const t = new Turns();
    await expect(t.during(['a'], () => Promise.reject(new Error('no')))).rejects.toThrow('no');
    expect(await over(t.before(t.take(['a'])))).toBe(true);
    t.take(null);
    const wait = t.before(t.take(['a']));
    expect(await over(wait)).toBe(false);
    t.stop();
    expect(await over(wait)).toBe(true);
  });
});
