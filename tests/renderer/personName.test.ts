// A sender's name is text from a stranger. Direction marks in it must not show another name than the mail has, in any
// place of the app, and names in every script must stay as they are.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Notifier, type ToastSpec } from '../../src/main/notifications';
import { DEFAULT_SETTINGS } from '../../src/main/settings';
import { buildPrintDocument } from '../../src/main/print/printDocument';
import { forwardHtml, quoteHtml, forwardSubject, replySubject } from '../../src/engine/smtp/mime';
import { optionLabel } from '../../src/renderer/src/features/compose/RecipientSuggestions';
import { participantText, participantView } from '../../src/renderer/src/features/list/ConversationBits';
import { chipLabel } from '../../src/renderer/src/lib/compose';
import { addressList, senderName } from '../../src/renderer/src/lib/format';
import { defaultNameFor } from '../../src/renderer/src/lib/rules';
import type { MessageHeader } from '../../src/shared/ipc';
import { displayFileName } from '../../src/shared/fileName';
import { messageKey } from '../../src/shared/messageKey';
import { personAddress, personLine, personName, subjectLine } from '../../src/shared/personName';

/** Reads "Jane Cooper" on the screen, and turns what comes after it. */
const TRICK = '\u202Erepoo\u202CC enaJ';
const PLAIN = 'repooC enaJ';
const address = 'x@example.com';

describe('names', () => {
  it('direction marks and everything that shows nothing go', () => {
    const marks = ['\u202A', '\u202B', '\u202C', '\u202D', '\u202E', '\u2066', '\u2067', '\u2068', '\u2069', '\u200E', '\u200F', '\u061C', '\u200B', '\u2060', '\uFEFF', '\u00AD', '\u0000', '\u007F'];
    for (const c of marks) {
      expect(personName({ name: `${c}Jane${c} Cooper${c}`, address }).replace(/ +/g, ' '), c.charCodeAt(0).toString(16)).toBe('Jane Cooper');
      expect(personAddress(`x${c}@example.com`).replace(' ', ''), c.charCodeAt(0).toString(16)).toBe(address);
    }
    expect(personName({ name: 'Jane\r\n\tCooper', address })).toBe('Jane Cooper');
  });

  it.each([
    'דוד לוי',
    'محمد عبد الله',
    'مُحَمَّد',
    'דוד לוי (Example Ltd)',
    'José Ñúñez',
    '山田 太郎',
    'नेहा शर्मा',
    'สมชาย',
    'Zoë 🎄',
    "O'Brien, Tim",
  ])('%s stays as it is', (name) => {
    expect(personName({ name, address })).toBe(name);
    expect(personLine({ name, address })).toBe(`${name} <${address}>`);
  });

  it('a name with marks around it keeps its letters in their order', () => {
    expect(personName({ name: '\u202Bדוד לוי\u202C', address })).toBe('דוד לוי');
    expect(personName({ name: '\u2067محمد\u2069 \u200F(Oslo)', address })).toBe('محمد (Oslo)');
  });

  it.each([
    ['Persian', 'علی\u200Cرضا'],
    ['Persian with a vowel sign', 'مُ\u200Cحمد'],
    ['Hindi, ZWJ after the virama', 'क्\u200Dष'],
    ['Hindi, ZWNJ after the virama', 'क्\u200Cष'],
    ['Bengali, ZWJ before the virama', 'র\u200D্যাব'],
    ['Sinhala', 'ශ්\u200Dරී'],
    ['Malayalam, the last letter of a name', 'രാജന്\u200D'],
    ['a family', 'The Coopers \u{1F468}\u200D\u{1F469}\u200D\u{1F467}'],
    ['a skin tone', '\u{1F469}\u{1F3FD}\u200D\u{1F4BB}'],
    ['the rainbow flag', '\u{1F3F3}\uFE0F\u200D\u{1F308}'],
    ['a red heart', 'Love \u2764\uFE0F Shop'],
    ['a heart on fire', '\u2764\uFE0F\u200D\u{1F525}'],
    ['a keycap', 'Channel 5\uFE0F\u20E3'],
    ['the flag of Wales', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F} Rugby'],
  ])('%s: what does its work stays, on the screen and above a quote; not in a file name', (_what, name) => {
    expect(personName({ name, address })).toBe(name);
    expect(subjectLine(name)).toBe(name);
    const header = { from: { name, address }, to: [{ name, address }], cc: [], subject: name, date: 0 };
    expect(quoteHtml({ header, text: 'x', html: null } as never)).toContain(`${name} &lt;`);
    const forward = forwardHtml({ header, text: 'x', html: null } as never);
    expect(forward).toContain(`From: ${name} &lt;`);
    expect(forward).toContain(`Subject: ${name}<br>`);
    expect(displayFileName(name)).not.toMatch(/\u200C|\u200D|\uFE0F|[\u{E0000}-\u{E007F}]/u);
    // The same characters with the tricks of a stranger around them.
    expect(personName({ name: `\u200D\u202E${name}\u202C\u200C\uFE0F`, address })).toBe(name);
  });

  it('what only hides goes: at the ends, repeated, between Latin letters, digits and two scripts', () => {
    const hidden: [string, string][] = [
      ['\u200Cعلی\u200Dرضا\u200C', 'علی\u200Dرضا'],
      ['علی\u200C\u200C\u200D\u200Cرضا', 'علی\u200Cرضا'],
      ['علی \u200C رضا', 'علی رضا'],
      ['Ja\u200Cne\u200D Coo\uFE0Fper', 'Jane Cooper'],
      ['1\u200C2\u200D3\uFE0F', '123'],
      ['a\u200Cع\u200Cb', 'aعb'],
      ['דו\u200Dד', 'דוד'],
      ['\u2764\uFE0F\uFE0F', '\u2764\uFE0F'],
      ['\u{1F468}\u200D\u200D\u{1F469}', '\u{1F468}\u{1F469}'],
      ['\u{1F468}\u200Dx', '\u{1F468}x'],
      ['\u{1F3F4}\u{E0068}\u{E0069}\u{E007F}', '\u{1F3F4}'],
      ['Jane\u{E0068}\u{E0069}', 'Jane'],
    ];
    for (const [raw, shown] of hidden) expect(personName({ name: raw, address }), JSON.stringify(raw)).toBe(shown);
    expect(personAddress('ع\u200Cع@example.com')).toBe('عع@example.com'); // (addresses are strict)
  });

  it('nothing that can be seen: the address', () => {
    for (const name of [undefined, null, '', '  ', '\u202E', '\u200B \u2066']) {
      expect(personName({ name, address })).toBe(address);
      expect(personLine({ name, address })).toBe(address);
    }
    expect(personLine({ name: address, address })).toBe(address);
    expect(senderName(null)).toBe('(unknown sender)');
  });
});

