// Some senders put HTML codes into the plain-text part ("&zwnj; &zwnj; ...", "perch&eacute;"). The list
// preview shows the characters, and invisible padding goes away. Real text with "&" keeps every character.
import { describe, expect, it } from 'vitest';
import { ftsText, isPadded, makeSnippet } from '../../src/engine/messages/bodyUtils';
import { SnippetRepair } from '../../src/engine/messages/snippetRepair';
import { header, makeAccount, makeCtx } from '../helpers';

const PAD = '&zwnj; '.repeat(100);
const REAL = 'Your statement for November is ready. Sign in to read it and to download a copy for your files.';

describe('codes in a plain-text part', () => {
  it.each([
    // Decoded.
    ['perch&eacute; l&#39;ora &#232; tarda &#236; we&rsquo;re', "perché l'ora è tarda ì we're"],
    ['Fish &amp; chips&nbsp;for &euro;25 &ndash; today&hellip;', 'Fish & chips for €25 - today...'],
    ['old Windows code &#146; and &#x2019;', "old Windows code ' and '"],
    ['news&shy;letter &#8203;&#847;&lrm;here', 'newsletter here'],
    ['AT&amp;T; Q&amp;A;', 'AT&T; Q&A;'],
    ['Twice: caff&amp;egrave; &amp;zwnj;&amp;amp; more', 'Twice: caffè & more'],
    // Real text keeps every character.
    ['AT&T; Q&A; R&D', 'AT&T; Q&A; R&D'],
    ['a &foo; b &amp;foo; c', 'a &foo; b &foo; c'],
    ['if (a && b) x = &y; call(&amp;z);', 'if (a && b) x = &y; call(&z);'],
    ['the query ?a=1&copy=2&lt=3 and &nbsp without its end', 'the query ?a=1&copy=2&lt=3 and &nbsp without its end'],
    ['&constructor; &toString; &__proto__;', '&constructor; &toString; &__proto__;'],
    ['&#0; &#99999999; &#xD800; &#; &#x;', '&#0; &#99999999; &#xD800; &#; &#x;'],
    ['3 &lt; 5 and 7 &gt; 2', '3 < 5 and 7 > 2'],
    ['Dear &lt;name&gt;, hello', 'Dear <name>, hello'],
    // Addresses with codes still go away.
    ['https://example.com/?a=1&amp;b=2&nbsp;Hello there', 'Hello there'],
    ['&lt;https://example.com/a?x=1&gt; Hello there', 'Hello there'],
    ['{&quot;a&quot;: 1} Hello there', 'Hello there'],
  ])('%s', (text, want) => {
    expect(makeSnippet(text, null)).toBe(want);
  });

  it.each([
    ['&lt;b&gt;', ''],
    ['&lt;b&gt;Sale&lt;/b&gt; today', 'Sale today'],
    ['&amp;lt;b&amp;gt;Sale&amp;lt;/b&amp;gt; today', 'Sale today'],
    ['&lt;div class=&quot;a&quot;&gt;Hi&lt;/div&gt;', 'Hi'],
    ['&lt;script&gt;alert(1)&lt;/script&gt;Hi', 'Hi'],
    ['&#60;img src=x onerror=y&#62; Hi', 'Hi'],
  ])('codes never become markup: %s', (text, want) => {
    expect(makeSnippet(text, null)).toBe(want);
    // The HTML part does not change that: the text part is still text.
    if (want) expect(makeSnippet(text, '<p>Other words</p>')).toBe(want);
  });

  it('reads on behind the padding', () => {
    expect(makeSnippet(`Example Bank ${PAD}\r\n\r\n${REAL}`, '<p>Other words</p>')).toBe(`Example Bank ${REAL}`);
    expect(makeSnippet(`Example Bank ${PAD.replace(/&/g, '&amp;')}${REAL}`, null)).toBe(`Example Bank ${REAL}`);
    expect(makeSnippet(`Example Bank ${PAD.repeat(200)}${REAL}`, null)).toBe(`Example Bank ${REAL}`);
  });

  it('only a name and padding: the HTML part says more', () => {
    const html = `<p>Example Bank</p><p>${REAL}</p>`;
    expect(makeSnippet(`Example Bank ${PAD}`, html)).toBe(`Example Bank ${REAL}`);
    expect(makeSnippet(`Example Bank ${'\u200c \u00a0'.repeat(100)}`, html)).toBe(`Example Bank ${REAL}`);
    // The HTML has nothing better, or there is none.
    expect(makeSnippet(`Example Bank ${PAD}`, '<p>Bank</p>')).toBe('Example Bank');
    expect(makeSnippet(`Example Bank ${PAD}`, null)).toBe('Example Bank');
    // A short text without padding is what the sender wrote.
    expect(makeSnippet('Thanks &amp; bye', html)).toBe('Thanks & bye');
  });

  it('padding that was escaped twice in the HTML goes away too; other codes stay as a browser shows them', () => {
    expect(makeSnippet(null, `<p>Example Bank ${'&amp;zwnj;&amp;nbsp;'.repeat(50)}</p><p>${REAL}</p>`)).toBe(`Example Bank ${REAL}`);
    expect(makeSnippet(null, '<p>Write &amp;eacute; for that letter</p>')).toBe('Write &eacute; for that letter');
  });

  it('isPadded: a run of padding, not a few codes in a text', () => {
    expect(isPadded(`A ${PAD}`)).toBe(true);
    expect(isPadded('A' + '&#847;&nbsp;'.repeat(10))).toBe(true);
    expect(isPadded('A' + '\u200c\u00a0'.repeat(10))).toBe(true);
    expect(isPadded('we&rsquo;re here&nbsp;now, '.repeat(50))).toBe(false);
    expect(isPadded('a &zwnj; b '.repeat(50))).toBe(false);
    expect(isPadded('')).toBe(false);
  });

  it('search finds the words, and padding does not hide a longer HTML part', () => {
    expect(ftsText('perch&eacute; no, news&shy;letter, AT&T; &foo;', null)).toBe('perché no, newsletter, AT&T; &foo;');
    expect(ftsText(`Example Bank ${PAD}`, `<p>${REAL}</p>`)).toContain(REAL);
    expect(ftsText('Nothing to do\u200c here', null)).toBe('Nothing to do\u200c here');
  });
});

