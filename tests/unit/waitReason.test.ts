// "Why do changes wait?" in the sync popover (0.9).
import { describe, expect, it } from 'vitest';
import { waitReasonText } from '../../src/renderer/src/lib/waitReason';

describe('waitReasonText', () => {
  it.each([
    ['The mail server is busy or limits connections right now. Try again in a few minutes.', 'busy'],
    ['The server said: [UNAVAILABLE] Temporary failure', 'busy'],
    ['The server said: NO User is authenticated but not connected', 'busy'],
    ['Your disk is full. Free some space and try again.', 'disk of this PC is full'],
    ['The mailbox is full.', 'mailbox is full'],
    ['The server did not accept the email address or password. If your provider requires an app password, use that instead.', 'sign-in'],
    ['Could not make a secure connection. The server certificate may be invalid.', 'safe connection'],
    ['The server took too long to answer.', 'slow'],
    ['Could not reach the mail server. Check the address and your internet connection.', 'cannot reach'],
    ['The connection to the server was lost.', 'cannot reach'],
    ['The folder changed on the server. Try again in a moment.', 'folder changed'],
    ['The server did not accept the move. It said: no such thing', 'did not accept the change'],
    ['Something went wrong while talking to the mail server.', 'Something went wrong'],
    ["TypeError: Cannot read properties of undefined (reading 'uid')", 'Something went wrong'],
    // Folder changes and the other sentences of the engine.
    ['The server did not accept the folder. It said: [INUSE] the folder is in use', 'did not accept the change'],
    ['The server rejected the request.', 'did not accept the change'],
    ['The server did not do the move.', 'did not accept the change'],
    ['The server did not accept the search.', 'did not accept the change'],
    ['This account is not connected.', 'cannot reach'],
    ['Microsoft did not accept the sign-in. Sign in again.', 'sign-in'],
  ])('%s', (raw, words) => {
    expect(waitReasonText(raw)).toContain(words);
  });
});
