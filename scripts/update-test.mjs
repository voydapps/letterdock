// The parts of the update test (scripts/test-update.ps1) that are easier in Node. Harmless by itself: it installs
// nothing. Every command prints what it did and ends with exit code 1 and one clear line when something is wrong.
//
//   find <out.json>                          the newest published release, found the way the app finds it
//   serve <dir> <port.txt> <log>             the local update feed (127.0.0.1 only); runs until it is ended
//   fill <debug port>                        the old app stores something in its database, through its own API
//   update <debug port> <version> <seconds>  waits until the old app itself found and downloaded it, then "Restart"
//   db <mail.db> [out.json | --than old.json]   reads the database; with --than: nothing got lost
import { createReadStream, appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkFeed, isUpdateFor } from './lib/update-check.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const REPO = { provider: 'github', owner: 'voydapps', repo: 'letterdock' };
const RELEASES = `https://github.com/${REPO.owner}/${REPO.repo}/releases`;
/** What the old app stores and the new one must still have. (example.com: nobody's address.) */
const SENDER = 'update-test@example.com';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** An error whose text is all the reader needs (no stack). */
class Problem extends Error {}

async function find(outFile) {
  const newVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  let found;
  const waits = [5, 10, 20, 40]; // (with 3 requests of 10 s at most in each try: under 4 minutes)
  for (let i = 0; !found; i++) {
    try {
      // The real GitHub provider of electron-updater, as a very old app: anything published is newer.
      found = await checkFeed({ currentVersion: '0.0.1', feed: REPO });
    } catch (e) {
      const text = String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 400);
      if (i >= waits.length) {
        throw new Problem(
          `GitHub did not say which release is the newest (${waits.length + 1} tries). Last answer: "${text}". ` +
            `This is not a fault of the new version. Open ${RELEASES}/latest and https://www.githubstatus.com. When both are ` +
            'fine again, use "Re-run failed jobs" on this run. If the page shows a release without a latest.yml, add that file to it.',
        );
      }
      console.log(`GitHub did not answer as expected, next try in ${waits[i]} s: ${text}`);
      await sleep(waits[i] * 1000);
    }
  }
  const file = found.info.files.find((f) => f.url.endsWith('.exe'));
  if (!file) throw new Problem(`latest.yml of the published ${found.version} names no .exe. Look at ${RELEASES}/latest.`);
  const out = {
    newVersion,
    oldVersion: found.version,
    isUpdate: await isUpdateFor(found.version, newVersion),
    file: file.url,
    sha512: file.sha512,
    url: `${RELEASES}/download/${found.info.tag}/${file.url}`,
  };
  writeFileSync(outFile, JSON.stringify(out));
  console.log(`Newest published release: ${out.oldVersion}. This build: ${newVersion}. An update for it: ${out.isUpdate ? 'yes' : 'no'}.`);
}

/** Like the download server of GitHub: whole files, or ONE range of a file per request. */
function serve(dir, portFile, logFile) {
  const server = createServer((req, res) => {
    const name = basename(decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname));
    const path = join(dir, name);
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    let status = 404;
    let sent = 0;
    res.on('close', () => {
      appendFileSync(logFile, `${JSON.stringify({ time: new Date().toISOString(), name, range: req.headers.range ?? null, status, bytes: sent })}\n`);
    });
    if (!name || !existsSync(path)) {
      res.writeHead(status).end();
      return;
    }
    const size = statSync(path).size;
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    status = range ? 206 : 200;
    res.writeHead(status, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
    });
    createReadStream(path, { start, end })
      .on('data', (c) => (sent += c.length))
      .on('error', () => res.destroy())
      .pipe(res);
  });
  server.listen(0, '127.0.0.1', () => writeFileSync(portFile, String(server.address().port)));
}

/** The main window of the app that runs with --remote-debugging-port. */
async function openPage(port) {
  const end = Date.now() + 30_000;
  let last;
  for (;;) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
      const page = list.find((t) => t.type === 'page' && /\/renderer\/index\.html/.test(t.url));
      if (page) return await connect(page.webSocketDebuggerUrl);
      last = `windows: ${list.map((t) => t.url).join(', ') || 'none'}`;
    } catch (e) {
      last = String(e?.cause?.message ?? e?.message ?? e);
    }
    if (Date.now() > end) {
      throw new Problem(
        `The test could not reach the window of the old version through its debugging port (${last}). If that version does not ` +
          'accept --remote-debugging-port any more, scripts/test-update.ps1 needs another way to press "Restart".',
      );
    }
    await sleep(500);
  }
}

const sockets = new Set();
async function connect(url) {
  const ws = new WebSocket(url);
  sockets.add(ws);
  await new Promise((ok, no) => {
    ws.addEventListener('open', ok, { once: true });
    ws.addEventListener('error', () => no(new Error('the debugging connection failed')), { once: true });
  });
  const waiting = new Map();
  let id = 0;
  let closed = false;
  ws.addEventListener('message', (m) => {
    const d = JSON.parse(m.data);
    waiting.get(d.id)?.(d);
    waiting.delete(d.id);
  });
  ws.addEventListener('close', () => {
    closed = true;
    for (const done of waiting.values()) done({ error: { message: 'the window closed' } });
  });
  /** Runs code in the page; resolves with its (JSON) value. */
  const run = async (expression) => {
    if (closed) throw new Problem('The window of the old version closed before it was asked to.');
    const n = ++id;
    const answer = new Promise((r) => waiting.set(n, r));
    ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }));
    const limit = setTimeout(() => waiting.get(n)?.({ error: { message: 'no answer in 20 s' } }), 20_000);
    const d = await answer;
    clearTimeout(limit); // (it would keep this process alive)
    const bad = d.error?.message ?? (d.result?.exceptionDetails ? JSON.stringify(d.result.exceptionDetails.exception ?? d.result.exceptionDetails) : null);
    if (bad) throw new Problem(`The window of the old version answered with an error: ${bad}`);
    return d.result.result.value;
  };
  return { run };
}

