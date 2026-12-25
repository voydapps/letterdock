// Development only: a fake window.api so the UI can be viewed in a plain browser
// (http://localhost:5173/?fake=1). Never included in production builds.
// It mimics the M2/M3 backend behaviour: moved messages keep their id and arrive in
// `messages:changed.updated`, sends always queue, undo tokens, search, OAuth waiting, outbox.
import { canPreview, previewKind } from '../../../shared/previewTypes';
import type {
  ApplyActionRes,
  SelectionApplyReq,
  SelectionCreateReq,
  EmlMessage,
  EmlOpenRes,
  Account,
  AccountStatus,
  ConversationRow,
  Address,
  AppEvent,
  AppSettings,
  ComposeDraft,
  DraftAttachment,
  DraftSyncState,
  Folder,
  IpcChannel,
  MessageBody,
  MessageHeader,
  OutboxItem,
  PreloadApi,
  Rule,
  RuleActivityItem,
  ScheduledItem,
  SendReq,
  UpdateStatus,
  UnsubscribeInfo,
  UnsubscribeMethod,
} from '../../../shared/ipc';
import { emlFileName } from '../../../shared/fileName';
import type { EmlErrorCode } from '../../../shared/emlErrors';
import { buildDemo } from './demoData';
import { fakeSenders } from './fakeSenders';
import { wideStatementHtml } from './wideStatementHtml';

const now = Date.now();
const isComposeWindow = location.pathname.endsWith('compose.html');
const isViewerWindow = location.pathname.endsWith('viewer.html');
// ?fake=1&scenario=demo: invented accounts and mail for the website pictures (see demoData.ts).
const DEMO = new URLSearchParams(location.search).get('scenario') === 'demo';
const demo = DEMO ? buildDemo(now, new URLSearchParams(location.search).get('widecard') === '1') : null;

const accounts: Account[] = [
  ['a1', 'Personal Gmail', 'alex.rivera@gmail.example', '#0F6CBD', 'gmail'],
  ['a2', 'Work Outlook', 'a.rivera@northfield.example', '#0E7C7B', 'outlook'],
  ['a3', 'iCloud', 'alex.rivera@icloud.example', '#C74B00', 'icloud'],
].map(([id, name, email, color, provider], i) => ({
  id: id!,
  email: email!,
  displayName: name!,
  color: color!,
  provider: provider as Account['provider'],
  authType: id === 'a2' ? 'oauth2' : 'password',
  oauthProvider: id === 'a2' ? 'microsoft' : null,
  imap: { host: 'imap.example', port: 993, security: 'ssl' },
  smtp: { host: 'smtp.example', port: 465, security: 'ssl' },
  username: email!,
  syncDays: 90,
  signature: id === 'a1' ? 'Alex Rivera\nPersonal' : id === 'a2' ? 'Alex Rivera\nNorthfield Ltd' : null,
  enabled: true,
  sortOrder: i,
  badge: name![0]!.toUpperCase(),
  inUnified: true,
}));

let fid = 1;
const folders: Folder[] = [];
for (const a of accounts) {
  for (const [role, name] of [
    ['inbox', 'INBOX'],
    ['drafts', 'Drafts'],
    ['sent', 'Sent'],
    ['archive', 'Archive'],
    ['junk', 'Spam'],
    ['trash', 'Trash'],
    [null, 'Projects'],
    [null, 'Receipts'],
  ] as const) {
    folders.push({
      id: fid++,
      accountId: a.id,
      path: name,
      name,
      role,
      delimiter: '/',
      unreadCount: 0,
      totalCount: 0,
      selectable: true,
    });
  }
}
const folderOf = (id: number) => folders.find((f) => f.id === id)!;
const roleFolder = (accountId: string, role: string) =>
  folders.find((f) => f.accountId === accountId && f.role === role)!;

const people = ['Jane Cooper', 'Marcus Webb', 'Priya Nair', 'Atlas Cloud Billing', 'Sofia Marchetti', 'Tom Ellery'];
const subjects = [
  'Quarterly budget review',
  'Dinner on Saturday?',
  'Website copy: v3 for review',
  'Your invoice for September is ready',
  'Photos from the weekend',
  'Re: Offsite agenda',
];
const messages: MessageHeader[] = [];
let mid = 1;
function seed(f: Folder, count: number, tag = ''): void {
  for (let i = 0; i < count; i++) {
    const p = (i + f.id) % people.length;
    messages.push({
      id: mid,
      accountId: f.accountId,
      folderId: f.id,
      uid: mid,
      messageIdHeader: `<m${mid}@x>`,
      subject: `${subjects[p]}${i > 5 ? ` (${i})` : ''}${tag}`,
      from: { name: people[p]!, address: `${people[p]!.split(' ')[0]!.toLowerCase()}@example.com` },
      to: [{ address: 'me@example.com' }],
      cc: [],
      date: now - i * 3_600_000 * (1 + (i % 7)) - f.id * 60_000,
      snippet: 'Hi team, attached is the draft for the Q4 budget. Please look at the marketing and tooling lines before Friday...',
      seen: i % 3 === 0 ? false : true,
      flagged: i % 11 === 0,
      answered: false,
      draft: f.role === 'drafts',
      hasAttachments: i % 4 === 0,
      size: 4000,
      bodyCached: true,
    });
    mid++;
  }
}
for (const f of folders.filter((x) => x.role === 'inbox')) seed(f, 90);
for (const a of accounts) {
  seed(roleFolder(a.id, 'trash'), 6, ' [in Trash]');
  seed(roleFolder(a.id, 'junk'), 5, ' [spam]');
  seed(roleFolder(a.id, 'drafts'), 4, ' [draft]');
  // Demo of the draft sync states (DESIGN-SPEC 3.7): saving, queued, failed, saved.
  const dm = messages.filter((m) => m.folderId === roleFolder(a.id, 'drafts').id);
  const states: DraftSyncState[] = ['saving', 'queued', 'failed', 'saved'];
  dm.forEach((m, i) => {
    m.draftSync = states[i % 4]!;
    m.localOnly = m.draftSync !== 'saved';
  });
  seed(roleFolder(a.id, 'archive'), 8, ' [archived]');
}

// ---------- email body fixtures for the dark-mode rendering work (DESIGN-SPEC 3.6.1) ----------
const fixtureBodies = new Map<number, { html: string | null; text: string | null }>();
function addFixture(subject: string, html: string | null, text: string | null, minutesAgo: number): void {
  const inbox = folders.find((x) => x.role === 'inbox')!;
  messages.push({
    id: mid,
    accountId: inbox.accountId,
    folderId: inbox.id,
    uid: mid,
    messageIdHeader: `<fx${mid}@x>`,
    subject,
    from: { name: 'Fixture Sender', address: 'fixture@example.com' },
    to: [{ address: 'me@example.com' }],
    cc: [],
    date: now - minutesAgo * 1000,
    snippet: subject,
    seen: false,
    flagged: false,
    answered: false,
    draft: false,
    hasAttachments: false,
    size: 2000,
    bodyCached: true,
  });
  fixtureBodies.set(mid, { html, text });
  mid++;
}
addFixture('Fixture: plain text "Test"', null, 'Test', 1);
// A GitHub-style notification: a short "Status" column next to wide ones, and very long URLs (table-squeeze bug).
addFixture(
  'Fixture: Table with a Status column and a long URL',
  `<div style="font-family:Arial"><p>Workflow run: all jobs have failed.</p><table style="width:100%;border-collapse:collapse" cellpadding="6"><tr style="text-align:left"><th>Status</th><th>Job</th><th>Run</th></tr><tr><td>Failed</td><td>build installer windows x64 with a long descriptive title that wraps</td><td><a href="https://example.com/runs/1">https://github.com/example-org/example-repo/actions/runs/123456789/job/987654321</a></td></tr><tr><td>Passed</td><td>lint</td><td>https://example.com/${'a'.repeat(200)}</td></tr></table><p>https://example.com/${'b'.repeat(300)}</p></div>`,
  null,
  1,
);
addFixture(
  'Fixture: Gmail simple compose',
  `<div dir="ltr"><div style="font-family:arial,helvetica,sans-serif;color:#000000">Hi Alex,<br><br>Here is the <a href="https://ok.example/plan">plan</a> we talked about. I wrote <code>npm run build</code> in the notes.</div><div><br></div><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Mon, 5 Oct 2026 at 10:41, Jane Cooper &lt;jane@example.com&gt; wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><div dir="ltr" style="color:#222222">Can you send the plan before Friday?<br>Thanks!</div></blockquote></div></div>`,
  null,
  2,
);
addFixture(
  'Fixture: designed newsletter (white body, brand header)',
  `<table width="100%" cellpadding="0" cellspacing="0" bgcolor="#f4f4f4" style="background-color:#f4f4f4"><tr><td align="center">
<table width="600" cellpadding="0" cellspacing="0" bgcolor="#ffffff" style="background-color:#ffffff;font-family:Arial,sans-serif">
<tr><td bgcolor="#0a66c2" style="background-color:#0a66c2;padding:24px;color:#ffffff;font-size:26px;font-weight:bold">Hollow Books Weekly</td></tr>
<tr><td style="padding:24px;color:#333333;font-size:15px"><h2 style="color:#7a2e0e;margin:0 0 8px">Autumn picks for you</h2>
<p style="color:#555555">Cozy reads for the first cold evenings. <a href="https://ok.example/books" style="color:#0a66c2">Browse the list</a>.</p>
<p style="color:#999999;font-size:13px">Light gray helper text that is hard to read on white.</p>
<img src="data:image/svg+xml;base64,PHN2ZyB4bWxucz0naHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmcnIHdpZHRoPSczMDAnIGhlaWdodD0nNjAnPjxyZWN0IHdpZHRoPSczMDAnIGhlaWdodD0nNjAnIGZpbGw9JyNmZmYnLz48dGV4dCB4PScxMCcgeT0nMzgnIGZpbGw9JyMwMDAnPkxvZ288L3RleHQ+PC9zdmc+" width="300" height="60" alt="Logo" style="display:block">
<table cellpadding="0" cellspacing="0"><tr><td bgcolor="#e8590c" style="background-color:#e8590c;padding:10px 18px;border-radius:4px"><a href="https://ok.example/buy" style="color:#ffffff;text-decoration:none;font-weight:bold">Shop now</a></td></tr></table>
</td></tr>
<tr><td style="border-top:1px solid #dddddd;padding:16px 24px;color:#888888;font-size:12px">You received this because you subscribed.</td></tr>
</table></td></tr></table>`,
  null,
  3,
);
addFixture(
  'Fixture: gradient / background-image newsletter',
  `<div style="background:linear-gradient(135deg,#ff9a9e,#fad0c4);font-family:Arial,sans-serif;padding:0;min-height:100%;height:100%">
<table width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:32px;color:#4a1d1d">
<h1 style="margin:0 0 8px;color:#4a1d1d">Summer sale ends tonight</h1>
<p style="color:#6b2a2a">Everything is 40% off. <a href="https://ok.example/sale" style="color:#8b1a1a">See deals</a></p>
</td></tr></table></div>`,
  null,
  4,
);
// ---------- conversations: a few real threads (DESIGN-SPEC 3.10) ----------
// A thread across Inbox, Sent, Archive and a draft; one whose newest message is mine; one with 3 mails.
function addMsg(accountId: string, role: string, o: Partial<MessageHeader> & { subject: string; minutesAgo: number }): void {
  const f = roleFolder(accountId, role);
  const { minutesAgo, ...rest } = o;
  messages.push({
    id: mid,
    accountId,
    folderId: f.id,
    uid: mid,
    messageIdHeader: `<th${mid}@x>`,
    from: { name: 'Jane Cooper', address: 'jane@example.com' },
    to: [{ address: accounts.find((a) => a.id === accountId)!.email }],
    cc: [],
    date: now - minutesAgo * 60_000,
    snippet: 'Thanks, I will send it on Friday. Let me know if anything changes before then...',
    seen: true,
    flagged: false,
    answered: false,
    draft: role === 'drafts',
    hasAttachments: false,
    size: 3000,
    bodyCached: true,
    ...rest,
  });
  mid++;
}
{
  const me = (id: string) => ({ name: 'Alex Rivera', address: accounts.find((a) => a.id === id)!.email });
  const t1 = 'Planning the autumn offsite';
  addMsg('a1', 'inbox', { subject: t1, minutesAgo: 60 * 24 * 5, snippet: 'Hi Alex, can we pick a date for the offsite? I think the second week of November works.' });
  addMsg('a1', 'sent', { subject: `Re: ${t1}`, minutesAgo: 60 * 24 * 4, from: me('a1'), to: [{ name: 'Jane Cooper', address: 'jane@example.com' }], snippet: 'Second week of November is fine for me. I will check the venue.' });
  addMsg('a1', 'inbox', { subject: `Re: ${t1}`, minutesAgo: 60 * 24 * 2, from: { name: 'Marcus Webb', address: 'marcus@example.com' }, seen: false, hasAttachments: true, snippet: 'I looked at the venue. Attached is the quote. It is a bit above budget.' });
  addMsg('a1', 'archive', { subject: `Re: ${t1}`, minutesAgo: 60 * 24, flagged: true, snippet: 'Let us keep the quote on file. Priya will compare two other venues.' });
  addMsg('a1', 'inbox', { subject: `Re: ${t1}`, minutesAgo: 190, seen: false, snippet: 'Great, so Thursday the 12th it is. I will send the invitation to everyone today.' });
  addMsg('a1', 'drafts', { subject: `Re: ${t1}`, minutesAgo: 30, from: me('a1'), to: [{ name: 'Jane Cooper', address: 'jane@example.com' }], snippet: 'Sounds good. One more thing about the', seen: true });
  const t2 = 'Invoice question';
  addMsg('a1', 'inbox', { subject: t2, minutesAgo: 400, from: { name: 'Priya Nair', address: 'priya@example.com' }, snippet: 'Could you confirm the invoice number for the October order?' });
  addMsg('a1', 'sent', { subject: `Re: ${t2}`, minutesAgo: 120, from: me('a1'), to: [{ name: 'Priya Nair', address: 'priya@example.com' }], snippet: 'It is INV-2041. I attached a copy to this message.', hasAttachments: true });
  const t3 = 'Q4 roadmap sign-off';
  addMsg('a2', 'inbox', { subject: t3, minutesAgo: 60 * 30, from: { name: 'Tom Ellery', address: 'tom@example.com' }, seen: false, snippet: 'Please sign off the Q4 roadmap by Wednesday.' });
  addMsg('a2', 'inbox', { subject: `Re: ${t3}`, minutesAgo: 60 * 20, from: { name: 'Sofia Marchetti', address: 'sofia@example.com' }, seen: false, snippet: 'I added the tooling items. Please check the second page.' });
  addMsg('a2', 'inbox', { subject: `Fwd: ${t3}`, minutesAgo: 60 * 6, from: { name: 'Tom Ellery', address: 'tom@example.com' }, seen: false, snippet: 'Forwarding the final version to the whole team.' });
}

if (demo) {
  // Replace the everyday dev data with the demo set (keeps the same arrays, others hold references).
  accounts.splice(0, accounts.length, ...demo.accounts);
  folders.splice(0, folders.length, ...demo.folders);
  messages.splice(0, messages.length, ...demo.messages);
  fixtureBodies.clear();
  mid = demo.nextMessageId;
}

