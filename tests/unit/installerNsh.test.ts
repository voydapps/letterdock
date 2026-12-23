// The Windows installer script (build/installer.nsh) and its self-test must register Letterdock for .eml
// the way DESIGN-SPEC 3.14.1 says, and must never take the default (the user picks it in Default apps).
// This reads the script as text: the real install and uninstall run in the release workflow
// (scripts/test-installer.ps1).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveAppUserModelId } from '../../src/main/buildConfig';

const root = join(__dirname, '..', '..');
const nsh = readFileSync(join(root, 'build', 'installer.nsh'), 'utf8');

/** Lines of one macro, without comments and blank lines. */
function macro(name: string): string[] {
  const m = new RegExp(`!macro ${name}\\r?\\n([\\s\\S]*?)!macroend`).exec(nsh);
  if (!m) throw new Error(`macro ${name} not found`);
  return m[1]!
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith(';'));
}

const install = macro('customInstall');
const uninstall = macro('customUnInstall');

describe('installer.nsh: .eml registration', () => {
  it('writes the ProgID, its icon, its open command, the capability and the Open with entry', () => {
    expect(install).toContain('WriteRegStr HKCU "Software\\Classes\\Letterdock.eml" "" "Email message"');
    expect(install).toContain(
      'WriteRegStr HKCU "Software\\Classes\\Letterdock.eml\\DefaultIcon" "" "$INSTDIR\\${APP_EXECUTABLE_FILENAME},0"',
    );
    expect(install).toContain(
      'WriteRegStr HKCU "Software\\Classes\\Letterdock.eml\\shell\\open\\command" "" \'"$INSTDIR\\${APP_EXECUTABLE_FILENAME}" "%1"\'',
    );
    expect(install).toContain('WriteRegStr HKCU "Software\\Letterdock\\Capabilities\\FileAssociations" ".eml" "Letterdock.eml"');
    expect(install).toContain('WriteRegStr HKCU "Software\\Classes\\.eml\\OpenWithProgids" "Letterdock.eml" ""');
  });

  it('tells Explorer after install and after uninstall', () => {
    const call = "System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'";
    expect(install).toContain(call);
    expect(uninstall).toContain(call);
  });

  it('never writes the default value of .eml and never touches UserChoice', () => {
    const lines = [...install, ...uninstall];
    const code = lines.join('\n');
    expect(code).not.toMatch(/UserChoice/i);
    expect(code).not.toMatch(/FileExts/i);
    // Any use of the .eml key itself must go through OpenWithProgids.
    for (const line of lines.filter((l) => /Classes\\\.eml/i.test(l))) {
      expect(line, line).toMatch(/Classes\\\.eml\\OpenWithProgids/);
    }
    // Nothing writes to the .eml key itself, and nothing deletes it.
    expect(code).not.toMatch(/WriteReg\w+ HKCU "Software\\Classes\\\.eml" /i);
    expect(code).not.toMatch(/DeleteRegKey\s+HKCU "Software\\Classes\\\.eml"/i);
    expect(code).not.toMatch(/HKLM/i);
  });

  it('uninstall removes the ProgID key, the Open with value and the capability value', () => {
    expect(uninstall).toContain('DeleteRegKey HKCU "Software\\Classes\\Letterdock.eml"');
    expect(uninstall).toContain('DeleteRegValue HKCU "Software\\Classes\\.eml\\OpenWithProgids" "Letterdock.eml"');
    expect(uninstall).toContain('DeleteRegValue HKCU "Software\\Letterdock\\Capabilities\\FileAssociations" ".eml"');
    // The Capabilities key (with FileAssociations) goes as before.
    expect(uninstall).toContain('DeleteRegKey HKCU "Software\\Letterdock\\Capabilities"');
  });

  it('keeps the mailto: registration and the "failed old uninstaller is fine" hooks', () => {
    expect(install).toContain('WriteRegStr HKCU "Software\\Letterdock\\Capabilities\\URLAssociations" "mailto" "Letterdock.Url.mailto"');
    expect(install).toContain('WriteRegStr HKCU "Software\\RegisteredApplications" "Letterdock" "Software\\Letterdock\\Capabilities"');
    expect(uninstall).toContain('DeleteRegKey HKCU "Software\\Classes\\Letterdock.Url.mailto"');
    expect(uninstall).toContain('DeleteRegValue HKCU "Software\\RegisteredApplications" "Letterdock"');
    expect(nsh).toContain('!macro customUnInstallCheck');
    expect(nsh).toContain('!macro customUnInstallCheckCurrentUser');
    expect(macro('customUnInstallCheck')).toContain('ClearErrors');
  });

  describe('what the running app registered (mailto: command, start at sign-in, notifications)', () => {
    const start = uninstall.indexOf('${ifNot} ${isUpdated}');
    // The end of that block: the ${endIf} at depth 0.
    const end = (() => {
      let depth = 0;
      for (let i = start; i < uninstall.length; i++) {
        if (/^\$\{(if|ifNot)\}/.test(uninstall[i]!)) depth++;
        if (uninstall[i] === '${endIf}' && --depth === 0) return i;
      }
      return -1;
    })();
    const block = uninstall.slice(start, end + 1);
    const check = '!insertmacro checkStartsThisInstall';
    const RUN = '"Software\\Microsoft\\Windows\\CurrentVersion\\Run" "${APP_ID}"';
    const shared = /Classes\\mailto|CurrentVersion\\Run|StartupApproved|Classes\\CLSID/;

    it('is only touched by a real uninstall, never during an update', () => {
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      uninstall.forEach((line, i) => {
        if (shared.test(line)) expect(i > start && i < end, line).toBe(true);
      });
      // Neither the installer nor the "old uninstaller failed" hooks touch it: the user's choice stays.
      for (const m of ['customInstall', 'customUnInstallCheck', 'customUnInstallCheckCurrentUser']) {
        expect(macro(m).join('\n'), m).not.toMatch(shared);
      }
      expect(macro('customUnInstallCheck').join('\n')).not.toMatch(/Delete/);
    });

    it('every delete comes after the check that the entry starts this install', () => {
      const after = (read: string, del: string) => {
        const r = block.indexOf(read);
        const d = block.indexOf(del);
        expect(r, read).toBeGreaterThanOrEqual(0);
        expect(block[r + 1]).toBe(check);
        const guard = block.findIndex((l, i) => i > r && /^\$\{(if|andIf)\} \$R9 == "1"$/.test(l));
        expect(guard).toBeGreaterThan(r);
        expect(d, del).toBeGreaterThan(guard);
        expect(block.slice(guard, d)).not.toContain('${endIf}');
      };
      const mailto = '"Software\\Classes\\mailto\\shell\\open\\command"';
      after(`ReadRegStr $R0 HKCU ${mailto} ""`, `DeleteRegKey HKCU ${mailto}`);
      after(`ReadRegStr $R0 HKCU ${mailto} ""`, 'Delete "$APPDATA\\${PRODUCT_NAME}\\mailto-registered.txt"');
      after(`ReadRegStr $R0 HKCU ${RUN}`, `DeleteRegValue HKCU ${RUN}`);
      after(
        `ReadRegStr $R0 HKCU ${RUN}`,
        'DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run" "${APP_ID}"',
      );
      const clsid = '"Software\\Classes\\CLSID\\$R4';
      after(`ReadRegStr $R0 HKCU ${clsid}\\LocalServer32" ""`, `DeleteRegKey HKCU ${clsid}"`);
      expect(block).toContain('${if} $R6 == "Electron Notification Activator"');
      // Whole shared keys are never deleted.
      expect(block.join('\n')).not.toMatch(/DeleteRegKey HKCU "Software\\Classes\\(mailto|CLSID)"/);
      expect(block.join('\n')).not.toMatch(/DeleteRegKey .*CurrentVersion/);
      expect(block.filter((l) => /^DeleteReg/.test(l))).toHaveLength(6);
    });

    it('the loop over the CLSID keys always ends: it moves on unless a key was really deleted', () => {
      const i = block.indexOf('${do}');
      const loop = block.slice(i, block.indexOf('${loop}') + 1);
      expect(loop.slice(1, 6)).toEqual([
        'EnumRegKey $R4 HKCU "Software\\Classes\\CLSID" $R5',
        '${if} $R4 == ""',
        '${exitDo}',
        '${endIf}',
        'IntOp $R5 $R5 + 1',
      ]);
      const del = loop.findIndex((l) => l.startsWith('DeleteRegKey'));
      expect(loop[del - 1]).toBe('ClearErrors');
      expect(loop[del + 1]).toBe('${ifNot} ${errors}');
      expect(loop[del + 2]).toMatch(/^IntOp \$R5 \$R5 - 1/);
    });

    it('"starts this install" compares the whole exe path, with and without quotes', () => {
      const m = macro('checkStartsThisInstall');
      expect(m[0]).toBe('StrCpy $R9 "0"');
      expect(m).toContain('StrCpy $R1 \'"$INSTDIR\\${APP_EXECUTABLE_FILENAME}"\'');
      expect(m).toContain('StrCpy $R1 "$INSTDIR\\${APP_EXECUTABLE_FILENAME}"');
      expect(m).toContain('StrCpy $R1 "$INSTDIR\\${APP_EXECUTABLE_FILENAME} "'); // never a path that only starts the same
    });

    it('the value name of the start-at-sign-in entry is the AppUserModelID the app sets', () => {
      expect(readFileSync(join(root, 'electron-builder.yml'), 'utf8')).toMatch(/^appId: app\.letterdock$/m);
      expect(resolveAppUserModelId(true)).toBe('app.letterdock');
    });
  });

  it('the marker file and the data folder have the names that the app uses', () => {
    const main = readFileSync(join(root, 'src', 'main', 'index.ts'), 'utf8');
    expect(main).toContain("join(dataDir, 'mailto-registered.txt')");
    expect(readFileSync(join(root, 'src', 'main', 'buildConfig.ts'), 'utf8')).toMatch(/APP_NAME = 'Letterdock'/);
    expect(readFileSync(join(root, 'electron-builder.yml'), 'utf8')).toMatch(/^productName: Letterdock$/m);
  });

  it('electron-builder fileAssociations is not used (it can claim the default)', () => {
    const cfg = readFileSync(join(root, 'electron-builder.yml'), 'utf8');
    expect(cfg).not.toMatch(/^\s*fileAssociations\s*:/m);
  });
});