describe('repair of stored previews with codes', () => {
  const setup = () => {
    const c = makeCtx();
    c.ctx.accounts.insert(makeAccount(), 1);
    c.db.prepare("INSERT INTO folder (id, account_id, path, name, role) VALUES (1,'acc-1','INBOX','Inbox','inbox')").run();
    c.db.prepare("INSERT INTO kv VALUES ('snippet_repair_done_v4','1')").run();
    return c;
  };
  const run = async (ctx: ReturnType<typeof makeCtx>['ctx'], emptied = () => {}) => {
    const job = new SnippetRepair(ctx, emptied);
    job.start();
    await job.whenDone();
  };
  const bare = (db: ReturnType<typeof makeCtx>['db'], id: number, snippet: string) => {
    db.prepare('UPDATE message SET snippet = ?, snippet_checked = 1 WHERE id = ?').run(snippet, id);
    db.prepare('UPDATE message_fts SET snippet = ? WHERE rowid = ?').run(snippet, id);
  };

  it('mail with and without a body, only the affected rows, once', async () => {
    const { ctx, db, events } = setup();
    const { added } = ctx.messages.upsertHeaders(Array.from({ length: 9 }, (_, i) => header({ folderId: 1, uid: i + 1 })));
    const cached = (i: number, text: string | null, html: string | null, snippet: string) =>
      ctx.messages.saveBody(added[i]!, { rawZ: null, text, html, snippet, attachments: [], ftsBodyText: '' }, 1);
    cached(0, `Example Bank ${PAD}\r\n${REAL}`, null, `Example Bank ${PAD}`.slice(0, 200));
    cached(1, `Example Bank ${PAD}`, `<p>${REAL}</p>`, `Example Bank ${PAD}`.slice(0, 200));
    cached(2, 'AT&T; and a &foo; here', null, 'AT&T; and a &foo; here');
    cached(3, 'Changed since', null, 'Not touched'); // no code in it: not looked at
    bare(db, added[4]!, `Example Bank ${PAD}`.slice(0, 200));
    bare(db, added[5]!, 'We&rsquo;re open, perch&eacute; no');
    bare(db, added[6]!, 'AT&T; Q&A;');
    bare(db, added[7]!, 'Plain & simple; text');
    bare(db, added[8]!, `Example Bank ${PAD}`.slice(0, 200));
    db.prepare('UPDATE message SET uid = -5 WHERE id = ?').run(added[8]); // being moved: the server cannot be asked
    ctx.hub.flush();
    events.length = 0;
    let emptied = 0;
    await run(ctx, () => emptied++);
    const got = db.prepare('SELECT m.snippet, m.snippet_checked AS c, f.snippet AS fts FROM message m JOIN message_fts f ON f.rowid = m.id ORDER BY m.id').all();
    const row = (snippet: string, c: number) => ({ snippet, c, fts: snippet });
    expect(got).toEqual([
      row(`Example Bank ${REAL}`, 0),
      row(REAL, 0),
      row('AT&T; and a &foo; here', 0),
      row('Not touched', 0),
      row('Example Bank', 1), // the words that are there; the backfill reads it once more
      row("We're open, perché no", 1),
      row('AT&T; Q&A;', 1),
      row('Plain & simple; text', 1),
      row('Example Bank', 1),
    ]);
    expect(ctx.messages.snippetTodo(1, 10)).toEqual([]);
    expect(ctx.messages.snippetsToReadAgain(1, 10).map((r) => r.id)).toEqual([added[4]]);
    expect(emptied).toBe(1);
    ctx.hub.flush();
    expect(events.flatMap((e) => (e.type === 'messages:changed' ? e.updated : []))).toEqual([0, 1, 4, 5, 8].map((i) => added[i]));
    // Once.
    bare(db, added[5]!, 'We&rsquo;re open');
    await run(ctx, () => emptied++);
    expect(ctx.messages.row(added[5]!)!.snippet).toBe('We&rsquo;re open');
    expect(emptied).toBe(1);
    db.close();
  });

  it('the note to read a preview again does not outlive its reason', async () => {
    const { ctx, db } = setup();
    const { added } = ctx.messages.upsertHeaders([1, 2, 3].map((uid) => header({ folderId: 1, uid })));
    for (const id of added) bare(db, id, `Example Bank ${PAD}`.slice(0, 200));
    await run(ctx);
    const notes = () => (db.prepare("SELECT count(*) AS n FROM kv WHERE k LIKE 'snippet_again:%'").get() as { n: number }).n;
    expect(notes()).toBe(3);
    db.prepare('DELETE FROM message WHERE id = ?').run(added[0]);
    ctx.messages.saveBody(added[1]!, { rawZ: null, text: REAL, html: null, snippet: REAL, attachments: [], ftsBodyText: '' }, 1);
    expect(ctx.messages.snippetsToReadAgain(1, 10).map((r) => r.id)).toEqual([added[2]]);
    await run(ctx); // the next start leaves them alone: it must not look into the message table
    expect(notes()).toBe(3);
    ctx.messages.tidySnippetsToReadAgain(); // the backfill does it
    expect(notes()).toBe(1);
    ctx.messages.markSnippetChecked([added[2]!]);
    expect(notes()).toBe(0);
    // Without notes (most people, always): one look into the index of kv, and nothing else.
    const prepared: string[] = [];
    const real = db.prepare.bind(db);
    db.prepare = ((sql: string) => (prepared.push(sql), real(sql))) as typeof db.prepare;
    ctx.messages.tidySnippetsToReadAgain();
    db.prepare = real;
    expect(prepared).toHaveLength(1);
    expect(prepared[0]).not.toMatch(/message/i);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${prepared[0]!}`).all() as { detail: string }[];
    expect(plan.map((p) => p.detail).join()).toMatch(/SEARCH kv USING (COVERING )?INDEX/);
    db.close();
  });

  it('a big mailbox is walked in steps, also over long stretches without a match, and goes on after a stop', async () => {
    const { ctx, db } = setup();
    const { added } = ctx.messages.upsertHeaders(Array.from({ length: 3500 }, (_, i) => header({ folderId: 1, uid: i + 1 })));
    bare(db, added[0]!, 'Caf&eacute; one');
    bare(db, added.at(-1)!, 'Caf&eacute; two');
    const real = ctx.messages.codedSnippetRows.bind(ctx.messages);
    let longest = 0;
    let steps = 0;
    ctx.messages.codedSnippetRows = (after, span) => {
      const t = performance.now();
      const r = real(after, span);
      longest = Math.max(longest, performance.now() - t);
      if (++steps === 2) job.stop();
      return r;
    };
    const job = new SnippetRepair(ctx);
    job.start();
    await job.whenDone();
    expect(steps).toBe(2);
    expect(ctx.messages.row(added[0]!)!.snippet).toBe('Café one');
    expect(ctx.messages.row(added.at(-1)!)!.snippet).toBe('Caf&eacute; two');
    bare(db, added[0]!, 'Caf&eacute; again'); // before the saved position: not looked at again
    await run(ctx);
    expect(ctx.messages.row(added[0]!)!.snippet).toBe('Caf&eacute; again');
    expect(ctx.messages.row(added.at(-1)!)!.snippet).toBe('Café two');
    expect(steps).toBeLessThan(10);
    expect(longest).toBeLessThan(200);
    db.close();
  });
});