describe('every place that shows one', () => {
  const p = { name: TRICK, address };
  const header = { id: 1, accountId: 'a', from: p, to: [p], cc: [], subject: 'Hi', snippet: '', date: 0, seen: false, messageIdHeader: '<1@x>' } as unknown as MessageHeader;

  it('list, header, preview bar, lists of people, chips, suggestions, rules', () => {
    expect(senderName(p)).toBe(PLAIN);
    expect(addressList([p, { address }])).toBe(`${PLAIN} <${address}>, ${address}`);
    expect(chipLabel(p)).toBe(PLAIN);
    expect(optionLabel({ ...p, isOwn: false, sentCount: 0, lastUsed: 0 } as never)).toBe(`${PLAIN}, ${address}`);
    expect(defaultNameFor(p)).toBe(`Mail from ${PLAIN}`);
    expect(defaultNameFor(null)).toBe('Mail from a sender');
  });

  it('conversation rows', () => {
    const people = [{ ...p, isMe: false, hasUnread: false }, { name: '\u202EmoT kraC', address: 'y@example.com', isMe: false, hasUnread: false }];
    expect(participantView(people as never).shown.map((s) => s.label)).toEqual(['repooC', 'moT']);
    expect(participantText([{ name: '\u202E', address, isMe: false, hasUnread: false }] as never)).toBe(address);
  });

  it('notifications: new mail, and snoozed mail that is back', async () => {
    const shown: ToastSpec[] = [];
    const n = new Notifier({ show: (t) => shown.push(t), settings: () => DEFAULT_SETTINGS, isMainFocused: () => false, accountName: async () => 'me', focusMain: vi.fn(), setTimer: (f) => f() });
    n.newMail('a', [header]);
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    n.snoozeReturned('a', [header]);
    expect(shown[0]!.title).toBe(PLAIN);
    expect(shown[1]!.lines[0]).toBe(PLAIN);
  });

  it('the printed page, and the line above a quote', () => {
    const page = buildPrintDocument({ subject: 'Hi', from: p, to: [p], cc: [], date: 0, bodyHtml: null, text: 'x' } as never);
    expect(page).toContain(PLAIN);
    expect(page).not.toMatch(/[\u202A-\u202E]/);
    const quote = quoteHtml({ header, text: 'x', html: null } as never);
    expect(quote).toContain(`${PLAIN} &lt;${address}&gt; wrote:`);
  });
});

