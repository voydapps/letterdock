// The way from "0.10.0 is published on GitHub" to "the installed app takes it", with the real electron-updater: its
// GitHub provider reads made-up answers of github.com and its own code compares the versions. 0.10.0 is the first
// version with a two-digit number: as text it is smaller than 0.9.1.
// The download, the installer and the restart are tested by scripts/test-update.ps1 on GitHub Actions.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs helper without types
import { checkFeed, countsAsPrerelease, isUpdateFor } from '../../scripts/lib/update-check.mjs';

const REPO = 'https://github.com/voydapps/letterdock/releases';
/** Where the installed app looks (app-update.yml, made from the `publish` part of electron-builder.yml). */
const feed = { provider: 'github', owner: 'voydapps', repo: 'letterdock' };

const entry = (v: string) => `<entry><id>tag:github.com,2008:Repository/1/v${v}</id>
  <link rel="alternate" type="text/html" href="${REPO}/tag/v${v}"/><title>v${v}</title><content type="html">Notes of ${v}</content></entry>`;

/** github.com with these versions in its feed; `latest` is the one marked "Latest". */
function github(versions: string[], latest: string) {
  const asked: string[] = [];
  const answers: Record<string, string> = {
    [`${REPO}.atom`]: `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom">${versions.map(entry).join('')}</feed>`,
    [`${REPO}/latest`]: JSON.stringify({ id: 1, tag_name: `v${latest}` }),
    [`${REPO}/download/v${latest}/latest.yml`]: `version: ${latest}
files:
  - url: Letterdock-Setup-${latest}.exe
    sha512: AAAA
    size: 5
path: Letterdock-Setup-${latest}.exe
sha512: AAAA
releaseDate: '2026-12-24T18:12:16.277Z'
`,
  };
  const get = async (url: string) => {
    asked.push(url);
    if (!(url in answers)) throw new Error(`unexpected request: ${url}`);
    return answers[url]!;
  };
  return { get, asked };
}

describe('0.10.0 on GitHub', () => {
  const versions = ['0.10.0', '0.9.10', '0.9.9', '0.9.1', '0.9.0'];

  it('is where electron-builder.yml sends the app', () => {
    const yml = readFileSync(join(__dirname, '../../electron-builder.yml'), 'utf8').replace(/\r\n/g, '\n');
    expect(yml).toContain(`\npublish:\n  provider: ${feed.provider}\n  owner: ${feed.owner}\n  repo: ${feed.repo}\n`);
  });

  it.each(['0.9.1', '0.9.9', '0.9.10', '0.2.6'])('an installed %s finds it and takes it', async (currentVersion) => {
    const { get, asked } = github(versions, '0.10.0');
    const r = await checkFeed({ currentVersion, feed, get });
    expect(r.available).toBe(true);
    expect(r.version).toBe('0.10.0');
    expect(r.info.tag).toBe('v0.10.0');
    expect(r.info.files[0].url).toBe('Letterdock-Setup-0.10.0.exe');
    expect(r.info.releaseNotes).toBe('Notes of 0.10.0');
    expect(asked).toContain(`${REPO}/download/v0.10.0/latest.yml`);
  });

  it('an installed 0.10.0 does not take itself again, and never goes back to an older one', async () => {
    const same = github(versions, '0.10.0');
    expect((await checkFeed({ currentVersion: '0.10.0', feed, get: same.get })).available).toBe(false);
    for (const older of ['0.9.10', '0.9.9', '0.9.1']) {
      const { get } = github(versions, older);
      expect((await checkFeed({ currentVersion: '0.10.0', feed, get })).available).toBe(false);
    }
  });

  it('the release marked "Latest" counts, not the first one in the list', async () => {
    const { get } = github(['0.11.0-beta.1', '0.9.10', '0.10.0', '0.9.1'], '0.10.0');
    expect((await checkFeed({ currentVersion: '0.9.1', feed, get })).version).toBe('0.10.0');
  });
});

describe('comparing versions', () => {
  it('numbers are compared as numbers', async () => {
    for (const older of ['0.9.1', '0.9.9', '0.9.10', '0.9.99']) {
      expect(await isUpdateFor(older, '0.10.0')).toBe(true);
      expect(await isUpdateFor('0.10.0', older)).toBe(false);
    }
    expect(await isUpdateFor('0.10.0', '0.10.1')).toBe(true);
    expect(await isUpdateFor('0.10.9', '0.10.10')).toBe(true);
    expect(await isUpdateFor('0.10.10', '1.0.0')).toBe(true);
  });

  it('0.10.0 is not a prerelease', async () => {
    expect(await countsAsPrerelease('0.10.0')).toBe(false);
    expect(await countsAsPrerelease('0.10.0-beta.1')).toBe(true); // (the check itself works)
  });
});