async function fill(port) {
  const page = await openPage(port);
  const list = await page.run(
    `window.api.invoke('senders.allowImages', { address: ${JSON.stringify(SENDER)}, allow: true }).then(() => window.api.invoke('senders.listAllowed'))`,
  );
  if (!Array.isArray(list) || !list.includes(SENDER)) throw new Problem(`The old version did not store the test address (it has: ${JSON.stringify(list)}).`);
  console.log('The old version stored an address in its database.');
}

/** Never starts a check itself: the app must do that. */
async function update(port, version, limitSeconds) {
  const page = await openPage(port);
  const t0 = Date.now();
  const at = () => `${((Date.now() - t0) / 1000).toFixed(1)} s`;
  let shown = '';
  for (;;) {
    const s = await page.run(`window.api.invoke('updates.status')`);
    const text = `${s.state}${s.newVersion ? ` ${s.newVersion}` : ''}`;
    if (text !== shown) console.log(`  ${at()}: ${text}`);
    shown = text;
    if (s.state === 'ready') {
      if (s.newVersion !== version) throw new Problem(`The old version downloaded ${s.newVersion}, expected ${version}.`);
      break;
    }
    if (s.state === 'upToDate') {
      throw new Problem(`The installed ${s.currentVersion} looked at the feed and says it is up to date. It does not see ${version} as newer.`);
    }
    if (s.state === 'error') {
      throw new Problem(`The installed ${s.currentVersion} could not update: ${s.error?.message ?? ''} Details: ${s.error?.details ?? JSON.stringify(s.error)}`);
    }
    if (Date.now() - t0 > limitSeconds * 1000) {
      throw new Problem(
        s.state === 'idle'
          ? `The installed ${s.currentVersion} did not look for updates by itself in ${limitSeconds} s (it should after 30 s).`
          : `The update was not downloaded in ${limitSeconds} s. Last state: ${text}${s.percent === undefined ? '' : ` ${s.percent} %`}.`,
      );
    }
    await sleep(250);
  }
  // The button in the "is ready" line under the title bar.
  const press = `(() => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Restart' && !x.disabled && x.offsetParent);
    b?.click();
    return !!b;
  })()`;
  let pressed = false;
  for (let i = 0; i < 20 && !pressed; i++) {
    pressed = await page.run(press);
    if (!pressed) await sleep(500);
  }
  if (pressed) console.log(`  ${at()}: pressed "Restart"`);
  else {
    console.log('::warning::Update test: the old version shows no "Restart" button; the test gave the same command without it.');
    await page.run(`void window.api.invoke('updates.install').catch(() => undefined)`);
  }
}

function db(file, mode, oldFile) {
  const Database = require('better-sqlite3');
  const d = new Database(file, { readonly: true, fileMustExist: true });
  let now;
  try {
    const tables = d.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'`).get().n;
    now = {
      userVersion: d.pragma('user_version', { simple: true }),
      check: d.pragma('integrity_check', { simple: true }),
      tables,
      stored: d.prepare('SELECT count(*) AS n FROM image_allow WHERE address = ?').get(SENDER).n,
    };
  } finally {
    d.close();
  }
  console.log(`  database: version ${now.userVersion}, ${now.tables} tables, integrity ${now.check}, stored address ${now.stored === 1 ? 'there' : 'MISSING'}`);
  if (now.check !== 'ok') throw new Problem(`The database is damaged: ${now.check}`);
  if (now.stored !== 1) throw new Problem('The address that the old version stored is not in the database.');
  if (mode === '--than') {
    const old = JSON.parse(readFileSync(oldFile, 'utf8'));
    if (now.userVersion < old.userVersion) throw new Problem(`The database went back from version ${old.userVersion} to ${now.userVersion}.`);
  } else if (mode) writeFileSync(mode, JSON.stringify(now));
}

const [command, ...args] = process.argv.slice(2);
// No command may hang the release (each has shorter limits of its own). The feed runs until it is ended.
if (command !== 'serve') {
  setTimeout(() => {
    console.log(`PROBLEM: update-test.mjs ${command} did not finish in 5 minutes.`);
    process.exit(1);
  }, 300_000).unref();
}
try {
  if (command === 'find') await find(args[0]);
  else if (command === 'serve') serve(args[0], args[1], args[2]);
  else if (command === 'fill') await fill(args[0]);
  else if (command === 'update') await update(args[0], args[1], Number(args[2]));
  else if (command === 'db') db(args[0], args[1], args[2]);
  else throw new Problem(`Unknown command: ${command}`);
} catch (e) {
  console.log(`PROBLEM: ${e instanceof Problem ? e.message : (e?.stack ?? e)}`);
  process.exitCode = 1;
} finally {
  for (const ws of sockets) ws.close(); // an open connection would keep this process alive
}