describe('subjects', () => {
  const RAW = '\u202EecioVni\u202C for \u2066Jane\u2069\u200B';
  const SHOWN = 'ecioVni for Jane';
  const from = { name: 'Alice', address };
  const header = { id: 1, accountId: 'a', from, to: [from], cc: [], subject: RAW, snippet: '', date: 0, seen: false, messageIdHeader: '<1@x>' } as unknown as MessageHeader;

  it('the direction controls and other hidden characters go, and Hebrew and Arabic stay', () => {
    expect(subjectLine(RAW)).toBe(SHOWN);
    for (const c of ['\u202A', '\u202B', '\u202C', '\u202D', '\u202E', '\u2066', '\u2067', '\u2068', '\u2069', '\u200E', '\u200F', '\u061C']) expect(subjectLine(`${c}פגישה ב-10:00 עם Google!${c}`)).toBe('פגישה ב-10:00 עם Google!');
    expect(subjectLine('Re: تقرير 2026\r\n\t(مهم)')).toBe('Re: تقرير 2026 (مهم)');
  });

  it('nothing to see: the words for no subject', () => {
    for (const s of [undefined, null, '', ' ', '\u202E\u200B']) expect(subjectLine(s)).toBe('(no subject)');
    expect(subjectLine('\u2066', 'this message')).toBe('this message');
  });

  it('notifications, and the mail behind them is still found by its real subject', async () => {
    const shown: ToastSpec[] = [];
    const focusMain = vi.fn();
    const n = new Notifier({ show: (t) => shown.push(t), settings: () => DEFAULT_SETTINGS, isMainFocused: () => false, accountName: async () => 'me', focusMain, setTimer: (f) => f() });
    n.newMail('a', [header]);
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    n.snoozeReturned('a', [header]);
    expect(shown[0]!.lines[0]).toBe(SHOWN);
    expect(shown[1]!.lines[1]).toBe(SHOWN);
    const bare = { ...header, messageIdHeader: null };
    n.snoozeReturned('a', [bare]);
    shown[2]!.onClick();
    expect(focusMain.mock.calls[0]![0].key).toBe(messageKey({ accountId: 'a', messageId: null, dateMs: 0, from: address, subject: RAW }));
  });

  it('print and the forward header; what is sent as the subject is not touched', () => {
    const page = buildPrintDocument({ subject: RAW, from, to: [], cc: [], date: 0, bodyHtml: null, text: 'x' } as never);
    expect(page).toContain(`<title>${SHOWN}</title>`);
    expect(page).toContain(`<h1><bdi>${SHOWN}</bdi></h1>`);
    expect(forwardHtml({ header, text: 'x', html: null } as never)).toContain(`Subject: ${SHOWN}<br>`);
    expect(replySubject(RAW)).toBe(`Re: ${RAW}`);
    expect(forwardSubject(RAW)).toBe(`Fwd: ${RAW}`);
  });

  it('every place in the app window shows it through the function, in its own direction', () => {
    const files = readdirSync('src/renderer/src', { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f) && !/^dev[\\/]/.test(f));
    const all = files.map((f) => [f, readFileSync(join('src/renderer/src', f), 'utf8')] as const);
    expect(all.filter(([, s]) => /subject\s*(\|\||\?\?)\s*'\(no subject\)'|>\{(?:[\w.!?]*\.)?subject\}</.test(s)).map(([f]) => f)).toEqual([]);
    expect(all.filter(([, s]) => />\{subjectLine\(/.test(s.replace(/<bdi>\{subjectLine\(/g, ''))).map(([f]) => f)).toEqual([]);
  });
});
