// What the main window says when it could not load: a slow start is not a failure.
import { describe, expect, it } from 'vitest';
import { loadErrorNotice } from '../../src/renderer/src/lib/loadError';
import { makeError, STILL_PREPARING } from '../../src/shared/errors';

describe('the main window could not load', () => {
  it('the engine still prepares: a calm line, without the word error or a Retry', () => {
    const n = loadErrorNotice(makeError('INTERNAL', 'x', { details: STILL_PREPARING }));
    expect(n).toEqual({ tone: 'info', text: 'Letterdock is preparing your mail after the update. This can take a few minutes.', retry: false });
  });

  it('a real failure stays red, with what went wrong', () => {
    const n = loadErrorNotice(makeError('DB_ERROR', 'The mail database could not be opened.'));
    expect(n).toEqual({ tone: 'danger', text: "Letterdock can't read its data. The mail database could not be opened.", retry: true });
  });
});
