// The update check of the installed app, run in Node: the REAL electron-updater (its GitHub provider and its version
// comparison), only the network call is ours. Used by scripts/update-test.mjs (against github.com) and by
// tests/unit/updateVersions.test.ts (with made-up answers).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import electronUpdater from 'electron-updater';

const { NsisUpdater } = electronUpdater;
const quiet = { info() {}, warn() {}, error() {}, debug() {} };

/** One GET, as text. A bad answer is an error with the status in `status`. */
export async function fetchText(url, headers) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw Object.assign(new Error(`${url} answered with HTTP ${res.status}`), { status: res.status });
  return res.text();
}

/**
 * An updater with the settings of src/main/updater.ts, for an app of version `currentVersion`. It never downloads.
 * `feed` is the content of app-update.yml; `get(url, headers)` answers its requests.
 */
function makeUpdater(currentVersion, dir, feed, get) {
  const app = {
    version: currentVersion,
    name: 'letterdock',
    isPackaged: true,
    appUpdateConfigPath: join(dir, 'app-update.yml'),
    userDataPath: dir,
    baseCachePath: dir,
    whenReady: () => Promise.resolve(),
    quit() {},
    relaunch() {},
    onQuit() {},
  };
  const updater = new NsisUpdater(undefined, app);
  updater.logger = quiet;
  updater.on('error', () => undefined); // (the failed promise says it too)
  updater.httpExecutor = {
    request: (o) => get(`${o.protocol ?? 'https:'}//${o.hostname}${o.port ? `:${o.port}` : ''}${o.path}`, o.headers),
  };
  const startsWithPrereleases = updater.allowPrerelease; // electron-updater decides this from the app's own version
  updater.autoDownload = false;
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;
  if (feed) updater.setFeedURL(feed);
  return { updater, startsWithPrereleases };
}

async function withUpdater(currentVersion, feed, get, run) {
  const dir = mkdtempSync(join(tmpdir(), 'letterdock-update-check-'));
  try {
    return await run(makeUpdater(currentVersion, dir, feed, get));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What an installed app of `currentVersion` finds: `{ available, version, info }`. */
export function checkFeed({ currentVersion, feed, get = fetchText }) {
  return withUpdater(currentVersion, feed, get, async ({ updater }) => {
    const r = await updater.checkForUpdates();
    return { available: r.isUpdateAvailable, version: r.updateInfo.version, info: r.updateInfo };
  });
}

/** Would an installed `installed` take `offered` as an update? */
export function isUpdateFor(installed, offered) {
  return withUpdater(installed, null, null, ({ updater }) => updater.isUpdateAvailable({ version: offered }));
}

/** Does electron-updater treat an app of this version as a prerelease (and offer it prereleases)? */
export function countsAsPrerelease(version) {
  return withUpdater(version, null, null, ({ startsWithPrereleases }) => startsWithPrereleases);
}