// ?fake=1&scenario=light: every state of the light features (DESIGN-SPEC 3.13) on the everyday dev data, so each
// one can be looked at. The demo scenario (website pictures) is not touched.
const LIGHT = new URLSearchParams(location.search).get('scenario') === 'light';
/** Which unsubscribe case a message plays (see the 'unsubscribe.info' handler); falls back to id % 6. */
const unsubKinds = new Map<number, number>();
if (LIGHT) {
  const newestFirst = (a: MessageHeader, b: MessageHeader) => b.date - a.date || b.id - a.id;
  const inbox1 = folders.find((x) => x.accountId === 'a1' && x.role === 'inbox')!;
  const rows = messages.filter((m) => m.folderId === inbox1.id && !fixtureBodies.has(m.id)).sort(newestFirst);
  for (const i of [3, 7, 11]) rows[i]!.pinned = true; // Pinned group
  rows[5]!.muted = true; // muted conversation glyph
  for (const [i, hours] of [[1, 2], [4, 5]] as const) {
    rows[i]!.snoozeReturnedAt = now - hours * 3_600_000; // "Snoozed" chip
    rows[i]!.seen = false;
  }
  const at = (days: number, h: number) => {
    const d = new Date(now);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, h, 0).getTime();
  };
  rows[14]!.snoozedUntil = now + 3 * 3_600_000;
  rows[15]!.snoozedUntil = at(1, 8);
  rows[16]!.snoozedUntil = at(4, 9);
  rows[17]!.snoozedUntil = at(20, 8);
  const inbox2 = folders.find((x) => x.accountId === 'a2' && x.role === 'inbox');
  const other = messages.filter((m) => m.folderId === inbox2?.id).sort(newestFirst)[2];
  if (other) other.snoozedUntil = at(2, 8);
  const fx = (subject: string, html: string, kind: number | null, from?: { name: string; address: string }) => {
    const id = mid;
    addFixture(subject, html, null, 20 + id);
    if (kind !== null) unsubKinds.set(id, kind);
    if (from) messages.find((m) => m.id === id)!.from = from;
    return id;
  };
  const para = '<p>Hello Alex, here is what happened this week. Read on for the details and the links below.</p>';
  fx('Fixture: Trackers and a real picture', `<div style="font-family:Arial">${para}<img src="https://pics.example.org/photo.png" width="300" height="60" alt="A photo"><img src="https://open.convertkit.com/o/abc.gif" width="1" height="1"><img src="https://track.mailchimpapp.net/pixel.gif"><img src="https://metrics.unknownhost.example/p.gif" width="1" height="1" style="display:none"></div>`, 5);
  fx('Fixture: Four trackers, no pictures', `<div style="font-family:Arial">${para}<img src="https://a.list-manage.com/t.gif"><img src="https://b.sendgrid.net/wf/open?x=1"><img src="https://open.convertkit.com/o/1.gif"><img src="https://r.awstrack.me/I0/open"></div>`, 5);
  fx('Fixture: One hidden pixel', `<div style="font-family:Arial">${para}<img src="https://metrics.unknownhost.example/p.gif" width="1" height="1"></div>`, 5);
  fx('Fixture: Newsletter, one-click (verified)', `<div style="font-family:Arial">${para}</div>`, 0, { name: 'Brightloop Weekly', address: 'news@brightloop.example' });
  fx('Fixture: Newsletter, one-click fails (fails)', `<div style="font-family:Arial">${para}</div>`, 0, { name: 'Flaky Mailer', address: 'hello@flaky.example' });
  fx('Fixture: Newsletter by email only (unknown sender)', `<div style="font-family:Arial">${para}</div>`, 1, { name: 'Small Shop', address: 'shop@smallshop.example' });
  fx('Fixture: Newsletter, web page only', `<div style="font-family:Arial">${para}</div>`, 2, { name: 'Page Only', address: 'letters@pageonly.example' });
  fx('Fixture: Newsletter with a failed sender check', `<div style="font-family:Arial">${para}</div>`, 3, { name: 'Maybe Fake', address: 'promo@maybefake.example' });
  fx('Fixture: Newsletter you left before', `<div style="font-family:Arial">${para}</div>`, 0, { name: 'Old Letter', address: 'old@oldletter.example' });
}

messages.sort((a, b) => b.date - a.date || b.id - a.id);

function recount(): void {
  for (const f of folders) {
    const inFolder = messages.filter((m) => m.folderId === f.id);
    f.totalCount = inFolder.length;
    f.unreadCount = inFolder.filter((m) => !m.seen).length;
  }
}
recount();

const settings: AppSettings = {
  notifications: { enabled: true, mutedAccountIds: [], showPreview: true, sound: true },
  markReadDelayMs: 1500,
  afterRemove: 'stay',
  offerCleanup: true,
  mailTextSize: 14,
  useWindowsAccent: false,
  windowsAccent: `#${new URLSearchParams(location.search).get('accent') ?? '8e24aa'}`,
  remoteImages: 'block',
  theme: 'system',
  startMinimizedToTray: false,
  closeToTray: false,
  launchAtLogin: false,
  maxBodyCacheMB: 2048,
  prefetchDays: 30,
  imageCacheMaxMb: 500,
  imageCacheMaxAgeDays: 30,
  maxWorkConnectionsPerAccount: 2,
  verboseLogging: false,
  autoUpdateCheck: true,
  undoSendDelayMs: 5000,
  alwaysShowCcBcc: false,
  rememberComposeBounds: true,
  suggestFromAllAccounts: true,
  groupConversations: false,
  shortcutPreset: 'outlook',
  quickReplies: LIGHT || DEMO
    ? [
        { id: 'q1', name: 'Thanks, received', text: 'Thank you, I received it and will get back to you shortly.', accountId: null },
        { id: 'q2', name: 'Meeting reply', text: 'Thanks for the invitation.\nThursday works for me. See you then.', accountId: null },
        { id: 'q3', name: 'Out of office', text: 'I am away until Monday and will reply when I am back.', accountId: 'a1' },
      ]
    : [],
  recentCommands: [],
  snoozeTimes: { morning: '08:00', evening: '18:00', weekendMorning: '09:00' },
  showTrackerNotice: true,
  notifyActions: true,
  notifySnoozeReturn: true,
  badgeTaskbar: true,
  badgeTray: true,
  ...(demo?.settings ?? {}),
};

const statuses: AccountStatus[] = demo?.statuses ?? [
  { accountId: 'a1', state: 'online', lastSyncAt: now - 120_000, error: null, nextRetryAt: null, pendingCount: 0 },
  { accountId: 'a2', state: 'needs_reauth', lastSyncAt: null, error: { code: 'OAUTH_REAUTH_REQUIRED', message: 'Sign in again.', retryable: false }, nextRetryAt: null, pendingCount: 0 },
  {
    accountId: 'a3',
    state: 'auth_failed',
    lastSyncAt: null,
    error: { code: 'AUTH_FAILED', message: 'The server rejected the password.', retryable: false },
    nextRetryAt: null,
    pendingCount: 0,
  },
];

let updateStatus: UpdateStatus = { state: 'unavailable', currentVersion: '0.1.0-fake', reason: 'dev-build' };
const VERSION_NOW = DEMO ? '0.4.0' : '0.2.6';
const VERSION_NEXT = DEMO ? '0.4.1' : '0.2.7';

const html = (n: number) => `<div style="font-family:Arial,sans-serif"><h2 style="color:#7a2e0e">Out for delivery #${n}</h2>
<p>Hi Alex, your parcel from <b>Hollow Books</b> will arrive today.</p>
<img src="https://tracker.example/pixel.gif" width="200" height="60" alt="banner">
<p><a href="https://evil.example/login">https://bank.example/login</a></p>
<p><a href="https://ok.example/x">Track my parcel</a></p>
<script>alert('x')</script></div>`;