describe('scripts/test-installer.ps1', () => {
  const ps = readFileSync(join(root, 'scripts', 'test-installer.ps1'), 'utf8');
  it('checks the .eml keys after install and after uninstall, and that the default was not taken', () => {
    expect(ps).toContain('Letterdock.eml');
    expect(ps).toContain('OpenWithProgids');
    expect(ps).toContain('FileAssociations');
    expect(ps).toContain('UserChoice');
    expect(ps).toMatch(/_\?=/); // the uninstaller runs in place, so the script can wait for it
    expect(ps).toMatch(/after uninstall/);
  });

  it('checks that a test run registers nothing, and that uninstall removes only our own mailto: command', () => {
    expect(ps).toContain('HKCU:\\Software\\Classes\\mailto\\shell\\open\\command');
    expect(ps).toContain('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run');
    expect(ps).toContain('the test run changed the mailto: command');
    expect(ps).toContain('the test run registered itself for notifications');
    expect(ps).toContain('uninstall removed the mailto: command of another app');
    expect(ps).toContain('mailto: command of this install still there after uninstall');
    // Start at sign-in and the notification key: kept by both kinds of update, removed by a real uninstall.
    expect(ps.match(/^Assert-RegisteredByApp 'after /gm)).toHaveLength(2);
    expect(ps).toContain("uninstall removed another program's start-at-sign-in entry");
    expect(ps).toContain("uninstall removed another program's notification key");
    expect(ps).toContain('start-at-sign-in entry of this install still there after uninstall');
    expect(ps).toContain('notification key of this install still there after uninstall');
  });

  it('starts the installed app in a throwaway data folder, on CI only', () => {
    expect(ps).toMatch(/\$env:GITHUB_ACTIONS -ne 'true'\) \{ throw/);
    expect(ps).toContain('$env:LETTERDOCK_DATA_DIR = $data');
    expect(ps).toMatch(/^Test-AppStart$/m);
  });

  it('waits for log lines the app really writes', () => {
    const src = (file: string) => readFileSync(join(root, 'src', file), 'utf8');
    expect(ps).toContain('taskbar overlay: native|Electron fallback');
    expect(src('main/taskbarOverlay.ts')).toContain('(HRESULT ');
    expect(src('main/index.ts')).toContain("'taskbar overlay: native (");
    expect(ps).toContain("Contains('engine started')");
    expect(src('engine/index.ts')).toContain("'engine started'");
    expect(ps).toContain("Contains('Electron fallback')");
    expect(src('main/index.ts')).toContain('Electron fallback');
  });
});

describe('release workflow', () => {
  it('runs the installer self-test before anything is published', () => {
    const wf = readFileSync(join(root, '.github', 'workflows', 'release.yml'), 'utf8');
    expect(wf).toContain('./scripts/test-installer.ps1');
  });
});
