// Why changes still wait (AccountStatus.pendingReason). The engine hands on what was said at the last try: its own
// sentence, what the server said, or an internal text. Known cases get plain words; the text itself is behind "Details".
const CASES: [RegExp, string][] = [
  [/disk is full/i, 'The disk of this PC is full. Free some space, then Letterdock tries again.'],
  [
    /busy|limits connections|throttl|too many|rate.?limit|bandwidth|try again later|temporar|unavailable|authenticated but not connected|mailbox is (currently )?locked/i,
    'The mail server is busy. Letterdock tries again by itself.',
  ],
  [/mailbox is full|over ?quota|quota/i, 'The mailbox is full. Delete some mail, then Letterdock tries again.'],
  [/password|sign.?in|authentication|invalid credentials/i, 'The mail server did not accept the sign-in. Check the account in Settings.'],
  [/secure connection|certificate/i, 'Letterdock cannot make a safe connection to the mail server.'],
  [/took too long|timed? ?out/i, 'The mail server is very slow to answer. Letterdock tries again by itself.'],
  [/could not reach|connection to the server was lost|not connected|connection/i, 'Letterdock cannot reach the mail server. It tries again by itself.'],
  [/folder changed on the server/i, 'The folder changed on the server. Letterdock tries again by itself.'],
  [/server (said|did not|rejected)/i, 'The mail server did not accept the change yet. Letterdock tries again by itself.'],
];

export function waitReasonText(reason: string): string {
  return CASES.find(([re]) => re.test(reason))?.[1] ?? 'Something went wrong. Letterdock tries again by itself.';
}
