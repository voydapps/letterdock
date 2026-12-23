// The Windows installer script (build/installer.nsh) and its self-test must register Letterdock for .eml
// the way DESIGN-SPEC 3.14.1 says, and must never take the default (the user picks it in Default apps).
// This reads the script as text: the real install and uninstall run in the release workflow
// (scripts/test-installer.ps1).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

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

  it('uninstall removes the mailto: command that the app wrote, only when it starts this install, not on an update', () => {
    const key = 'HKCU "Software\\Classes\\mailto\\shell\\open\\command"';
    const at = (line: string) => {
      const i = uninstall.indexOf(line);
      expect(i, line).toBeGreaterThanOrEqual(0);
      return i;
    };
    const order = [
      at('${ifNot} ${isUpdated}'),
      at(`ReadRegStr $R0 ${key} ""`),
      at('StrCpy $R1 \'"$INSTDIR\\${APP_EXECUTABLE_FILENAME}"\''),
      at('StrLen $R2 $R1'),
      at('StrCpy $R3 $R0 $R2'),
      at('${if} $R3 == $R1'),
      at(`DeleteRegKey ${key}`),
      at('Delete "$APPDATA\\${PRODUCT_NAME}\\mailto-registered.txt"'),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Everything that touches the shared mailto key is inside that block, and the key itself always stays.
    const end = uninstall.indexOf('${endIf}', order.at(-1));
    uninstall.forEach((line, i) => {
      if (!/Classes\\mailto/.test(line)) return;
      expect(i > order[0]! && i < end, line).toBe(true);
      expect(line).not.toMatch(/Classes\\mailto"/);
    });
    expect(install.join('\n')).not.toMatch(/Classes\\mailto/); // the installer never takes mailto: over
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