// ---------- contacts (recipient autocomplete) ----------
interface FakeContact {
  address: string;
  name: string | null;
  sentCount: number;
  lastUsed: number;
  isOwn: boolean;
  /** Account that knows this contact best (the others do not know it). */
  acc?: string;
}
const DAYS = 86_400_000;
const contactBook: FakeContact[] = [
  ...people.map((n, i) => ({
    address: `${n.split(' ')[0]!.toLowerCase()}@example.com`,
    name: n,
    sentCount: [14, 6, 0, 1, 3, 0][i]!,
    lastUsed: now - i * 6 * DAYS,
    isOwn: false,
    acc: i % 3 === 2 ? 'a2' : 'a1',
  })),
  { address: 'mark.jacobs@northfield.example', name: 'Mark Jacobs', sentCount: 2, lastUsed: now - 3 * DAYS, isOwn: false, acc: 'a2' },
  { address: 'marta.rossi@northfield.example', name: 'Marta Rossi', sentCount: 9, lastUsed: now - 1 * DAYS, isOwn: false, acc: 'a2' },
  { address: 'maria.chen@icloud.example', name: 'Maria Chen', sentCount: 3, lastUsed: now - 8 * DAYS, isOwn: false, acc: 'a3' },
  { address: 'jane.cooper@acme.example', name: 'Jane Cooper', sentCount: 0, lastUsed: now - 90 * DAYS, isOwn: false, acc: 'a2' },
  { address: 'anna.jamison@example.org', name: null, sentCount: 0, lastUsed: now - 200 * DAYS, isOwn: false },
  { address: 'jose.garcia@example.es', name: 'Jos\u00e9 Garc\u00eda', sentCount: 5, lastUsed: now - 2 * DAYS, isOwn: false },
  ...accounts.map((a) => ({ address: a.email, name: 'Alex Rivera', sentCount: 0, lastUsed: now, isOwn: true })),
];
if (demo) contactBook.splice(0, contactBook.length, ...demo.contacts);
const forgottenAddresses = new Set<string>();
const fold = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
type FakeSuggestion = FakeContact & { otherAccountId?: string };
function suggest(query: string, limit: number, accountId?: string): FakeSuggestion[] {
  const q = fold(query.trim());
  if (!q) return [];
  const starts = (text: string, sep: RegExp) => {
    const t = fold(text);
    for (let i = t.indexOf(q); i !== -1; i = t.indexOf(q, i + 1)) if (i === 0 || sep.test(t[i - 1]!)) return true;
    return false;
  };
  const all = settings.suggestFromAllAccounts;
  return contactBook
    .filter((c) => (c.name ? starts(c.name, /[\s\-'.]/) : false) || starts(c.address, /[.\-_@]/))
    .filter((c) => !accountId || c.isOwn || c.acc === undefined || c.acc === accountId || all)
    .map((c): FakeSuggestion => (accountId && !c.isOwn && c.acc !== undefined && c.acc !== accountId ? { ...c, otherAccountId: c.acc } : c))
    .sort(
      (a, b) =>
        Number(a.isOwn) - Number(b.isOwn) ||
        Number(!!a.otherAccountId) - Number(!!b.otherAccountId) ||
        b.sentCount - a.sentCount ||
        b.lastUsed - a.lastUsed,
    )
    .slice(0, limit);
}

// ---------- cross-window plumbing (the fake compose window is a second page) ----------
const listeners = new Set<(e: AppEvent) => void>();
const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('letterdock-fake') : null;
function emitLocal(e: AppEvent): void {
  for (const l of listeners) l(e);
}
/** Only the other windows get it (the sending window does not). */
function emitToOtherWindows(e: AppEvent): void {
  channel?.postMessage(e);
}
function emit(e: AppEvent): void {
  emitLocal(e);
  channel?.postMessage(e);
}
/**
 * Changes to messages made in one fake page (a message window deleting, say), so the other page's
 * copy of the mail follows. Without it the main window would not know the message was moved.
 */
interface Mutation {
  move?: { id: number; folderId: number }[];
  remove?: number[];
  set?: { id: number; seen?: boolean; flagged?: boolean }[];
}
function mutateOthers(mu: Mutation): void {
  channel?.postMessage({ type: 'fake:mutate', mu });
}
function applyMutation(mu: Mutation): void {
  for (const x of mu.move ?? []) {
    const m = messages.find((y) => y.id === x.id);
    if (m) m.folderId = x.folderId;
  }
  for (const id of mu.remove ?? []) {
    const at = messages.findIndex((y) => y.id === id);
    if (at >= 0) messages.splice(at, 1);
  }
  for (const x of mu.set ?? []) {
    const m = messages.find((y) => y.id === x.id);
    if (!m) continue;
    if (x.seen !== undefined) m.seen = x.seen;
    if (x.flagged !== undefined) m.flagged = x.flagged;
  }
  recount();
}
channel?.addEventListener('message', (m: MessageEvent<AppEvent | { type: 'fake:mutate'; mu: Mutation }>) => {
  if (m.data.type === 'fake:mutate') {
    applyMutation(m.data.mu);
    return;
  }
  emitLocal(m.data);
  if (!isComposeWindow && !isViewerWindow && m.data.type === 'outbox:changed') armOutbox();
});

const LS_PREFIX = DEMO ? 'fake.demo.' : 'fake.';
const LS = {
  get<T>(k: string, d: T): T {
    try {
      const v = localStorage.getItem(LS_PREFIX + k);
      return v ? (JSON.parse(v) as T) : d;
    } catch {
      return d;
    }
  },
  set(k: string, v: unknown): void {
    try {
      localStorage.setItem(LS_PREFIX + k, JSON.stringify(v));
    } catch {
      /* ignore */
    }
  },
};

// Settings survive a reload of the fake page, so a state can be set up once.
Object.assign(settings, LS.get<Partial<AppSettings>>('settings', {}));

interface StoredOutbox extends OutboxItem {
  req: SendReq;
}
const readOutbox = (): StoredOutbox[] => LS.get<StoredOutbox[]>('outbox', []);
const writeOutbox = (l: StoredOutbox[]) => LS.set('outbox', l);
const drafts = (): Record<string, SendReq> => LS.get('drafts', {});
const saveDrafts = (d: Record<string, SendReq>) => LS.set('drafts', d);

// ---------- rules (simple fake; they never run on the fake mail) ----------
/** Three rules to look at: one with two actions, one for every account and off, one whose folder is gone. Clear `fake.rules` in localStorage to make them again. */
function seedRules(): Rule[] {
  if (demo) return demo.rules;
  const t = Date.now();
  const receipts = folders.find((f) => f.accountId === 'a1' && f.name === 'Receipts')!;
  const base = { enabled: true, matchMode: 'all' as const, trigger: 'inbox' as const, createdAt: t - 5 * 86_400_000, warning: null };
  const noAct = { markRead: false, flag: false, delete: false, stop: false };
  return [
    { ...base, id: 11, position: 1, name: 'Receipts', accountId: 'a1', conditions: [{ field: 'from', value: 'shop@acme.com' }], actions: { ...noAct, moveToFolderId: receipts.id, moveToFolderPath: 'Receipts', markRead: true } },
    { ...base, id: 12, position: 2, name: 'Newsletters', enabled: false, accountId: null, matchMode: 'any' as const, conditions: [{ field: 'subject', value: 'newsletter' }, { field: 'from', value: 'news@' }], actions: { ...noAct, flag: true } },
    {
      ...base,
      id: 13,
      position: 3,
      name: 'Old projects',
      enabled: false,
      accountId: 'a2',
      conditions: [{ field: 'toCc', value: 'projects@northfield.example' }, { field: 'hasAttachment' }],
      actions: { ...noAct, moveToFolderId: 9999, moveToFolderPath: 'Projects/2025', stop: true },
      warning: { kind: 'folderMissing' as const, message: "Folder 'Projects/2025' is missing. Edit the rule to choose another.", folderPath: 'Projects/2025' },
    },
  ] as Rule[];
}
function seedActivity(): RuleActivityItem[] {
  if (demo) return demo.activity;
  const t = Date.now();
  const e = (id: number, minutesAgo: number, o: Partial<RuleActivityItem>): RuleActivityItem => ({
    id,
    ts: t - minutesAgo * 60_000,
    ruleId: 11,
    ruleName: 'Receipts',
    ruleDeleted: false,
    accountId: 'a1',
    count: 1,
    subject: null,
    sender: null,
    summary: 'Moved to Receipts, marked as read',
    runNow: false,
    undone: false,
    canUndo: true,
    warning: false,
    ...o,
  });
  return [
    e(1, 12, { subject: 'Order #4411 shipped', sender: 'shop@acme.com' }),
    e(2, 26 * 60, { ruleId: 12, ruleName: 'Newsletters', count: 12, summary: 'Flagged', runNow: true }),
    e(3, 27 * 60, { subject: 'Order #4388', sender: 'shop@acme.com', undone: true }),
    e(4, 3 * 24 * 60, { subject: 'Your receipt', sender: 'shop@acme.com', canUndo: false }),
    e(5, 4 * 24 * 60, { ruleId: null, ruleName: 'Spring sale', ruleDeleted: true, subject: 'Hello', sender: 'promo@brand.example', summary: 'Moved to Trash' }),
    e(6, 5 * 24 * 60, { ruleId: 13, ruleName: 'Old projects', accountId: 'a2', count: 0, subject: null, sender: null, summary: "Switched off: the folder 'Projects/2025' is missing", warning: true, canUndo: false }),
  ];
}
const runTimers = new Map<string, ReturnType<typeof setTimeout>[]>();
const ruleSummaryFake = (r: Rule): string =>
  [r.actions.moveToFolderId ? `Moved to ${r.actions.moveToFolderPath ?? 'a folder'}` : '', r.actions.markRead ? 'marked as read' : '', r.actions.flag ? 'flagged' : '', r.actions.delete ? 'moved to Trash' : '']
    .filter(Boolean)
    .join(', ') || 'Checked';
const readRules = (): Rule[] => {
  const stored = LS.get<Rule[] | null>('rules', null);
  if (stored) return stored;
  const seeded = seedRules();
  LS.set('rules', seeded);
  return seeded;
};
const writeRules = (l: Rule[]) => LS.set('rules', l.map((r, i) => ({ ...r, position: i + 1 })));
const readActivity = (): RuleActivityItem[] => {
  const stored = LS.get<RuleActivityItem[] | null>('rulesActivity', null);
  if (stored) return stored;
  const seeded = seedActivity();
  LS.set('rulesActivity', seeded);
  return seeded;
};

// ---------- send later (kept in localStorage so the compose window and the main window share it) ----------
interface FakeScheduled extends ScheduledItem {
  req: SendReq;
}
/** One of each state of the Scheduled view (DESIGN-SPEC 3.11), made once. Clear `fake.scheduled` in localStorage to make them again. */
function seedScheduled(): FakeScheduled[] {
  if (demo) return demo.scheduled;
  const t = Date.now();
  const H = 3_600_000;
  const day = (n: number, hour: number) => {
    const d = new Date(t);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, hour, 0).getTime();
  };
  const make = (
    id: number,
    accountId: string,
    subject: string,
    to: Address[],
    sendAt: number,
    extra: Partial<ScheduledItem> = {},
    text = 'Hi, here is the text I wrote earlier. It is sent by Letterdock at the time you chose.',
  ): FakeScheduled => {
    const req: SendReq = { draftId: `sch-draft-${id}`, accountId, to, cc: [], bcc: [], subject, html: `<p>${text}</p>`, attachmentTokens: extra.hasAttachments ? ['tok'] : [] };
    return { id, accountId, draftId: req.draftId, subject, to, cc: [], snippet: text, hasAttachments: false, sendAt, createdAt: t - H, status: 'scheduled', waiting: null, lastError: null, attempt: 0, overdueMs: 0, ...extra, req };
  };
  const jane = [{ name: 'Jane Cooper', address: 'jane@example.com' }];
  const evening = day(0, 18) > t + 2 * H ? day(0, 18) : t + 3 * H;
  return [
    make(101, 'a1', 'Offsite venue shortlist', jane, evening, { hasAttachments: true }),
    make(102, 'a1', 'Happy birthday, Marcus!', [{ name: 'Marcus Webb', address: 'marcus@example.com' }], day(1, 8)),
    make(103, 'a1', 'Contract draft v2', [{ name: 'Priya Nair', address: 'priya@example.com' }], t - 20_000, { status: 'sending' }),
    make(104, 'a1', 'Parking permit', [{ address: 'office@example.com' }], t - 90_000, { waiting: 'offline' }),
    make(105, 'a2', 'Q4 numbers for Tom', [{ name: 'Tom Ellery', address: 'tom@example.com' }, { address: 'finance@example.com' }], t - 120_000, { waiting: 'signIn' }),
    make(106, 'a2', 'See you at 9 tomorrow', [{ name: 'Sofia Marchetti', address: 'sofia@example.com' }], t - 3 * 86_400_000, { status: 'held', overdueMs: 3 * 86_400_000 }),
    make(107, 'a3', 'Weekly report', [{ name: 'Atlas Cloud Billing', address: 'billing@example.com' }], day(6, 9)),
    make(108, 'a3', 'Photos from the weekend', jane, t - 40 * 60_000, { status: 'failed', lastError: 'One of the attachments is no longer on this PC.', hasAttachments: true }),
  ];
}
const readScheduled = (): FakeScheduled[] => {
  const stored = LS.get<FakeScheduled[] | null>('scheduled', null);
  if (stored) return stored;
  const seeded = seedScheduled();
  LS.set('scheduled', seeded);
  return seeded;
};
const writeScheduled = (l: FakeScheduled[]) => LS.set('scheduled', l);
const strip = ({ req: _req, ...item }: FakeScheduled): ScheduledItem => ({ ...item, overdueMs: Math.max(0, Date.now() - item.sendAt) });

const timers = new Map<number, ReturnType<typeof setTimeout>>();
function armOutbox(): void {
  for (const it of readOutbox()) {
    if (it.state !== 'queued' || timers.has(it.id)) continue;
    timers.set(
      it.id,
      setTimeout(() => runSend(it.id), Math.max(0, it.sendAt - Date.now())),
    );
  }
}
function runSend(id: number): void {
  timers.delete(id);
  let list = readOutbox();
  const it = list.find((x) => x.id === id);
  if (!it || it.state !== 'queued') return;
  it.state = 'sending';
  writeOutbox(list);
  emit({ type: 'outbox:changed' });
  setTimeout(() => {
    list = readOutbox();
    const cur = list.find((x) => x.id === id);
    if (!cur) return;
    if (/fail/i.test(cur.subject)) {
      cur.state = 'failed';
      cur.attempts += 1;
      cur.lastError = 'The server refused the connection (fake).';
      writeOutbox(list);
      emit({ type: 'outbox:changed' });
      emit({ type: 'send:result', outboxId: id, ok: false, error: { code: 'HOST_UNREACHABLE', message: "Couldn't reach the mail server (fake).", retryable: true } });
      return;
    }
    writeOutbox(list.filter((x) => x.id !== id));
    emit({ type: 'outbox:changed' });
    emit(
      /reject/i.test(cur.subject)
        ? { type: 'send:result', outboxId: id, ok: true, error: { code: 'SERVER_REJECTED', message: 'The server refused these addresses: nobody@example.com', retryable: false } }
        : { type: 'send:result', outboxId: id, ok: true },
    );
  }, 1200);
}


// ---------- .eml files (DESIGN-SPEC 3.14) ----------
// Tokens of the fake file messages: demo-plain, demo-html (remote image and a tracker pixel, a cid image),
// demo-attach (attachments, one risky), demo-empty, demo-nosender. demo-gone is a token the engine has forgotten.
// Hook: window.__fakeEmlDelay = ms makes eml.get slow (to see the loading skeleton, which shows after 300 ms).
// Hook: window.__fakeEmlResult = { opened, total, notice, errors } decides what the picker and a drop answer.
// File names decide the scenario of eml.openPaths: .msg, big, junk, bad, html, attach.
const EML_TEXT: Record<string, string> = {
  unreadable: 'Letterdock could not read this file.',
  notEmail: 'This file does not look like an email message.',
  tooLarge: 'This file is too large to open (limit 50 MB).',
  msgUnsupported:
    'Outlook .msg files are not supported. In Outlook, use Save As and choose the .eml format, or forward the message as an attachment.',
  wrongType: 'Letterdock opens .eml files only.',
};
const EML_PIXEL_PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='),
  (c) => c.charCodeAt(0),
);
const emlNames = new Map<string, string>();

function fakeEmlMessage(token: string): EmlMessage | null {
  if (token === 'demo-gone') return null;
  const base = (over: Partial<MessageHeader>, body: Partial<MessageBody>): EmlMessage => {
    const header: MessageHeader = {
      id: -1, accountId: '', folderId: -1, uid: 0, messageIdHeader: '<file-demo@example.com>',
      subject: 'Invoice for October', from: { name: 'Jane Cooper', address: 'jane@acme.example' },
      to: [{ name: 'You', address: 'you@example.com' }, { address: 'marcus@example.com' }], cc: [{ address: 'finance@acme.example' }],
      date: Date.parse('2026-10-05T10:42:00Z'), snippet: '', seen: true, flagged: false, answered: false, draft: false,
      hasAttachments: false, size: 4200, bodyCached: true, ...over,
    };
    return {
      token,
      fileName: emlNames.get(token) ?? 'invoice-october.eml',
      filePath: 'C:\\Users\\you\\Documents\\Saved mail\\invoice-october.eml',
      header,
      body: {
        id: -1, header, bcc: [], replyTo: [], inReplyTo: null, references: null, html: null, text: null, attachments: [],
        hasRemoteImages: false, senderImagesAllowed: false, truncated: false, ...body,
      },
    };
  };
  switch (token) {
    case 'demo-html':
      return base({}, {
        html: '<div style="font-family:Segoe UI,Arial"><h2>October invoice</h2><p>Hello, the invoice is attached. See the picture below.</p><p><img src="cid:logo" width="64" height="64" alt="logo"></p><p><img src="https://images.example.com/banner.png" width="400" height="80" alt="banner"></p><p><a href="https://example.com/pay">Pay online</a></p><img src="https://track.example.net/open.gif?u=1" width="1" height="1" alt=""></div>',
        text: 'October invoice',
        hasRemoteImages: true,
        attachments: [{ id: 1, filename: null, contentType: 'image/png', size: 95, contentId: 'logo', inline: true }],
      });
    case 'demo-attach':
      return base({ hasAttachments: true }, {
        text: 'Hello,\n\nPlease find the files attached.\n\nOn Mon, 5 Oct 2026, Jane wrote:\n> Earlier text\n> more earlier text\n',
        attachments: [
          { id: 1, filename: 'invoice.pdf', contentType: 'application/pdf', size: 245760, contentId: null, inline: false },
          { id: 2, filename: 'Weekly report.eml', contentType: 'message/rfc822', size: 8123, contentId: null, inline: false },
          { id: 3, filename: 'setup.exe', contentType: 'application/octet-stream', size: 1048576, contentId: null, inline: false },
        ],
      });
    case 'demo-empty':
      return base({ subject: '', from: null, to: [], cc: [], hasAttachments: false }, { text: null, html: null });
    case 'demo-nosender':
      return base({ from: null, subject: 'Message without a sender' }, { text: 'This file has no From header.' });
    default:
      return base({}, { text: 'Hello,\n\nThis message was saved as a file. It is shown read-only.\n\nThanks,\nJane' });
  }
}

function fakeEmlOpen(paths: string[]): EmlOpenRes {
  const forced = (window as unknown as { __fakeEmlResult?: EmlOpenRes }).__fakeEmlResult;
  if (forced) return forced;
  const res: EmlOpenRes = {
    opened: 0,
    total: paths.length,
    notice: paths.length > 5 ? `Opened the first 5 of ${paths.length} files.` : null,
    errors: [],
  };
  for (const path of paths.slice(0, 5)) {
    const fileName = path.split(/[\\/]/).pop() ?? path;
    const code = /\.msg$/i.test(fileName)
      ? 'msgUnsupported'
      : !/\.eml$/i.test(fileName)
        ? 'wrongType'
        : /big/i.test(fileName)
          ? 'tooLarge'
          : /junk/i.test(fileName)
            ? 'notEmail'
            : /bad/i.test(fileName)
              ? 'unreadable'
              : null;
    if (code) {
      res.errors.push({ code: code as EmlErrorCode, message: EML_TEXT[code]!, fileName });
      continue;
    }
    const token = /html/i.test(fileName) ? 'demo-html' : /attach/i.test(fileName) ? 'demo-attach' : 'demo-plain';
    emlNames.set(token, fileName);
    window.open(`viewer.html?fake=1#eml=${token}`, '_blank', 'popup,width=860,height=720');
    res.opened++;
  }
  return res;
}

// ---------- helpers ----------
const delay = <T>(v: T, ms = 120) => new Promise<T>((r) => setTimeout(() => r(v), ms));
const err = (code: string, message: string, retryable = false) => Promise.reject({ code, message, retryable });

// Undo tokens live in localStorage, so the message window and the main window see the same ones
// (the message window deletes, the main window shows the Undo toast and runs the Undo).
type UndoMoves = { id: number; folderId: number }[];
const UNDO_MS = 60_000;
const undoStore = {
  all(): Record<string, { moved: UndoMoves; exp: number }> {
    const t = Date.now();
    const cur = LS.get<Record<string, { moved: UndoMoves; exp: number }>>('undo', {});
    return Object.fromEntries(Object.entries(cur).filter(([, v]) => v.exp > t));
  },
  add(moved: UndoMoves): string {
    const token = `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    LS.set('undo', { ...this.all(), [token]: { moved, exp: Date.now() + UNDO_MS } });
    return token;
  },
  take(token: string): UndoMoves | null {
    const all = this.all();
    const hit = all[token];
    if (!hit) return null;
    delete all[token];
    LS.set('undo', all);
    return hit.moved;
  },
};
// Messages whose full text was opened (here or in the other window): Save as .eml works offline for them.
const openedIds = {
  has: (id: number): boolean => LS.get<number[]>('opened', []).includes(id),
  add(id: number): void {
    const cur = LS.get<number[]>('opened', []);
    if (!cur.includes(id)) LS.set('opened', [...cur.slice(-199), id]);
  },
};
const allowed = new Set<string>(['jane@example.com']);
let attSeq = 1;

function scopeFilter(scope: { kind: string; folderId?: number; accountId?: string; address?: string; includeTrash?: boolean }) {
  return (m: MessageHeader) => {
    const role = folderOf(m.folderId).role;
    if (scope.kind === 'sender') {
      const hidden = ['junk', 'drafts', 'sent', ...(scope.includeTrash ? [] : ['trash'])];
      return m.from?.address.toLowerCase() === scope.address!.toLowerCase() && !hidden.includes(role ?? '');
    }
    if (m.snoozedUntil) return false; // snoozed mail is hidden (DESIGN-SPEC 3.13.2)
    // Accounts hidden from All inboxes (Account.inUnified false) are left out of the unified views only.
    if (scope.kind.startsWith('unified') && accounts.find((a) => a.id === m.accountId)?.inUnified === false) return false;
    if (scope.kind === 'folder') return m.folderId === scope.folderId;
    if (scope.kind === 'accountInbox') return m.accountId === scope.accountId && role === 'inbox';
    if (scope.kind === 'unifiedFlagged') return m.flagged && role !== 'trash' && role !== 'junk';
    if (scope.kind === 'unifiedUnread') return !m.seen && role === 'inbox';
    return role === 'inbox';
  };
}

// ---------- conversations (simple fake: same account + same subject without Re:/Fwd:) ----------
const plainSubject = (s: string) => s.replace(/^\s*((re|fwd?|aw|sv)\s*:\s*)+/i, '').trim();
const threadOfFake = (m: MessageHeader) => `fake:${m.accountId}:${plainSubject(m.subject).toLowerCase()}`;
for (const m of messages) m.threadId = threadOfFake(m);
function fakeConversationRows(scope: { kind: string; folderId?: number; accountId?: string }, unreadOnly: boolean): ConversationRow[] {
  const inScope = scopeFilter(scope);
  const own = new Set(accounts.map((a) => a.email.toLowerCase()));
  const member = new Set(messages.filter((m) => inScope(m) && (!unreadOnly || !m.seen)).map(threadOfFake));
  const byThread = new Map<string, MessageHeader[]>();
  for (const m of messages) {
    const key = threadOfFake(m);
    if (!member.has(key)) continue;
    const role = folderOf(m.folderId).role;
    const included = scope.kind === 'folder' && folderOf(scope.folderId!).role !== 'inbox' ? m.folderId === scope.folderId : role === 'inbox' || role === 'sent' || role === 'archive';
    if (!included) continue;
    byThread.set(key, [...(byThread.get(key) ?? []), m]);
  }
  const rows: ConversationRow[] = [];
  for (const [threadId, list] of byThread) {
    list.sort((a, b) => a.date - b.date || a.id - b.id);
    const latest = list[list.length - 1]!;
    rows.push({
      threadId,
      accountId: latest.accountId,
      count: list.length,
      unreadCount: list.filter((m) => !m.seen).length,
      hasFlag: list.some((m) => m.flagged),
      hasAttachment: list.some((m) => m.hasAttachments),
      // From the newest message only (DESIGN-SPEC 3.16).
      ...(latest.answered ? { answered: true as const } : {}),
      ...(latest.forwarded ? { forwarded: true as const } : {}),
      participants: [...new Map([...list].reverse().map((m) => [m.from?.address ?? '?', { name: m.from?.name ?? null, address: m.from?.address ?? '?', isMe: own.has((m.from?.address ?? '').toLowerCase()), hasUnread: list.some((x) => x.from?.address === m.from?.address && !x.seen) }])).values()],
      latest: { id: latest.id, subject: latest.subject, title: plainSubject(latest.subject), snippet: latest.snippet, date: latest.date, fromMe: own.has((latest.from?.address ?? '').toLowerCase()), from: latest.from, to: latest.to },
      folderMessageIds: list.filter(inScope).map((m) => m.id),
      messageIds: list.map((m) => m.id),
    });
  }
  return rows.sort((a, b) => b.latest.date - a.latest.date || b.latest.id - a.latest.id);
}

interface Parsed {
  words: string[];
  from: string[];
  to: string[];
  subject: string[];
  account: string[];
  folder: string[];
  is: string[];
  attach: boolean;
  before: number | null;
  after: number | null;
  chips: string[];
}
function parseQuery(q: string): Parsed {
  const p: Parsed = { words: [], from: [], to: [], subject: [], account: [], folder: [], is: [], attach: false, before: null, after: null, chips: [] };
  const re = /(\w+):("[^"]*"|\S+)|"([^"]+)"|(\S+)/g;
  for (const m of q.matchAll(re)) {
    const [, op, val, phrase, word] = m;
    if (op) {
      const v = val!.replace(/^"|"$/g, '').toLowerCase();
      const o = op.toLowerCase();
      if (o === 'from') p.from.push(v);
      else if (o === 'to') p.to.push(v);
      else if (o === 'subject') p.subject.push(v);
      else if (o === 'account') p.account.push(v);
      else if (o === 'folder' || o === 'in') p.folder.push(v);
      else if (o === 'is') p.is.push(v);
      else if (o === 'has' && v === 'attachment') p.attach = true;
      else if (o === 'before') p.before = Date.parse(v);
      else if (o === 'after') p.after = Date.parse(v);
      else {
        p.words.push(m[0].toLowerCase());
        continue;
      }
      p.chips.push(`${o}:${v}`);
    } else if (phrase) p.words.push(phrase.toLowerCase());
    else if (word) p.words.push(word.toLowerCase());
  }
  return p;
}
function searchLocal(query: string, accountId?: string) {
  const p = parseQuery(query);
  if (!query.trim()) return { items: [], parsedFilters: [], totalApprox: 0, coverage: { messagesIndexed: messages.length, bodiesIndexed: messages.length - 40 } };
  const items = messages.filter((m) => {
    const f = folderOf(m.folderId);
    if (accountId && m.accountId !== accountId) return false;
    if (p.account.length && !p.account.some((a) => accounts.find((x) => x.id === m.accountId)!.displayName.toLowerCase().includes(a))) return false;
    if (p.folder.length) {
      if (!p.folder.some((x) => f.name.toLowerCase().includes(x) || f.role === x)) return false;
    } else if (f.role === 'trash' || f.role === 'junk') return false;
    const sender = `${m.from?.name ?? ''} ${m.from?.address ?? ''}`.toLowerCase();
    if (p.from.length && !p.from.every((x) => sender.includes(x))) return false;
    if (p.to.length && !p.to.every((x) => m.to.some((t) => t.address.toLowerCase().includes(x)))) return false;
    if (p.subject.length && !p.subject.every((x) => m.subject.toLowerCase().includes(x))) return false;
    if (p.is.includes('unread') && m.seen) return false;
    if (p.is.includes('read') && !m.seen) return false;
    if (p.is.includes('flagged') && !m.flagged) return false;
    if (p.attach && !m.hasAttachments) return false;
    if (p.before !== null && m.date >= p.before) return false;
    if (p.after !== null && m.date < p.after) return false;
    const hay = `${m.subject} ${m.snippet} ${sender}`.toLowerCase();
    return p.words.every((w) => hay.includes(w));
  });
  return {
    items: items.slice(0, 300).map((m, i) => ({ ...m, rank: i })),
    parsedFilters: p.chips,
    totalApprox: items.length,
    coverage: { messagesIndexed: messages.length, bodiesIndexed: messages.length - 40 },
  };
}

/** Unread count of the Inboxes that are in All inboxes (sidebar number, tray, taskbar badge). */
function unifiedUnread(): number {
  return folders.filter((f) => f.role === 'inbox' && accounts.find((a) => a.id === f.accountId)?.inUnified !== false).reduce((n, f) => n + f.unreadCount, 0);
}

function changed(partial: { updated?: number[]; removed?: number[]; added?: number[]; folderIds: number[] }): void {
  recount();
  emit({ type: 'messages:changed', added: partial.added ?? [], updated: partial.updated ?? [], removed: partial.removed ?? [], folderIds: partial.folderIds });
  emit({
    type: 'counts:changed',
    unifiedInboxUnread: unifiedUnread(),
    perFolder: folders.map((f) => ({ folderId: f.id, unread: f.unreadCount, total: f.totalCount })),
  });
}

function destFor(action: { type: string; destFolderId?: number }, m: MessageHeader): number | null {
  switch (action.type) {
    case 'move':
      return action.destFolderId!;
    case 'archive':
      return roleFolder(m.accountId, 'archive').id;
    case 'delete':
      return roleFolder(m.accountId, 'trash').id;
    case 'spam':
      return roleFolder(m.accountId, 'junk').id;
    case 'notSpam':
      return roleFolder(m.accountId, 'inbox').id;
    default:
      return null;
  }
}

function quoteOf(m: MessageHeader): string {
  const who = m.from?.name ?? m.from?.address ?? 'someone';
  return `<div class="letterdock-quote-intro">On ${new Date(m.date).toLocaleString()}, ${who} wrote:</div><blockquote class="letterdock-quote" type="cite" style="margin:0 0 0 .8ex;border-left:2px solid #c8c8c8;padding-left:1ex">${m.snippet}</blockquote>`;
}
const sigHtml = (a: Account) =>
  a.signature ? `<div class="letterdock-signature">-- <br>${a.signature.replace(/\n/g, '<br>')}</div>` : '';

function oauthNow() {
  return { microsoft: { clientIdOverride: '', builtInClientId: '00000000-0000-4000-8000-000000000000', effectiveClientId: '00000000-0000-4000-8000-000000000000', tenant: 'common' } };
}
const oauthWaits = new Map<string, { cancel: () => void }>();
let sessionSeq = 1;

const unsubscribedFake = new Map<string, { at: number; method: UnsubscribeMethod['kind'] }>();
if (LIGHT) unsubscribedFake.set('a1|old@oldletter.example', { at: now - 8 * 86_400_000, method: 'one-click' });
function fakeFromSender(accountId: string, address: string): MessageHeader[] {
  return messages.filter((m) => {
    const role = folderOf(m.folderId).role;
    return m.accountId === accountId && m.from?.address.toLowerCase() === address.toLowerCase() && role !== 'trash' && role !== 'junk' && role !== 'drafts' && role !== 'sent';
  });
}
/** Message ids a snooze / pin command means (messageIds, or the messages of the given conversations). */
function fakeTargets(req: { messageIds?: number[]; threadIds?: string[] }, includeSnoozed = false): number[] {
  const out = new Set<number>(req.messageIds ?? []);
  for (const m of messages) {
    if (req.threadIds?.includes(threadOfFake(m)) && (includeSnoozed || !m.snoozedUntil)) out.add(m.id);
  }
  return [...out].filter((id) => includeSnoozed || messages.find((m) => m.id === id));
}

const fakeSelections = new Map<string, number[]>();
const cancelledJobs = new Set<string>();

/** The job behind `selection.apply`: batches of 500 with progress, one undo token at the end. */
async function runFakeSelection(req: SelectionApplyReq): Promise<void> {
  const excluded = new Set(req.excludeIds);
  const ids = (fakeSelections.get(req.selectionId) ?? []).filter((id) => {
    const m = messages.find((x) => x.id === id);
    return m && !excluded.has(id) && !(req.keepFlaggedPinned && (m.flagged || m.pinned));
  });
  const moved: { id: number; folderId: number }[] = [];
  let done = 0;
  let stopped = false;
  // Like the engine: a delete that would be for good needs `confirm`.
  if (!req.confirm && (req.action.type === 'deletePermanent' || (req.action.type === 'delete' && ids.some((id) => folderOf(messages.find((m) => m.id === id)!.folderId).role === 'trash')))) {
    const error = { code: 'UNSUPPORTED' as const, message: 'This message is in Trash already.', retryable: false };
    emitLocal({ type: 'job:progress', jobId: req.jobId, done: 0, total: ids.length, failed: ids.length, finished: true, error });
    return;
  }
  for (let i = 0; i < ids.length; i += 500) {
    if (cancelledJobs.has(req.jobId)) {
      stopped = true;
      break;
    }
    const res = (await handle('messages.apply', {
      messageIds: ids.slice(i, i + 500),
      action: req.action,
      confirm: req.confirm,
    })) as ApplyActionRes;
    done += res.succeeded.length;
    if (res.undoToken) moved.push(...(undoStore.take(res.undoToken) ?? []));
    emitLocal({ type: 'job:progress', jobId: req.jobId, done, total: ids.length, failed: 0, finished: false });
  }
  emitLocal({
    type: 'job:progress',
    jobId: req.jobId,
    done,
    total: ids.length,
    failed: 0,
    finished: true,
    ...(stopped ? { stopped } : {}),
    ...(moved.length > 0 ? { undoToken: undoStore.add(moved), undoCount: moved.length } : {}),
  });
}

const senders = fakeSenders({
  accounts,
  folders,
  messages,
  settings,
  emit: emitLocal,
  changed,
  nextId: () => mid++,
  unsubscribeInfo: (messageId) => handle('unsubscribe.info', { messageId }) as Promise<UnsubscribeInfo>,
});
// ?fake=1&scenario=senders (and &state=...): see fakeSenders.ts.
if (new URLSearchParams(location.search).get('scenario') === 'senders') senders.seed();
recount();

function handle(channel: IpcChannel, req: unknown): Promise<unknown> {
  const r = req as Record<string, unknown> | undefined;
  const answer = senders.handle(channel, req);
  if (answer) return answer;
  switch (channel) {
    case 'accounts.list':
      return delay(accounts);
    case 'accounts.statuses':
      return delay(statuses);
    case 'accounts.update': {
      const a = accounts.find((x) => x.id === r!.accountId);
      if (!a) return err('NOT_FOUND', 'Account not found.');
      const wasIn = a.inUnified;
      Object.assign(a, r!.patch);
      emit({ type: 'accounts:changed' });
      if (a.inUnified !== wasIn) {
        // Same as the engine: an open unified list reloads and the unread number follows.
        const inbox = folders.find((f) => f.accountId === a.id && f.role === 'inbox');
        changed({ folderIds: inbox ? [inbox.id] : [] });
      }
      return delay(a);
    }
    case 'accounts.updateCredentials': {
      const st = statuses.find((s) => s.accountId === r!.accountId);
      if (st) Object.assign(st, { state: 'online', error: null });
      emit({ type: 'account:status', status: st! });
      return delay(undefined, 600);
    }
    case 'accounts.add': {
      const input = r as unknown as Account;
      const acct: Account = { ...accounts[0]!, id: `a${accounts.length + 1}`, email: input.email, displayName: input.displayName, authType: input.authType, oauthProvider: input.authType === 'oauth2' ? 'microsoft' : null, signature: null, sortOrder: accounts.length, badge: input.displayName[0]?.toUpperCase() ?? '?' };
      accounts.push(acct);
      statuses.push({ accountId: acct.id, state: 'online', lastSyncAt: Date.now(), error: null, nextRetryAt: null, pendingCount: 0 });
      emit({ type: 'accounts:changed' });
      return delay(acct, 400);
    }
    case 'accounts.discover': {
      const email = String((r as { email: string }).email).toLowerCase();
      if (/@(outlook|hotmail|live)\./.test(email)) {
        return delay(
          {
            config: {
              provider: 'outlook',
              imap: { host: 'outlook.office365.com', port: 993, security: 'ssl' },
              smtp: { host: 'smtp.office365.com', port: 587, security: 'starttls' },
              usernameTemplate: email,
              suggestedAuth: 'oauth2',
              oauthProvider: 'microsoft',
              oauthRequired: true,
              appPasswordHelpUrl: null,
              help: { providerName: 'Outlook.com', authMethod: 'microsoft-oauth', appPasswordHelpUrl: null, instructions: 'Sign in with your Microsoft account in the browser.', notes: [] },
              source: 'known',
            },
          },
          400,
        );
      }
      if (DEMO && email.endsWith('@example.com')) {
        // Demo only: pretend this address is a Gmail-style account that needs an app password.
        const help = { providerName: 'Gmail', authMethod: 'app-password' as const, appPasswordHelpUrl: 'https://myaccount.google.com/apppasswords', instructions: 'Gmail needs an app password. Create one in your Google account, then paste it here instead of your normal password. Spaces in the code are fine.', notes: ['App passwords only work when 2-Step Verification is turned on for your Google account.'] };
        return delay({ config: { provider: 'gmail' as const, imap: { host: 'imap.example.com', port: 993, security: 'ssl' as const }, smtp: { host: 'smtp.example.com', port: 465, security: 'ssl' as const }, usernameTemplate: email, suggestedAuth: 'password' as const, oauthProvider: null, oauthRequired: false, appPasswordHelpUrl: help.appPasswordHelpUrl, help, source: 'known' as const } }, 400);
      }
      return delay({ config: null }, 400);
    }
    case 'folders.list':
      return delay(folders);
    case 'folders.counts':
      return delay({
        unifiedInboxUnread: unifiedUnread(),
        perFolder: folders.map((f) => ({ folderId: f.id, unread: f.unreadCount, total: f.totalCount })),
      });
    case 'folders.count': {
      const q = r as { folderId: number | 'allInboxes'; accountId?: string | null };
      const ids =
        q.folderId === 'allInboxes'
          ? folders.filter((f) => f.role === 'inbox' && (!q.accountId || f.accountId === q.accountId)).map((f) => f.id)
          : [q.folderId];
      if (q.folderId !== 'allInboxes') {
        const f = folders.find((x) => x.id === q.folderId);
        if (!f) return err('NOT_FOUND', 'Folder not found.');
        if (q.accountId && f.accountId !== q.accountId) return err('INVALID_INPUT', 'This folder belongs to another account.');
      }
      const list = messages.filter((m) => ids.includes(m.folderId) && !m.draft);
      return delay({ total: list.length, unread: list.filter((m) => !m.seen).length }, 60);
    }
    case 'folders.empty': {
      const f = folderOf(r!.folderId as number);
      if (f.role !== 'trash' && f.role !== 'junk') return err('INVALID_INPUT', 'Only Trash and Spam can be emptied.');
      const gone = messages.filter((m) => m.folderId === f.id).map((m) => m.id);
      for (const id of gone) messages.splice(messages.findIndex((m) => m.id === id), 1);
      setTimeout(() => changed({ removed: gone, folderIds: [f.id] }), 50);
      return delay({ deleted: gone.length }, 300);
    }
    case 'settings.get':
      return delay(settings);
    case 'settings.set':
      Object.assign(settings, { ...r, shown: undefined });
      LS.set('settings', settings);
      setTimeout(() => emit({ type: 'settings:changed', settings: { ...settings }, oauth: oauthNow() }), 20);
      return delay(settings);
    case 'oauth.getSettings':
      return delay(oauthNow());
    case 'oauth.setSettings': {
      const m = (r as { microsoft?: { clientIdOverride: string; tenant: string } }).microsoft;
      return delay({ microsoft: { clientIdOverride: m?.clientIdOverride ?? '', builtInClientId: '00000000-0000-4000-8000-000000000000', effectiveClientId: m?.clientIdOverride || '00000000-0000-4000-8000-000000000000', tenant: m?.tenant ?? 'common' } });
    }
    case 'oauth.start': {
      const sessionId = `s${sessionSeq++}`;
      return delay({ sessionId, authUrl: `https://login.microsoftonline.example/authorize?session=${sessionId}` }, 200);
    }
    case 'oauth.complete': {
      const sessionId = (r as { sessionId: string }).sessionId;
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          oauthWaits.delete(sessionId);
          resolve({ email: 'new.user@outlook.example', sessionId });
        }, 4000);
        oauthWaits.set(sessionId, {
          cancel: () => {
            clearTimeout(t);
            reject({ code: 'CANCELLED', message: 'Sign-in was cancelled.', retryable: false });
          },
        });
      });
    }
    case 'oauth.cancel':
      oauthWaits.get((r as { sessionId: string }).sessionId)?.cancel();
      oauthWaits.delete((r as { sessionId: string }).sessionId);
      return delay(undefined, 10);
    case 'oauth.reauthorize': {
      return new Promise((resolve) =>
        setTimeout(() => {
          const id = (r as { accountId: string }).accountId;
          const st = statuses.find((s) => s.accountId === id);
          if (st) Object.assign(st, { state: 'online', error: null });
          emit({ type: 'account:status', status: st! });
          resolve(undefined);
        }, 4000),
      );
    }
    case 'messages.list': {
      const scope = r!.scope as { kind: string; folderId?: number; accountId?: string };
      const cursor = r!.cursor as { date: number; id: number; key?: string } | null;
      const limit = (r!.limit as number) ?? 50;
      const sort = (r!.sort as 'date' | 'sender' | 'subject' | undefined) ?? 'date';
      const dir = (r!.direction as 'asc' | 'desc' | undefined) ?? (sort === 'date' ? 'desc' : 'asc');
      const keyOf = (m: MessageHeader): string =>
        sort === 'sender' ? fold(m.from?.name || m.from?.address || '') : sort === 'subject' ? fold(plainSubject(m.subject)) : '';
      // Same order as the engine: by key (A to Z unless 'desc'), equal keys newest first.
      const list = messages
        .filter(scopeFilter(scope))
        .filter((m) => !r!.unreadOnly || !m.seen)
        .sort((a, b) => {
          if (sort === 'date') {
            // Newest first puts mail that came back from snooze first, newest return first (DESIGN-SPEC 3.13.2).
            if (dir === 'desc' && (a.snoozeReturnedAt || b.snoozeReturnedAt)) {
              if (!a.snoozeReturnedAt) return 1;
              if (!b.snoozeReturnedAt) return -1;
              return b.snoozeReturnedAt - a.snoozeReturnedAt || b.id - a.id;
            }
            const d = a.date - b.date || a.id - b.id;
            return dir === 'asc' ? d : -d;
          }
          const ka = keyOf(a);
          const kb = keyOf(b);
          const c = ka < kb ? -1 : ka > kb ? 1 : 0;
          if (c) return dir === 'asc' ? c : -c;
          return b.date - a.date || b.id - a.id;
        });
      const pinsApply = !r!.unreadOnly && ['folder', 'accountInbox', 'unifiedInbox'].includes(scope.kind);
      const pinnedList = pinsApply ? list.filter((m) => m.pinned) : [];
      if (pinnedList.length > 0) list.splice(0, list.length, ...list.filter((m) => !m.pinned));
      const at = cursor ? list.findIndex((m) => m.id === cursor.id) : -1;
      const after = cursor ? list.slice(at + 1) : list;
      const page = after.slice(0, limit);
      const more = after.length > limit;
      const last = page[page.length - 1];
      return delay({
        items: page,
        nextCursor: more && last ? { date: last.date, id: last.id, ...(sort !== 'date' ? { key: keyOf(last) } : {}) } : null,
        canLoadOlderFromServer: false,
        total: cursor ? null : list.length + pinnedList.length,
        ...(pinnedList.length > 0 && !cursor ? { pinned: pinnedList } : {}),
      });
    }
    case 'conversations.list': {
      const sort = (r!.sort as 'date' | 'sender' | 'subject' | undefined) ?? 'date';
      const dir = (r!.direction as 'asc' | 'desc' | undefined) ?? (sort === 'date' ? 'desc' : 'asc');
      const rows = fakeConversationRows(r!.scope as never, !!r!.unreadOnly);
      const keyOf = (x: ConversationRow): string =>
        sort === 'sender' ? fold(x.latest.from?.name || x.latest.from?.address || '') : sort === 'subject' ? fold(x.latest.title) : '';
      // Same order as the engine: by key (A to Z unless 'desc'), equal keys newest first.
      rows.sort((a, b) => {
        if (sort === 'date') {
          if (dir === 'desc' && (a.snoozeReturnedAt || b.snoozeReturnedAt)) {
            if (!a.snoozeReturnedAt) return 1;
            if (!b.snoozeReturnedAt) return -1;
            return b.snoozeReturnedAt - a.snoozeReturnedAt || b.latest.id - a.latest.id;
          }
          const d = a.latest.date - b.latest.date || a.latest.id - b.latest.id;
          return dir === 'asc' ? d : -d;
        }
        const ka = keyOf(a);
        const kb = keyOf(b);
        const c = ka < kb ? -1 : ka > kb ? 1 : 0;
        if (c) return dir === 'asc' ? c : -c;
        return b.latest.date - a.latest.date || b.latest.id - a.latest.id;
      });
      const cursor = r!.cursor as { date: number; id: number; key?: string } | null;
      const limit = (r!.limit as number) ?? 50;
      const at = cursor ? rows.findIndex((x) => x.latest.date === cursor.date && x.latest.id === cursor.id) : -1;
      const after = cursor ? rows.slice(at + 1) : rows;
      const page = after.slice(0, limit);
      const more = after.length > limit;
      const last = page[page.length - 1];
      return delay({
        items: page,
        nextCursor: more && last ? { date: last.latest.date, id: last.latest.id, ...(sort !== 'date' ? { key: keyOf(last) } : {}) } : null,
        canLoadOlderFromServer: false,
        total: cursor ? null : rows.length,
      });
    }
    case 'conversations.get': {
      const sc = r!.scope as { kind: string; folderId?: number } | undefined;
      const folderOnly = !!sc && sc.kind === 'folder' && folderOf(sc.folderId!).role !== 'inbox';
      const includes = (m: MessageHeader) => {
        const role = folderOf(m.folderId).role;
        if (folderOnly) return m.folderId === sc!.folderId;
        return role === 'inbox' || role === 'sent' || role === 'archive' || role === 'drafts';
      };
      const list = messages.filter((m) => threadOfFake(m) === r!.threadId && includes(m)).sort((a, b) => a.date - b.date || a.id - b.id);
      if (list.length === 0) return err('NOT_FOUND', 'This conversation was moved or deleted.');
      const inScope = r!.scope ? scopeFilter(r!.scope as never) : () => false;
      const own = new Set(accounts.map((a) => a.email.toLowerCase()));
      return delay({
        threadId: r!.threadId,
        accountId: r!.accountId,
        title: plainSubject(list[list.length - 1]!.subject),
        count: list.filter((m) => !m.draft).length,
        messages: list.map((m) => ({ header: m, folderId: m.folderId, folderRole: folderOf(m.folderId).role, folderName: folderOf(m.folderId).name, inCurrentFolder: inScope(m), isDraft: m.draft, fromMe: own.has((m.from?.address ?? '').toLowerCase()) })),
      });
    }
    case 'conversations.act': {
      const inScope = scopeFilter(r!.scope as never);
      const ids: number[] = [];
      let threadCount = 0;
      for (const t of r!.threadIds as string[]) {
        const list = messages.filter((m) => threadOfFake(m) === t && inScope(m)).sort((a, b) => a.date - b.date || a.id - b.id);
        if (list.length === 0) continue;
        threadCount++;
        const a = r!.action as { type: string; read?: boolean; flagged?: boolean };
        if (a.type === 'markRead') ids.push(...(a.read ? list.filter((m) => !m.seen) : list.slice(-1)).map((m) => m.id));
        else if (a.type === 'flag') ids.push(...(a.flagged ? list.slice(-1) : list.filter((m) => m.flagged)).map((m) => m.id));
        else ids.push(...list.map((m) => m.id));
      }
      const act = r!.action as { type: string };
      if (ids.length > 0 && act.type === 'deletePermanent' && r!.confirm !== true) {
        return delay({ succeeded: [], failed: [], requiresConfirm: true, permanent: true, threadCount, messageCount: ids.length }, 60);
      }
      if (ids.length === 0) return delay({ succeeded: [], failed: [], threadCount, messageCount: 0 }, 60);
      return handle('messages.apply', { messageIds: ids, action: r!.action, confirm: r!.confirm }).then((res) => ({ ...(res as object), threadCount, messageCount: ids.length }));
    }
    case 'messages.getHeaders':
      return delay(messages.filter((m) => (r!.messageIds as number[]).includes(m.id)));
    case 'messages.get': {
      const m = messages.find((x) => x.id === r!.messageId);
      if (!m) return err('NOT_FOUND', 'That message is gone.');
      openedIds.add(m.id);
      const db = demo?.bodies.get(m.id);
      const body: MessageBody = {
        id: m.id,
        header: m,
        bcc: [],
        replyTo: [],
        inReplyTo: null,
        references: null,
        senderImagesAllowed: allowed.has(m.from?.address.toLowerCase() ?? ''),
        html: db ? (db.html ?? null) : fixtureBodies.has(m.id) ? fixtureBodies.get(m.id)!.html : m.id % 2 === 0 ? html(m.id) : null,
        text: db ? (db.text ?? null) : fixtureBodies.has(m.id) ? fixtureBodies.get(m.id)!.text : m.id % 2 === 0 ? null : 'Hello,\n\nPlain text message with a link https://example.com/page and more.\n\nBye',
        attachments: db
          ? (db.attachments ?? []).map((a, i) => ({ id: m.id * 10 + i, filename: a.filename, contentType: a.contentType, size: a.size, contentId: null, inline: false }))
          : m.hasAttachments
            ? [
                { id: m.id * 10, filename: 'budget-q4.pdf', contentType: 'application/pdf', size: 245760, contentId: null, inline: false },
                { id: m.id * 10 + 1, filename: 'setup.exe', contentType: 'application/octet-stream', size: 1800000, contentId: null, inline: false },
              ]
            : [],
        hasRemoteImages: db ? !!db.remoteImages : fixtureBodies.has(m.id) ? false : m.id % 2 === 0,
        truncated: false,
      };
      return delay(body, 250);
    }
    case 'messages.apply': {
      const a = r!.action as { type: string; read?: boolean; flagged?: boolean; destFolderId?: number };
      const ids = r!.messageIds as number[];
      if (a.type === 'deletePermanent' && r!.confirm !== true) {
        return delay({ succeeded: [], failed: [], requiresConfirm: true, permanent: true }, 40);
      }
      if (a.type === 'markRead' || a.type === 'flag') {
        for (const id of ids) {
          const m = messages.find((x) => x.id === id);
          if (m) {
            if (a.type === 'markRead') m.seen = !!a.read;
            else m.flagged = !!a.flagged;
          }
        }
        mutateOthers({ set: ids.map((id) => ({ id, ...(a.type === 'markRead' ? { seen: !!a.read } : { flagged: !!a.flagged }) })) });
        setTimeout(() => changed({ updated: ids, folderIds: [] }), 30);
        return delay({ succeeded: ids, failed: [] });
      }
      const moved: { id: number; folderId: number }[] = [];
      const removed: number[] = [];
      const touched = new Set<number>();
      for (const id of ids) {
        const m = messages.find((x) => x.id === id);
        if (!m) continue;
        const from = m.folderId;
        const f = folderOf(from);
        if ((a.type === 'delete' && f.role === 'trash') || a.type === 'deletePermanent') {
          messages.splice(messages.indexOf(m), 1);
          removed.push(id);
          touched.add(from);
          continue;
        }
        const dest = destFor(a, m);
        if (dest === null || dest === from) continue;
        moved.push({ id, folderId: from });
        m.folderId = dest;
        touched.add(from);
        touched.add(dest);
      }
      let undoToken: string | undefined;
      if (moved.length > 0) undoToken = undoStore.add(moved);
      const toTrash = new Set(moved.map((x) => x.id));
      if (!DEMO) setTimeout(() => senders.deleted(messages.filter((m) => toTrash.has(m.id) && folderOf(m.folderId).role === 'trash')), 200);
      mutateOthers({
        move: moved.map((x) => ({ id: x.id, folderId: messages.find((y) => y.id === x.id)!.folderId })),
        remove: removed,
      });
      setTimeout(() => changed({ updated: moved.map((x) => x.id), removed, folderIds: [...touched] }), 60);
      return delay({ succeeded: [...moved.map((x) => x.id), ...removed], failed: [], ...(removed.length > 0 ? { permanent: true } : {}), ...(undoToken ? { undoToken } : {}) }, 150);
    }
    case 'messages.undo': {
      const token = (r as { undoToken: string }).undoToken;
      const cleanup = senders.undo(token);
      if (cleanup) return cleanup;
      const moved = undoStore.take(token);
      if (!moved) return err('NOT_FOUND', 'Too late to undo.');
      mutateOthers({ move: moved });
      const touched = new Set<number>();
      for (const x of moved) {
        const m = messages.find((y) => y.id === x.id);
        if (m) {
          touched.add(m.folderId);
          m.folderId = x.folderId;
          touched.add(x.folderId);
        }
      }
      setTimeout(() => changed({ updated: moved.map((x) => x.id), folderIds: [...touched] }), 60);
      senders.restored(messages.filter((m) => moved.some((x) => x.id === m.id)));
      return delay({ restored: moved.map((x) => x.id) }, 150);
    }
    // "Select all" past the loaded rows.
    case 'selection.create': {
      const q = r as unknown as SelectionCreateReq;
      const words = q.search?.query.toLowerCase() ?? '';
      const list = messages.filter(
        (m) =>
          (q.scope ? scopeFilter(q.scope)(m) : m.subject.toLowerCase().includes(words)) && (!q.unreadOnly || !m.seen),
      );
      const selectionId = `sel-${list.length}-${fakeSelections.size + 1}`;
      fakeSelections.set(selectionId, list.map((m) => m.id));
      const perAccount = [...new Set(list.map((m) => m.accountId))].map((accountId) => {
        const own = list.filter((m) => m.accountId === accountId);
        return { accountId, messages: own.length, flaggedPinned: own.filter((m) => m.flagged || m.pinned).length };
      });
      return delay(
        {
          selectionId,
          messages: list.length,
          conversations: q.grouped ? new Set(list.map((m) => m.threadId ?? m.id)).size : list.length,
          perAccount,
          flaggedPinned: perAccount.reduce((n, a) => n + a.flaggedPinned, 0),
          flaggedPinnedIds: list.filter((m) => m.flagged || m.pinned).map((m) => m.id),
          maxId: Math.max(0, ...messages.map((m) => m.id)),
        },
        200,
      );
    }
    case 'selection.apply': {
      void runFakeSelection(r as unknown as SelectionApplyReq);
      return delay({ started: true }, 30);
    }
    case 'selection.cutOff':
      return delay(null, 10);
    case 'job.cancel':
      cancelledJobs.add((r as { jobId: string }).jobId);
      senders.cancel((r as { jobId: string }).jobId);
      return delay(undefined, 10);
    case 'messages.markAllRead': {
      const scope = (r as { scope: { kind: string; folderId?: number; accountId?: string } }).scope;
      const list =
        scope.kind === 'account'
          ? messages.filter((m) => m.accountId === scope.accountId)
          : messages.filter(scopeFilter(scope));
      let n = 0;
      for (const m of list) {
        if (!m.seen) {
          m.seen = true;
          n++;
        }
      }
      setTimeout(() => changed({ updated: list.map((m) => m.id), folderIds: [] }), 60);
      return delay({ count: n }, 200);
    }
    // ----- light features (DESIGN-SPEC 3.13): simple in-memory stand-ins -----
    case 'messages.countFromSender': {
      const { accountId, address } = r as { accountId: string; address: string };
      return delay({ count: fakeFromSender(accountId, address).length }, 80);
    }
    case 'messages.trashFromSender': {
      const { accountId, address } = r as { accountId: string; address: string };
      const ids = fakeFromSender(accountId, address).map((m) => m.id);
      return handle('messages.apply', { messageIds: ids, action: { type: 'delete' } });
    }
    case 'unsubscribe.info': {
      const id = (r as { messageId: number }).messageId;
      const m = messages.find((x) => x.id === id);
      if (!m) return err('NOT_FOUND', 'Message not found.');
      // The demo scenario shows no Unsubscribe button, so the website pictures stay as they are.
      const k = unsubKinds.get(id) ?? (DEMO ? 5 : id % 6);
      const host = (m.from?.address ?? 'news@example.com').split('@')[1]!;
      const methods: UnsubscribeMethod[] =
        k === 0 ? [{ kind: 'one-click', host }, { kind: 'page', host }] : k === 1 ? [{ kind: 'mailto', address: `unsubscribe@${host}`, subject: 'unsubscribe' }] : k === 2 ? [{ kind: 'page', host }] : [];
      const auth: UnsubscribeInfo['auth'] = k === 3 ? 'failed' : k === 1 ? 'unknown' : 'verified';
      const prev = unsubscribedFake.get(`${m.accountId}|${m.from?.address}`);
      return delay<UnsubscribeInfo>({
        available: methods.length > 0 && auth !== 'failed',
        methods: k === 3 ? [{ kind: 'page', host }] : methods,
        auth,
        listKey: m.from?.address ?? null,
        listName: m.from?.name ?? null,
        sender: m.from?.address ?? null,
        ...(prev ? { previous: prev, previouslyUnsubscribedAt: prev.at } : {}),
      }, 80);
    }
    case 'unsubscribe.run': {
      const { messageId, method } = r as { messageId: number; method: UnsubscribeMethod['kind'] };
      const m = messages.find((x) => x.id === messageId);
      if (m?.subject.includes('(fails)') && method === 'one-click') {
        return delay({ ok: false, method, error: { code: 'SERVER_REJECTED', message: 'The sender said no.', retryable: false } }, 600);
      }
      if (m) unsubscribedFake.set(`${m.accountId}|${m.from?.address}`, { at: Date.now(), method });
      return delay({ ok: true, method }, 500);
    }
    case 'unsubscribe.forgetHistory': {
      const removed = unsubscribedFake.size;
      unsubscribedFake.clear();
      return delay({ removed }, 50);
    }
    case 'snooze.set': {
      const { until } = r as { until: number };
      const ids = fakeTargets(r as never);
      for (const m of messages) if (ids.includes(m.id)) m.snoozedUntil = until;
      const accountIds = new Set(messages.filter((m) => ids.includes(m.id)).map((m) => m.accountId));
      setTimeout(() => {
        changed({ removed: ids, folderIds: [] });
        for (const a of accountIds) emit({ type: 'snooze:changed', accountId: a });
      }, 40);
      return delay({ snoozed: ids, failed: [] }, 100);
    }
    case 'snooze.clear': {
      const ids = fakeTargets(r as never, true);
      for (const m of messages) {
        if (ids.includes(m.id)) {
          delete m.snoozedUntil;
          m.snoozeReturnedAt = Date.now();
          m.seen = false;
        }
      }
      const accountIds = new Set(messages.filter((m) => ids.includes(m.id)).map((m) => m.accountId));
      setTimeout(() => {
        changed({ added: ids, folderIds: [] });
        for (const a of accountIds) emit({ type: 'snooze:changed', accountId: a });
      }, 40);
      return delay({ cleared: ids }, 100);
    }
    case 'snooze.list': {
      const accountId = (r as { accountId?: string } | undefined)?.accountId;
      return delay(
        messages
          .filter((m) => m.snoozedUntil && (!accountId || m.accountId === accountId))
          .sort((a, b) => a.snoozedUntil! - b.snoozedUntil!)
          .map((m) => ({ header: m, snoozedUntil: m.snoozedUntil! })),
        80,
      );
    }
    case 'snooze.count': {
      const sn = messages.filter((m) => m.snoozedUntil);
      const per = new Map<string, number>();
      for (const m of sn) per.set(m.accountId, (per.get(m.accountId) ?? 0) + 1);
      return delay({ total: sn.length, nextWakeAt: sn.length ? Math.min(...sn.map((m) => m.snoozedUntil!)) : null, perAccount: [...per].map(([accountId, total]) => ({ accountId, total })) }, 40);
    }
    case 'pin.set': {
      const { pinned } = r as { pinned: boolean };
      const ids = fakeTargets(r as never);
      if (pinned) {
        const folderIds = new Set(messages.filter((m) => ids.includes(m.id)).map((m) => m.folderId));
        for (const f of folderIds) {
          const already = messages.filter((m) => m.folderId === f && m.pinned && !ids.includes(m.id)).length;
          if (already + ids.filter((i) => messages.find((m) => m.id === i)?.folderId === f).length > 10) {
            return delay({ ok: false, limit: 10, changed: [] }, 50);
          }
        }
      }
      for (const m of messages) if (ids.includes(m.id)) m.pinned = pinned ? true : undefined;
      setTimeout(() => changed({ updated: ids, folderIds: [] }), 30);
      return delay({ ok: true, changed: ids }, 80);
    }
    case 'mute.set': {
      const { muted, messageIds } = r as { muted: boolean; messageIds?: number[] };
      const ids = messageIds ?? [];
      let archivedCount = 0;
      for (const m of messages) {
        if (!ids.includes(m.id)) continue;
        m.muted = muted ? true : undefined;
        if (muted) {
          const arch = folders.find((f) => f.accountId === m.accountId && f.role === 'archive');
          if (arch && folderOf(m.folderId).role === 'inbox') {
            m.folderId = arch.id;
            archivedCount++;
          }
        }
      }
      setTimeout(() => changed({ updated: ids, folderIds: [] }), 30);
      return delay({ ok: true, archivedCount, changed: ids }, 80);
    }
    case 'notifications.test':
      return delay(undefined, 30);
    case 'ui.openSettings':
      emitToOtherWindows({ type: 'ui:openSettings', section: 'mail', anchor: (r as { anchor?: 'quick-replies' }).anchor });
      return delay({ delivered: true }, 30);
    case 'senders.allowImages': {
      const { address, allow } = r as { address: string; allow: boolean };
      if (allow) allowed.add(address.toLowerCase());
      else allowed.delete(address.toLowerCase());
      return delay(undefined, 50);
    }
    case 'senders.listAllowed':
      return delay([...allowed]);
    case 'search.local':
      return delay(searchLocal(String(r!.query), r!.accountId as string | undefined), 200);
    case 'search.server': {
      const q = String(r!.query);
      const inbox = folders.find((f) => f.role === 'inbox')!;
      const word = parseQuery(q).words[0] ?? 'found';
      const added: MessageHeader[] = [];
      for (let i = 0; i < 2; i++) {
        const m: MessageHeader = { ...messages[0]!, id: mid++, uid: mid, folderId: inbox.id, accountId: inbox.accountId, subject: `Older mail about ${word} (${i + 1})`, date: now - 400 * 86_400_000 - i * 3_600_000, seen: true };
        messages.push(m);
        added.push(m);
      }
      changed({ added: added.map((m) => m.id), folderIds: [inbox.id] });
      return delay({ added: added.length, items: added }, 900);
    }
    case 'compose.openWindow': {
      const url = `compose.html?fake=1#req=${encodeURIComponent(JSON.stringify(req))}`;
      window.open(url, '_blank', 'popup,width=760,height=720');
      return delay(undefined, 20);
    }
    case 'compose.prepare': {
      const p = r as { mode: string; sourceMessageId?: number; accountId?: string; draftId?: string; mailto?: string };
      if (p.draftId) {
        const d = drafts()[p.draftId];
        if (!d) return err('NOT_FOUND', 'This draft is no longer available.');
        const paused = LS.get<Record<string, number>>('paused', {})[p.draftId];
        return delay({ ...d, inReplyToMessageId: null, mode: 'new', attachments: LS.get<DraftAttachment[]>('att.' + p.draftId, []), pausedSendAt: paused ?? null } satisfies ComposeDraft);
      }
      const draftId = `d${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
      const src = p.sourceMessageId !== undefined ? messages.find((m) => m.id === p.sourceMessageId) : undefined;
      const account = accounts.find((a) => a.id === (src?.accountId ?? p.accountId)) ?? accounts[0]!;
      const base: ComposeDraft = { draftId, accountId: account.id, to: [], cc: [], bcc: [], subject: '', html: `<p><br></p>${sigHtml(account)}`, inReplyToMessageId: null, mode: 'new', attachments: [] };
      if (p.mailto) {
        const u = new URL(p.mailto);
        base.to = u.pathname ? [{ address: decodeURIComponent(u.pathname) }] : [];
        base.subject = u.searchParams.get('subject') ?? '';
        const list = (k: string): Address[] => (u.searchParams.get(k) ?? '').split(',').filter(Boolean).map((address) => ({ address }));
        base.cc = list('cc');
        base.bcc = list('bcc');
      }
      if (src && p.mode !== 'new') {
        base.mode = p.mode as ComposeDraft['mode'];
        base.inReplyToMessageId = src.id;
        const quote = p.mode === 'forward' ? `<div>---------- Forwarded message ----------</div>${quoteOf(src)}` : quoteOf(src);
        base.html = `<p><br></p>${sigHtml(account)}<br>${quote}`;
        if (p.mode === 'forward') {
          base.subject = `Fwd: ${src.subject}`;
          if (src.hasAttachments) base.attachments = [{ tokenId: `file:fwd${attSeq++}`, filename: 'budget-q4.pdf', size: 245760, contentType: 'application/pdf' }];
        } else {
          base.subject = /^re:/i.test(src.subject) ? src.subject : `Re: ${src.subject}`;
          base.to = src.from ? [src.from] : [];
          if (p.mode === 'replyAll') base.cc = [{ name: 'Marcus Webb', address: 'marcus@example.com' }, { address: 'priya@example.com' }, ...Array.from({ length: 6 }, (_, i): Address => ({ address: `team${i + 1}@example.com` }))];
        }
      }
      return delay(base, 200);
    }
    case 'compose.pickFiles': {
      const att: DraftAttachment = { tokenId: `file:p${attSeq++}`, filename: 'notes.txt', size: 2048, contentType: 'text/plain' };
      return delay({ attachments: [att] }, 200);
    }
    case 'compose.attachData': {
      const d = r as unknown as { filename: string; contentType: string; data: Uint8Array };
      return delay({ tokenId: `file:d${attSeq++}`, filename: d.filename, size: d.data.byteLength, contentType: d.contentType } satisfies DraftAttachment, 250);
    }
    case 'drafts.retrySave': {
      const id = (r as { messageId: number }).messageId;
      const m = messages.find((x) => x.id === id);
      // Rows are replaced, not mutated, like the real backend (list rows are memoized).
      const put = (patch: Partial<MessageHeader>): void => {
        const i = messages.findIndex((x) => x.id === id);
        messages[i] = { ...messages[i]!, ...patch };
        changed({ updated: [id], folderIds: [messages[i]!.folderId] });
      };
      if (m && m.draft && (m.draftSync === 'failed' || m.draftSync === 'queued')) {
        put({ draftSync: 'saving' });
        setTimeout(() => put({ draftSync: 'saved', localOnly: false }), 2500);
      }
      return delay(undefined, 30);
    }
    case 'compose.clearPaused': {
      const paused = LS.get<Record<string, number>>('paused', {});
      delete paused[(r as { draftId: string }).draftId];
      LS.set('paused', paused);
      return delay(undefined, 20);
    }
    case 'compose.discard': {
      const d = drafts();
      delete d[(r as { draftId: string }).draftId];
      saveDrafts(d);
      return delay(undefined, 30);
    }
    case 'rules.list':
      return delay(readRules(), 80);
    case 'rules.create': {
      const list = readRules();
      if (list.length >= 50) return err('INVALID_INPUT', 'You have 50 rules. Delete one to add another.');
      const q = r as unknown as Rule;
      const rule: Rule = { ...q, id: q.id ?? Date.now() % 1_000_000_000, position: list.length + 1, createdAt: Date.now(), warning: null };
      const at = Math.min(Math.max((r!.position as number | undefined) ?? list.length + 1, 1), list.length + 1) - 1;
      list.splice(at, 0, rule);
      writeRules(list);
      emit({ type: 'rules:changed' });
      return delay(readRules()[at], 80);
    }
    case 'rules.update': {
      const list = readRules();
      const i = list.findIndex((x) => x.id === r!.id);
      if (i < 0) return err('NOT_FOUND', 'That rule is no longer there.');
      const patch = r!.patch as Partial<Rule>;
      list[i] = { ...list[i]!, ...patch, actions: { ...list[i]!.actions, ...(patch.actions ?? {}) }, warning: null };
      writeRules(list);
      emit({ type: 'rules:changed' });
      return delay(readRules()[i], 80);
    }
    case 'rules.delete': {
      const list = readRules();
      const rule = list.find((x) => x.id === r!.id);
      if (!rule) return err('NOT_FOUND', 'That rule is no longer there.');
      writeRules(list.filter((x) => x.id !== rule.id));
      emit({ type: 'rules:changed' });
      return delay(rule, 80);
    }
    case 'rules.reorder': {
      const list = readRules();
      const ids = r!.ids as number[];
      writeRules(ids.map((id) => list.find((x) => x.id === id)).filter((x): x is Rule => !!x));
      emit({ type: 'rules:changed' });
      return delay(readRules(), 80);
    }
    case 'rules.countMatches': {
      // A number that depends on the text, so the live count visibly changes while typing.
      const q = r as unknown as { rule: { conditions: { value?: string }[] }; folderId?: number };
      const text = q.rule.conditions.map((c) => c.value ?? '').join('');
      const hash = [...text].reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) % 997, 7);
      const folder = q.folderId ? folderOf(q.folderId) : undefined;
      return delay({ matches: text ? hash % 40 : 0, total: folder ? Math.max(folder.totalCount, 1) : 248 }, 200);
    }
    case 'rules.runNow': {
      const runId = r!.runId as string;
      const ruleId = r!.ruleId as number | 'all';
      const rule = ruleId === 'all' ? undefined : readRules().find((x) => x.id === ruleId);
      const total = 248;
      let activityIds: number[] = [];
      const progress = (done: number, state: 'running' | 'finished'): AppEvent => ({
        type: 'rules:progress',
        runId,
        state,
        done,
        total,
        matched: Math.round(done / 20),
        moved: rule?.actions.moveToFolderId ? Math.round(done / 20) : 0,
        trashed: 0,
        markedRead: rule?.actions.markRead ? Math.round(done / 20) : 0,
        flagged: rule?.actions.flag ? Math.round(done / 20) : 0,
        activityIds: state === 'finished' ? activityIds : [],
      });
      runTimers.set(runId, []);
      [0, 60, 130, 200, 248].forEach((done, i) => {
        const h = setTimeout(() => {
          if (done === 248) {
            const id = Date.now() % 1_000_000;
            activityIds = [id];
            LS.set(
              'rulesActivity',
              [
                { id, ts: Date.now(), ruleId: rule?.id ?? null, ruleName: rule?.name ?? 'All rules', ruleDeleted: false, accountId: rule?.accountId ?? 'a1', count: 12, subject: null, sender: null, summary: rule ? ruleSummaryFake(rule) : 'Moved to Receipts', runNow: true, undone: false, canUndo: true, warning: false },
                ...readActivity(),
              ].slice(0, 50),
            );
            emit({ type: 'rulesActivity:changed' });
          }
          emit(progress(done, done === 248 ? 'finished' : 'running'));
        }, 700 * (i + 1));
        runTimers.get(runId)!.push(h);
      });
      return delay({ runId }, 50);
    }
    case 'rules.cancelRun': {
      const runId = r!.runId as string;
      (runTimers.get(runId) ?? []).forEach(clearTimeout);
      runTimers.delete(runId);
      emit({ type: 'rules:progress', runId, state: 'cancelled', done: 130, total: 248, matched: 6, moved: 6, trashed: 0, markedRead: 6, flagged: 0, activityIds: [] });
      return delay(undefined, 30);
    }
    case 'rulesActivity.list':
      return delay(readActivity(), 80);
    case 'rulesActivity.undo': {
      const list = readActivity();
      const it = list.find((x) => x.id === r!.id);
      if (!it) return err('NOT_FOUND', 'That entry is no longer in the list.');
      if (!it.canUndo || it.undone) return err('INVALID_INPUT', "Can't undo. The message was changed since.");
      LS.set('rulesActivity', list.map((x) => (x.id === it.id ? { ...x, undone: true } : x)));
      emit({ type: 'rulesActivity:changed' });
      return delay({ restored: it.count }, 150);
    }
    case 'rulesActivity.clear':
      LS.set('rulesActivity', []);
      emit({ type: 'rulesActivity:changed' });
      return delay(undefined, 40);
    case 'scheduled.create': {
      const q = r as unknown as { draftId: string; sendAt: number; draft?: SendReq };
      const req = q.draft ?? drafts()[q.draftId];
      if (!req) return err('NOT_FOUND', 'This draft is no longer available.');
      const list = readScheduled();
      if (list.length >= 100) return err('INVALID_INPUT', 'You have 100 scheduled messages. Send or cancel some first.');
      if (q.sendAt <= Date.now()) return err('INVALID_INPUT', 'Pick a time in the future.');
      const item: FakeScheduled = { id: Date.now() % 1_000_000_000, accountId: req.accountId, draftId: req.draftId, subject: req.subject, to: req.to, cc: req.cc, snippet: req.html.replace(/<[^>]+>/g, ' ').trim().slice(0, 120), hasAttachments: req.attachmentTokens.length > 0, sendAt: q.sendAt, createdAt: Date.now(), status: 'scheduled', waiting: null, lastError: null, attempt: 0, overdueMs: 0, req };
      writeScheduled([...list, item]);
      const d = drafts();
      delete d[req.draftId];
      saveDrafts(d);
      emit({ type: 'scheduled:changed' });
      return delay(strip(item), 100);
    }
    case 'scheduled.reschedule': {
      const list = readScheduled();
      const it = list.find((x) => x.id === r!.id);
      if (!it) return err('NOT_FOUND', 'That scheduled message is no longer there.');
      it.sendAt = r!.sendAt as number;
      it.status = 'scheduled';
      writeScheduled(list);
      emit({ type: 'scheduled:changed' });
      return delay(strip(it), 80);
    }
    case 'scheduled.sendNow': {
      const list = readScheduled();
      const it = list.find((x) => x.id === r!.id);
      if (!it) return err('NOT_FOUND', 'That scheduled message is no longer there.');
      it.status = 'sending';
      it.waiting = null;
      writeScheduled(list);
      emit({ type: 'scheduled:changed' });
      // On its way, then gone (it is in Sent then).
      setTimeout(() => {
        writeScheduled(readScheduled().filter((x) => x.id !== it.id));
        emit({ type: 'scheduled:changed' });
      }, 1800);
      return delay(strip(it), 80);
    }
    case 'scheduled.cancel': {
      const list = readScheduled();
      const it = list.find((x) => x.id === r!.id);
      if (!it) return err('NOT_FOUND', 'That scheduled message is no longer there.');
      writeScheduled(list.filter((x) => x.id !== it.id));
      const d = drafts();
      d[it.req.draftId] = it.req;
      saveDrafts(d);
      LS.set('paused', { ...LS.get<Record<string, number>>('paused', {}), [it.req.draftId]: it.sendAt });
      emit({ type: 'scheduled:changed' });
      return delay({ draftId: it.req.draftId, sendAt: it.sendAt }, 80);
    }
    case 'scheduled.delete': {
      writeScheduled(readScheduled().filter((x) => x.id !== r!.id));
      emit({ type: 'scheduled:changed' });
      return delay(undefined, 60);
    }
    case 'scheduled.list':
      return delay(readScheduled().filter((x) => !r?.accountId || x.accountId === r.accountId).sort((a, b) => a.sendAt - b.sendAt).map(strip), 80);
    case 'scheduled.get': {
      const it = readScheduled().find((x) => x.id === r!.id);
      if (!it) return err('NOT_FOUND', 'That scheduled message is no longer there.');
      return delay({ item: strip(it), html: it.req.html, bcc: it.req.bcc, attachments: [] }, 80);
    }
    case 'scheduled.count': {
      const list = readScheduled();
      const held = list.filter((x) => x.status === 'held' || x.status === 'failed').length;
      const next = list.filter((x) => x.status === 'scheduled').map((x) => x.sendAt).sort((a, b) => a - b)[0] ?? null;
      const per = new Map<string, { total: number; scheduled: number; held: number }>();
      for (const x of list) {
        const p = per.get(x.accountId) ?? { total: 0, scheduled: 0, held: 0 };
        p.total++;
        if (x.status === 'held' || x.status === 'failed') p.held++;
        else p.scheduled++;
        per.set(x.accountId, p);
      }
      return delay({ total: list.length, scheduled: list.length - held, held, nextSendAt: next, perAccount: [...per].map(([accountId, v]) => ({ accountId, ...v })) }, 60);
    }
    case 'scheduled.nextDue': {
      const due = readScheduled().filter((x) => x.status === 'scheduled' && x.sendAt <= Date.now() + 86_400_000);
      return delay({ count: due.length, nextSendAt: due.map((x) => x.sendAt).sort((a, b) => a - b)[0] ?? null }, 60);
    }
    case 'compose.saveDraft': {
      const q = r as unknown as SendReq;
      const d = drafts();
      d[q.draftId] = q;
      saveDrafts(d);
      return delay({ savedAt: Date.now() }, 100);
    }
    case 'compose.send': {
      const q = r as unknown as SendReq;
      if (q.to.length + q.cc.length + q.bcc.length === 0) return err('INVALID_INPUT', 'Add at least one recipient.');
      const d = drafts();
      d[q.draftId] = q;
      saveDrafts(d);
      const list = readOutbox();
      // Ids are never reused (like AUTOINCREMENT in the real database).
      const id = Math.max(LS.get<number>('outboxSeq', 0), list.reduce((n, x) => Math.max(n, x.id), 0)) + 1;
      LS.set('outboxSeq', id);
      const sendAt = Date.now() + settings.undoSendDelayMs;
      list.push({ id, accountId: q.accountId, subject: q.subject, state: 'queued', lastError: null, sendAt, attempts: 0, req: q });
      writeOutbox(list);
      emit({ type: 'outbox:changed' });
      if (!isComposeWindow && !isViewerWindow) armOutbox();
      return delay({ outboxId: id, state: 'queued', sendAt }, 100);
    }
    case 'outbox.list':
      return delay(readOutbox().map(({ req: _req, ...it }) => it), 30);
    case 'outbox.retry': {
      const list = readOutbox();
      const it = list.find((x) => x.id === (r as { outboxId: number }).outboxId);
      if (it) Object.assign(it, { state: 'queued', lastError: null, sendAt: Date.now(), maybeSent: undefined });
      writeOutbox(list);
      emit({ type: 'outbox:changed' });
      return delay(undefined, 30);
    }
    case 'outbox.markSent': {
      const id = (r as { outboxId: number }).outboxId;
      writeOutbox(readOutbox().filter((x) => x.id !== id));
      emit({ type: 'outbox:changed' });
      return delay(undefined, 30);
    }
    case 'outbox.cancel': {
      const list = readOutbox();
      const it = list.find((x) => x.id === (r as { outboxId: number }).outboxId);
      if (!it) return err('NOT_FOUND', 'That message is no longer in the outbox.');
      if (it.state === 'sending') return err('CANCELLED', 'The message is already being sent.');
      const t = timers.get(it.id);
      if (t) clearTimeout(t);
      timers.delete(it.id);
      writeOutbox(list.filter((x) => x.id !== it.id));
      emit({ type: 'outbox:changed' });
      return delay({ draftId: it.req.draftId }, 30);
    }
    case 'attachments.cidData':
      return delay(null, 10);
    // The attachment preview: only the app's own part (the bar). The file is in a view of main, which a browser does
    // not have. scripts/make-site-screenshots.mjs puts the real preview page at the place that was asked for.
    case 'preview.open': {
      const { attachmentId, opening } = r as { attachmentId: number; opening: number };
      const messageId = Math.floor(attachmentId / 10);
      const files = (demo?.bodies.get(messageId)?.attachments ?? []).map((a, i) => ({ ...a, id: messageId * 10 + i })).filter((a) => canPreview(a.filename));
      const at = files.findIndex((a) => a.id === attachmentId);
      const file = files[at];
      if (!file) return err('NOT_FOUND', 'That file is gone.');
      setTimeout(() => {
        emitLocal({
          type: 'preview:state',
          opening,
          state: {
            id: attachmentId, attachmentId, filename: file.filename, kind: previewKind(file.filename)!, size: file.size,
            position: at + 1, count: files.length, phase: 'shown', progress: null, problem: null, mailGone: false,
            canPrevious: at > 0, canNext: at < files.length - 1, canUse: true,
          },
        });
      }, 30);
      return delay(undefined, 10);
    }
    case 'preview.layout':
      (window as unknown as { __fakePreviewRect?: unknown }).__fakePreviewRect = r;
      return delay(undefined, 10);
    case 'preview.close':
      return delay(undefined, 10);
    case 'system.networkChanged': {
      // Dev behavior of the offline queue: going offline queues 3 changes for Personal Gmail,
      // coming back online sends them and one is refused for good (the change is undone).
      const online = (r as { online: boolean }).online;
      const st = statuses[0]!;
      if (!online) {
        st.state = 'offline';
        st.pendingCount = 3;
      } else {
        const had = st.pendingCount > 0;
        st.state = 'online';
        st.pendingCount = 0;
        if (had) {
          const mine = messages.filter((m) => m.accountId === 'a1' && folderOf(m.folderId).role === 'inbox').slice(0, 1);
          setTimeout(() => {
            emit({ type: 'action:failed', messageIds: mine.map((m) => m.id), error: { code: 'SERVER_REJECTED', message: 'The folder was removed on the server.', retryable: false }, accountId: 'a1', kind: 'delete' });
          }, 600);
        }
      }
      emit({ type: 'account:status', status: { ...st } });
      emit({ type: 'pending:count', accountId: 'a1', count: st.pendingCount });
      return delay(undefined, 10);
    }
    case 'eml.pickFiles':
      return delay(fakeEmlOpen(['C:\\Users\\you\\Documents\\invoice-october.eml']), 200);
    case 'eml.openPaths':
      return delay(fakeEmlOpen((r as { paths: string[] }).paths), 100);
    case 'eml.get': {
      const m = fakeEmlMessage((r as { token: string }).token);
      return m ? delay(m, (window as unknown as { __fakeEmlDelay?: number }).__fakeEmlDelay ?? 150) : err('NOT_FOUND', 'This message is no longer available. Open the file again.');
    }
    case 'eml.cidData':
      return delay((r as { contentId: string }).contentId === 'logo' ? { contentType: 'image/png', data: EML_PIXEL_PNG } : null, 30);
    case 'eml.rawSource':
      return delay({ source: 'From: Jane Cooper <jane@acme.example>\r\nTo: You <you@example.com>\r\nSubject: Invoice for October\r\nDate: Mon, 5 Oct 2026 10:42:00 +0000\r\nMessage-ID: <file-demo@example.com>\r\n\r\nHello.\r\n' }, 60);
    case 'eml.compose': {
      const q = r as { token: string; mode: 'reply' | 'replyAll' | 'forward' };
      const m = fakeEmlMessage(q.token);
      if (!m) return err('NOT_FOUND', 'This message is no longer available. Open the file again.');
      const draftId = `d${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
      const subject = m.header.subject;
      const own = new Set(accounts.map((a) => a.email.toLowerCase()));
      const to = q.mode === 'forward' ? [] : m.header.from ? [m.header.from] : [];
      const cc = q.mode === 'replyAll' ? [...m.header.to, ...m.header.cc].filter((a) => !own.has(a.address.toLowerCase())) : [];
      saveDrafts({
        ...drafts(),
        [draftId]: {
          draftId, accountId: accounts[0]!.id, to, cc, bcc: [],
          subject: q.mode === 'forward' ? (/^fwd?:/i.test(subject) ? subject : `Fwd: ${subject}`) : /^re:/i.test(subject) ? subject : `Re: ${subject}`,
          html: `<p><br></p><div class="letterdock-quote-intro">On ${new Date(m.header.date).toLocaleString()}, ${m.header.from?.name ?? 'someone'} wrote:</div><blockquote class="letterdock-quote" type="cite">${m.body.text ?? ''}</blockquote>`,
          attachmentTokens: [],
        },
      });
      return delay({ draftId }, 80);
    }
    case 'eml.saveAttachment':
      return delay({ saved: true }, 200);
    case 'eml.saveAllAttachments':
      return delay({ saved: 2 }, 300);
    case 'eml.showInFolder':
      return delay(undefined, 10);
    case 'eml.print': {
      (window as unknown as { __lastPrint?: unknown }).__lastPrint = r;
      return delay({ printed: true }, 400);
    }
    case 'sync.all':
    case 'sync.account':
    case 'sync.folder':
    case 'log.write':
    case 'app.openExternal':
    case 'app.showItemInFolder':
      return delay(undefined, 10);
    case 'message.openWindow': {
      window.open(`viewer.html?fake=1#msg=${(r as { messageId: number }).messageId}`, '_blank', 'popup,width=860,height=720');
      return delay(undefined, 20);
    }
    case 'messages.saveEml': {
      // Like the engine: a message that was opened keeps its raw source on this PC, so it saves offline.
      // Any other message is fetched from the server, so offline it fails before any dialog.
      const m = messages.find((x) => x.id === (r as { messageId: number }).messageId);
      if (!m) return err('NOT_FOUND', 'Message not found.');
      if (!navigator.onLine && !openedIds.has(m.id)) {
        return err('HOST_UNREACHABLE', 'You are offline. Connect to the internet to save this message.');
      }
      const path = `C:\\Users\\you\\Downloads\\${emlFileName(m.subject)}`;
      (window as unknown as { __lastEml?: unknown }).__lastEml = { messageId: m.id, path };
      return delay({ saved: true, path }, 300);
    }
    case 'ui.showUndo': {
      // Only the other windows (the main window) get the event, like main does.
      const q = r as unknown as { label: string; undoToken: string; count?: number };
      emitToOtherWindows({ type: 'ui:undoAvailable', label: q.label, undoToken: q.undoToken, count: q.count ?? 0 });
      return delay({ delivered: true }, 20);
    }
    case 'message.print': {
      (window as unknown as { __lastPrint?: unknown }).__lastPrint = r;
      return delay({ printed: true }, 400);
    }
    case 'contacts.suggest': {
      const q = r as { query: string; limit?: number; accountId?: string };
      return delay(suggest(q.query, q.limit ?? 8, q.accountId), 40);
    }
    case 'contacts.forget': {
      const addr = (r as { address: string }).address.toLowerCase();
      const at = contactBook.findIndex((c) => c.address.toLowerCase() === addr);
      if (at >= 0) contactBook.splice(at, 1);
      forgottenAddresses.add(addr);
      return delay(undefined, 20);
    }
    case 'contacts.get': {
      const addr = (r as { address: string }).address.trim().toLowerCase();
      const c = contactBook.find((x) => x.address.toLowerCase() === addr);
      const isOwn = accounts.some((a) => a.email.toLowerCase() === addr);
      return delay(
        {
          address: addr,
          name: c?.name ?? null,
          known: !!c,
          sentCount: c?.sentCount ?? 0,
          receivedCount: c ? 3 + c.sentCount : 0,
          lastUsed: c?.lastUsed ?? 0,
          accountIds: c ? [c.acc ?? accounts[0]!.id] : [],
          isOwn,
          forgotten: forgottenAddresses.has(addr),
        },
        40,
      );
    }
    case 'app.mailtoStatus':
      return delay({ registered: true, isDefault: LS.get<boolean | null>('mailtoDefault', false) ?? undefined }, 60);
    case 'app.openDefaultAppsSettings':
      // Dev: pretend the user picked Letterdock in Windows Settings.
      LS.set('mailtoDefault', true);
      return delay(undefined, 20);
    case 'updates.status':
    case 'updates.check':
      return delay(updateStatus, 60);
    case 'updates.install':
      return delay(undefined, 200);
    case 'sync.loadOlder':
      return delay({ fetched: 0, reachedStart: true }, 10);
    case 'images.cacheInfo':
      return delay({ bytes: 12 * 1024 * 1024, files: 48 });
    case 'images.clearCache':
      return delay({ freed: 12 * 1024 * 1024 });
    case 'app.info':
      return delay({ version: '0.1.0-fake', dbPath: 'C:\\fake\\letterdock.db', electron: '0' });
    default:
      return Promise.reject({ code: 'UNSUPPORTED', message: `${channel} is not available in the fake API.`, retryable: false });
  }
}

export function installFakeApi(): void {
  const api: PreloadApi = {
    invoke: ((channel: IpcChannel, req?: unknown) => handle(channel, req)) as PreloadApi['invoke'],
    on(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    // A dropped File has no real path in a browser. Dev: use the file name, so the fake can pick a scenario.
    pathForFile: (file) => `C:\\Users\\you\\Documents\\${file.name}`,
  };
  (window as unknown as { api: PreloadApi }).api = api;
  if (!isComposeWindow && !isViewerWindow) armOutbox();
  // Dev hook: push any event into every fake window, e.g. __fakeEmit({ type: 'pending:count', accountId: 'a1', count: 2 }).
  (window as unknown as { __fakeEmit: (e: AppEvent) => void }).__fakeEmit = emit;
  // Dev hook for the status bar (DESIGN-SPEC 4.8): __fakeScenario('syncing'), or ?fake=1&scenario=syncing.
  (window as unknown as { __fakeScenario: (name: string) => void }).__fakeScenario = runScenario;
  // Dev hooks for the light features: __fakeLight('actionDone' | 'actionRead' | 'actionDelete' | 'wake').
  (window as unknown as { __fakeLight: (name: string) => void }).__fakeLight = (name) => {
    if (name === 'actionDone' || name === 'actionRead' || name === 'actionDelete') {
      const m = messages.find((x) => x.accountId === 'a1' && folderOf(x.folderId).role === 'inbox');
      if (m) emit({ type: 'notify:actionDone', action: name === 'actionRead' ? 'read' : name === 'actionDelete' ? 'delete' : 'archive', accountId: m.accountId, messageId: m.id, undoToken: 'fake-undo' });
    } else if (name === 'wake') {
      const woken = messages.filter((m) => m.snoozedUntil);
      for (const m of woken) {
        delete m.snoozedUntil;
        m.snoozeReturnedAt = Date.now();
        m.seen = false;
      }
      const returned = woken.filter((m) => m.accountId === 'a1');
      changed({ added: woken.map((m) => m.id), folderIds: [] });
      emit({ type: 'snooze:changed', accountId: 'a1' });
      emit({ type: 'snooze:returned', accountId: 'a1', messages: returned });
    }
  };
  const wantedRaw = new URLSearchParams(location.search).get('scenario');
  const wanted = wantedRaw === 'demo' || wantedRaw === 'light' || wantedRaw === 'senders' ? 'upToDate' : wantedRaw;
  if (wanted && !isComposeWindow && !isViewerWindow) {
    // Mutate before the first read, and again once the window listens for events.
    runScenario(wanted);
    setTimeout(() => runScenario(wanted), 900);
  }
}

// ---------- status bar scenarios (dev only) ----------
const SCENARIOS = [
  'upToDate', 'upToDateOne', 'prefetch', 'syncing', 'syncingUnknown', 'syncingMany', 'error', 'errorMany', 'signIn', 'signInOne',
  'offline', 'online', 'pending', 'outboxSending', 'outboxQueued', 'outboxFailed', 'outboxMaybeSent', 'updateDownloading', 'updateReady',
  'updateIdle', 'reset', 'longThread', 'demoUnsubscribe',
];

function setStatus(id: string, patch: Partial<AccountStatus>): void {
  const st = statuses.find((x) => x.accountId === id);
  if (!st) return;
  Object.assign(st, patch);
  emit({ type: 'account:status', status: { ...st } });
}

function putOutbox(state: OutboxItem['state'], maybeSent = false): void {
  const accountId = 'a1';
  const req = { draftId: 'dev-scenario', accountId, to: [], cc: [], bcc: [], subject: 'x', html: '', attachments: [] } as unknown as SendReq;
  const item: StoredOutbox = {
    id: 1,
    accountId,
    subject: state === 'failed' ? 'Quarterly budget review (fail)' : 'Quarterly budget review',
    state,
    lastError: maybeSent
      ? 'The connection to the mail server was lost before it confirmed the message.'
      : state === 'failed'
        ? 'The server refused the connection (fake).'
        : null,
    sendAt: Date.now() + (state === 'queued' ? 10 * 60_000 : 0),
    attempts: state === 'queued' ? 1 : state === 'failed' ? 1 : 0,
    ...(maybeSent ? { maybeSent: true as const } : {}),
    req,
  };
  writeOutbox([item]);
  emit({ type: 'outbox:changed' });
}

function runScenario(name: string): void {
  if (!SCENARIOS.includes(name)) {
    console.warn(`Unknown scenario "${name}". Use one of: ${SCENARIOS.join(', ')}`);
    return;
  }
  const calm = (): void => {
    for (const a of accounts.map((x) => x.id)) setStatus(a, { state: 'online', error: null, nextRetryAt: null, lastSyncAt: Date.now() - 5 * 60_000, pendingCount: 0, prefetch: undefined });
    for (const a of accounts.map((x) => x.id)) emit({ type: 'sync:progress', accountId: a, folderId: null, phase: 'idle', done: 0, total: null });
    window.dispatchEvent(new Event('online'));
  };
  const setUpdate = (st: UpdateStatus): void => {
    updateStatus = st;
    emit({ type: 'update:status', status: st });
  };
  const only = (ids: string[]): void => {
    // The sidebar and the bar look at the accounts that are enabled.
    accounts.forEach((a) => (a.enabled = ids.includes(a.id)));
    emit({ type: 'accounts:changed' });
  };
  // Outbox and update scenarios are overlays: they keep whatever the sync state is.
  const overlay = name.startsWith('outbox') || name.startsWith('update') || name === 'demoUnsubscribe';
  if (!overlay && name !== 'signIn' && name !== 'signInOne') calm();
  if (!overlay && name !== 'upToDateOne') only(accounts.map((a) => a.id));
  switch (name) {
    case 'demoUnsubscribe': {
      // The bakery newsletter of the demo gets an Unsubscribe button, for its website picture only.
      const m = messages.find((x) => x.from?.name === 'Pinewood Bakery');
      if (m) unsubKinds.set(m.id, 0);
      break;
    }
    case 'longThread': {
      // One conversation with 120 messages (Personal, Inbox): to look at the virtual list of cards.
      const inbox = folders.find((f) => f.accountId === 'a1' && f.role === 'inbox')!;
      const who = ['Dana Whitfield', 'Marco Rossi', 'Lena Hoffmann'];
      const added: number[] = [];
      for (let i = 0; i < 120; i++) {
        const name = who[i % who.length]!;
        messages.push({
          id: mid, accountId: 'a1', folderId: inbox.id, uid: mid, messageIdHeader: `<long${mid}@x>`,
          subject: i === 0 ? 'Release checklist' : 'Re: Release checklist',
          from: { name, address: `${name.split(' ')[0]!.toLowerCase()}@example.org` },
          to: [{ address: accounts[0]!.email }], cc: [], date: Date.now() - (120 - i) * 20 * 60_000,
          snippet: `Step ${i + 1}: checked the list and ticked the next item.`, seen: i < 118, flagged: false, answered: false,
          draft: false, hasAttachments: false, size: 2000, bodyCached: true, threadId: `fake:a1:release checklist`,
        });
        // The newest message and one in the middle carry a wide statement (fixed 1000 px tables): they must grow or scroll in the virtual list.
        if (i === 119 || i === 60) fixtureBodies.set(mid, { html: wideStatementHtml(), text: null });
        added.push(mid++);
      }
      changed({ added, folderIds: [inbox.id] });
      emit({ type: 'conversations:changed', accountId: 'a1', threadIds: [] });
      break;
    }
    case 'reset':
      writeOutbox([]);
      emit({ type: 'outbox:changed' });
      setUpdate({ state: 'unavailable', currentVersion: '0.1.0-fake', reason: 'dev-build' });
      break;
    case 'upToDateOne':
      only(['a1']);
      break;
    case 'syncing':
      setStatus('a1', { state: 'syncing' });
      emit({ type: 'sync:progress', accountId: 'a1', folderId: 1, phase: 'initial', done: 120, total: 500 });
      break;
    case 'prefetch':
      setStatus('a1', { prefetch: { done: 120, total: 500 } });
      setStatus('a3', { prefetch: { done: 30, total: 200 } });
      break;
    case 'syncingUnknown':
      setStatus('a1', { state: 'syncing' });
      break;
    case 'syncingMany':
      setStatus('a1', { state: 'syncing' });
      setStatus('a2', { state: 'connecting' });
      setStatus('a3', { state: 'syncing' });
      break;
    case 'error':
      setStatus('a3', { state: 'retrying', nextRetryAt: Date.now() + 60_000, error: { code: 'HOST_UNREACHABLE', message: "Can't reach the server.", retryable: true } });
      break;
    case 'errorMany':
      for (const a of ['a1', 'a2', 'a3']) setStatus(a, { state: 'retrying', nextRetryAt: Date.now() + 60_000, error: { code: 'HOST_UNREACHABLE', message: "Can't reach the server.", retryable: true } });
      break;
    case 'signIn':
      setStatus('a2', { state: 'needs_reauth', error: { code: 'OAUTH_REAUTH_REQUIRED', message: 'Sign in again.', retryable: false } });
      setStatus('a3', { state: 'auth_failed', error: { code: 'AUTH_FAILED', message: 'The server rejected the password.', retryable: false } });
      break;
    case 'signInOne':
      setStatus('a1', { state: 'online', error: null });
      setStatus('a3', { state: 'online', error: null });
      setStatus('a2', { state: 'needs_reauth', error: { code: 'OAUTH_REAUTH_REQUIRED', message: 'Sign in again.', retryable: false } });
      break;
    case 'offline':
      window.dispatchEvent(new Event('offline'));
      break;
    case 'pending':
      setStatus('a1', { pendingCount: 3 });
      emit({ type: 'pending:count', accountId: 'a1', count: 3 });
      break;
    case 'outboxSending':
      putOutbox('sending');
      break;
    case 'outboxQueued':
      putOutbox('queued');
      break;
    case 'outboxFailed':
      putOutbox('failed');
      break;
    case 'outboxMaybeSent':
      putOutbox('failed', true);
      break;
    case 'updateDownloading':
      setUpdate({ state: 'downloading', currentVersion: VERSION_NOW, newVersion: VERSION_NEXT, percent: 42 });
      break;
    case 'updateReady':
      setUpdate({ state: 'ready', currentVersion: VERSION_NOW, newVersion: VERSION_NEXT });
      break;
    case 'updateIdle':
      setUpdate({ state: 'upToDate', currentVersion: '0.2.6', checkedAt: Date.now() });
      break;
    default:
      break;
  }
}
