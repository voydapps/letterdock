// Attachments: which types open directly, which are asked about or refused, the names shown and saved, the
// "from the internet" mark, and that main decides whatever the window asked for.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DANGEROUS_EXTENSIONS,
  DIRECT_OPEN_EXTENSIONS,
  pretendedExtension,
  windowsExtension,
} from '../../src/shared/attachmentTypes';
import { displayFileName, emlFileName, fileRisk, safeFileName } from '../../src/shared/fileName';
import { stripInvisible } from '../../src/shared/safety';
import { markFromInternet, ZONE_TEXT } from '../../src/shared/zoneMark';
import { attachmentDialog } from '../../src/main/attachmentOpen';
import { BIG_LINE, width } from '../../src/main/dialogText';
import { saveAttachmentsToFolder } from '../../src/main/emlSave';

const el = vi.hoisted(() => ({
  openPath: vi.fn(async () => ''),
  showMessageBox: vi.fn(),
  showSaveDialog: vi.fn(),
  focused: null as object | null,
}));
vi.mock('electron', () => ({
  app: { getPath: () => 'C:\\Users\\test\\Downloads', getVersion: () => '0.0.0', isPackaged: false },
  BrowserWindow: { getFocusedWindow: () => el.focused },
  dialog: { showSaveDialog: el.showSaveDialog, showMessageBox: el.showMessageBox },
  nativeTheme: {},
  shell: { openPath: el.openPath },
  net: {},
}));

const win = process.platform === 'win32';

describe('the type Windows uses', () => {
  it('is the last ending, whatever the case, trailing dots or spaces', () => {
    expect(windowsExtension('photo.JPG')).toBe('jpg');
    expect(windowsExtension('invoice.pdf.exe')).toBe('exe');
    expect(windowsExtension('invoice.pdf.EXE. . ')).toBe('exe');
    expect(windowsExtension('README')).toBe('');
    expect(windowsExtension('C:\\some.dir\\file')).toBe('');
    expect(windowsExtension('.exe')).toBe('exe');
  });
});

describe('risk of a name', () => {
  it('opens common documents, pictures, sound and video', () => {
    for (const n of ['a.pdf', 'a.jpg', 'a.PNG', 'a.txt', 'a.csv', 'a.docx', 'a.xlsx', 'a.pptx', 'a.odt', 'a.mp3', 'a.mp4', 'a.ics', 'a.vcf', 'a.eml'])
      expect(fileRisk(n), n).toBe('open');
  });
  it('refuses types that can run code or change Windows', () => {
    for (const ext of (
      'exe bat cmd com ps1 psm1 js jse vbs vbe wsf wsh hta msi msp msix appx appinstaller lnk url scr pif cpl msc reg jar iso img vhd vhdx chm ' +
      'application appref-ms library-ms search-ms settingcontent-ms rdp diagcab xll docm xlsm pptm dotm html htm svg mht one py sh iqy slk mdb theme ppkg'
    ).split(' '))
      expect(fileRisk(`file.${ext}`), ext).toBe('warn');
  });
  it('asks about archives, old Office files, unknown types and names without a type', () => {
    for (const n of ['a.zip', 'a.rar', 'a.7z', 'a.doc', 'a.xls', 'a.rtf', 'a.xyz', 'README', 'a.json', 'a.p7s']) expect(fileRisk(n), n).toBe('ask');
  });
  it('no type is in two lists', () => {
    expect([...DIRECT_OPEN_EXTENSIONS].filter((e) => DANGEROUS_EXTENSIONS.has(e))).toEqual([]);
  });
  it('is not fooled by double endings, case, dots, streams, shell folders or invisible characters', () => {
    for (const n of [
      'invoice.pdf.exe',
      'invoice.pdf.ExE',
      'invoice.pdf.exe.',
      'invoice.pdf.exe . . ',
      'a.txt:b.exe',
      'a.exe:b.txt',
      'a.exe::$DATA',
      'invoice\u202Efdp.exe',
      'invoice.ex\u200Be',
      'invoice.exe\u200F',
      'invoice.pdf                                                                .exe',
      'folder.{20D04FE0-3AEA-1069-A2D8-08002B30309D}',
    ])
      expect(fileRisk(n), JSON.stringify(n)).toBe('warn');
    // Letters that only look like ours are not a known type.
    expect(fileRisk('a.pd\u0192')).toBe('ask');
    expect(fileRisk('a.m\u212Av')).toBe('ask');
    expect(fileRisk('invoice\u2024pdf')).toBe('ask');
  });
  it('looks at the name on disk: shortening a long name can bring another ending to the end', () => {
    const name = 'x'.repeat(116) + '.exe.' + 'z'.repeat(20);
    expect(windowsExtension(name)).toBe('z'.repeat(20));
    expect(windowsExtension(safeFileName(name))).toBe('exe');
    expect(fileRisk(name)).toBe('warn');
  });
  it('names the harmless type that a double ending pretends', () => {
    expect(pretendedExtension('invoice.pdf.exe')).toBe('pdf');
    expect(pretendedExtension('invoice.pdf .exe')).toBe('pdf');
    expect(pretendedExtension('setup.exe')).toBeNull();
    expect(pretendedExtension('a.exe.pdf')).toBeNull();
  });
});

describe('names shown and saved', () => {
  it('drop direction marks and invisible characters', () => {
    const tricks = '\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069\u200E\u200F\u200B\u200D\u2060\uFEFF\u00AD\u3164\u{E0041}';
    expect(stripInvisible(`a${tricks}b`)).toBe('ab');
    expect(safeFileName(`a${tricks}b.pdf`)).toBe('ab.pdf');
    expect(emlFileName(`a${tricks}b`)).toBe('ab.eml');
    expect(displayFileName('invoice\u202Efdp.exe')).toBe('invoicefdp.exe');
    expect(displayFileName('a\r\nb\u0000.txt')).toBe('a b .txt');
    expect(displayFileName('a' + ' \u00A0\u3000'.repeat(40) + '.exe')).toBe('a .exe');
  });
  it('keep names in other languages', () => {
    for (const n of ['Rechnung Größe.pdf', '会議.docx', 'Счёт.pdf', 'فاتورة.pdf', 'חשבון.pdf']) {
      expect(safeFileName(n)).toBe(n);
      expect(displayFileName(n)).toBe(n);
    }
  });
  it('are always safe Windows names', () => {
    expect(safeFileName('a.txt:b.exe')).toBe('a.txt_b.exe');
    expect(safeFileName('..\\..\\x.pdf')).toBe('_.._x.pdf');
    expect(safeFileName('NUL .txt')).toBe('_NUL .txt');
    expect(safeFileName('COM¹.txt')).toBe('_COM¹.txt');
    expect(safeFileName('\u202E')).toBe('attachment');
    const long = safeFileName('y'.repeat(119) + '. .' + 'z'.repeat(30));
    expect(long).not.toMatch(/[. ]$/);
    expect(safeFileName('😀'.repeat(100) + '.pdf')).toMatch(/^(😀)+\.pdf$/u);
  });
});

describe('the question before opening', () => {
  it('none for a known safe type', () => {
    expect(attachmentDialog('a.pdf', 'C:\\c\\0_a.pdf')).toBeNull();
  });
  it('a dangerous type can only be saved, and the text names the real type', () => {
    const d = attachmentDialog('invoice.pdf.exe', 'C:\\c\\0_invoice.pdf.exe')!;
    expect(d.choices).toEqual(['save', 'cancel']);
    expect(d.buttons[d.defaultId]).toBe('Save as...');
    expect(d.detail).toContain('looks like a .pdf file, but it is really a .exe file');
    expect(attachmentDialog('setup.exe', 'C:\\c\\0_setup.exe')!.detail).not.toContain('looks like');
  });
  it('an unknown type can be opened after a question; Enter saves and Esc cancels', () => {
    const d = attachmentDialog('a.zip', 'C:\\c\\0_a.zip')!;
    expect(d.choices).toEqual(['open', 'save', 'cancel']);
    expect(d.choices[d.defaultId]).toBe('save');
    expect(d.choices[d.cancelId]).toBe('cancel');
    expect(attachmentDialog('README', 'C:\\c\\0_README')!.detail).toContain('no type in its name');
  });
  it('the name on disk counts too, and a long name keeps its ending', () => {
    const d = attachmentDialog('a.pdf', 'C:\\c\\0_a.pdf.exe')!;
    expect(d.choices).toEqual(['save', 'cancel']);
    expect(d.detail).toContain('.exe');
    expect(attachmentDialog('setup.exe', 'C:\\c\\0_setup.exe')!.message).toBe('This file can harm your PC:\n"setup.exe"');
    expect(attachmentDialog('a.zip', 'C:\\c\\0_a.zip')!.message).toBe('Do you want to open this file?\n"a.zip"');
  });
  it('no line is so long that Windows cuts it, and the real ending is always there', () => {
    const fits = (message: string) => width(message.split('\n')[1]!) <= BIG_LINE; // (the first line is ours, with spaces: Windows breaks it)
    for (const start of ['n'.repeat(300), 'Invoice-2026-statement-of-your-account.pdf', 'W'.repeat(200), '\u6f22'.repeat(100), '\u{1f600}'.repeat(100), 'a\u0301\u0301\u0301\u0301'.repeat(60), 'a"\n\u202Efdp.'])
      for (const end of ['.exe', '.zip', '.settingcontent-ms', '.appref-ms']) {
        const { message } = attachmentDialog(start + end, `C:\\c\\0_x${end}`)!;
        expect(message.endsWith(`${end}"`), message).toBe(true);
        expect(fits(message), message).toBe(true);
        expect(message.split('\n')).toHaveLength(2);
        expect(message).not.toMatch(/[\u202A-\u202E]/);
      }
    // Letters from right to left: the type stays at the right end (the mark is ours).
    expect(attachmentDialog('\u05d7\u05e9\u05d1.7z', 'C:\\c\\0_x.7z')!.message).toContain('\u05d1\u200E.7z"');
  });
});

describe('the "from the internet" mark', () => {
  it('is never written outside Windows, and a failure is ignored', async () => {
    const write = vi.fn(async () => undefined);
    expect(await markFromInternet('/tmp/a', write, false)).toBe(false);
    expect(write).not.toHaveBeenCalled();
    expect(await markFromInternet('C:\\a.pdf', write, true)).toBe(true);
    expect(write).toHaveBeenCalledWith('C:\\a.pdf:Zone.Identifier', '[ZoneTransfer]\r\nZoneId=3\r\n');
    expect(await markFromInternet('E:\\a.pdf', async () => Promise.reject(new Error('no streams')), true)).toBe(false);
  });
});

describe('main: open and save', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ld-att-'));
    el.focused = null;
    for (const f of [el.openPath, el.showMessageBox, el.showSaveDialog]) f.mockClear();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const boot = async (filename: string, engine: Record<string, unknown> = {}) => {
    const { createMainHandlers } = await import('../../src/main/handlers');
    const path = join(dir, `0_${safeFileName(filename)}`);
    writeFileSync(path, 'content');
    const handlers = createMainHandlers({
      engine: { request: async (ch: string, req: { hold?: string }) => (asked.push([ch, req.hold]), engine[ch]) ?? { path, filename: safeFileName(filename), size: 7, contentType: 'application/pdf' } },
      getWindow: () => null,
    } as never);
    return { handlers, path };
  };
  let asked: [string, string | undefined][] = [];
  beforeEach(() => void (asked = []));
  const zone = (p: string) => readFileSync(`${p}:Zone.Identifier`, 'utf8');

  it('opens a PDF at once, with the mark on the file', async () => {
    const { handlers, path } = await boot('a.pdf');
    await handlers['attachments.open']({ attachmentId: 1 });
    expect(el.showMessageBox).not.toHaveBeenCalled();
    expect(el.openPath).toHaveBeenCalledWith(path);
    if (win) expect(zone(path)).toBe(ZONE_TEXT);
  });

  it('the engine keeps the file until the user has answered, also when saving fails', async () => {
    const { handlers } = await boot('a.zip');
    const held = () => asked.filter(([ch]) => ch === 'attachments.prepare').length - asked.filter(([ch]) => ch === 'attachments.release').length;
    const during: number[] = [];
    el.showSaveDialog.mockImplementation(async () => (during.push(held()), { canceled: false, filePath: join(dir, 'no', 'such', 'folder', 'x.zip') }));
    el.showMessageBox.mockImplementation(async () => (during.push(held()), { response: 1 }));
    await expect(handlers['attachments.saveAs']({ attachmentId: 1 })).rejects.toThrow();
    expect(held()).toBe(0);
    await expect(handlers['attachments.open']({ attachmentId: 1 })).rejects.toThrow();
    expect([held(), during]).toEqual([0, [1, 1, 1]]);
    const tokens = asked.map(([, hold]) => hold);
    expect(tokens[0]).toMatch(/.{20}/);
    expect(tokens).toEqual([tokens[0], tokens[0], tokens[2], tokens[2]]);
    expect(tokens[2]).not.toBe(tokens[0]);
    el.showSaveDialog.mockReset();
    el.showMessageBox.mockReset();
  });

  it('never opens a dangerous file, whichever button is pressed', async () => {
    const { handlers } = await boot('invoice.pdf.exe');
    el.showSaveDialog.mockResolvedValue({ canceled: true });
    for (const response of [0, 1, 2, -1]) {
      el.showMessageBox.mockResolvedValue({ response });
      await handlers['attachments.open']({ attachmentId: 1 });
    }
    expect(el.showMessageBox).toHaveBeenCalledTimes(4);
    expect(el.showSaveDialog).toHaveBeenCalledTimes(1);
    expect(el.openPath).not.toHaveBeenCalled();
  });

  it('asks about a zip, in the window that asked, and opens it only after "Open"', async () => {
    const { handlers, path } = await boot('a.zip');
    el.focused = { id: 'viewer' };
    el.showMessageBox.mockResolvedValue({ response: 2 });
    await handlers['attachments.open']({ attachmentId: 1 });
    expect(el.openPath).not.toHaveBeenCalled();
    expect(el.showMessageBox.mock.calls[0]![0]).toBe(el.focused);
    el.showMessageBox.mockResolvedValue({ response: 0 });
    await handlers['attachments.open']({ attachmentId: 1 });
    expect(el.openPath).toHaveBeenCalledWith(path);
  });

  it.runIf(win)('marks files from Save as, a saved message, and both kinds of save from a message file', async () => {
    const { handlers } = await boot('a.docx', {
      'messages.sourceBytes': { data: new Uint8Array([65]), subject: 'Note' },
      'eml.attachment': { filename: 'b\u202E.pdf', data: new Uint8Array([66]) },
    });
    const save = async (name: string, run: () => Promise<unknown> | unknown) => {
      const filePath = join(dir, name);
      el.showSaveDialog.mockResolvedValue({ canceled: false, filePath });
      await run();
      expect(zone(filePath), name).toBe(ZONE_TEXT);
    };
    await save('one.docx', () => handlers['attachments.saveAs']({ attachmentId: 1 }));
    await save('two.eml', () => handlers['messages.saveEml']({ messageId: 1 }));
    await save('three.pdf', () => handlers['eml.saveAttachment']({ token: 't', attachmentId: 1 }));
    expect(el.showSaveDialog.mock.lastCall![0].defaultPath).toMatch(/\\b\.pdf$/);
    await saveAttachmentsToFolder(dir, [{ filename: 'four.txt', data: new Uint8Array([67]) }]);
    expect(zone(join(dir, 'four.txt'))).toBe(ZONE_TEXT);
    expect(readFileSync(join(dir, 'four.txt'), 'utf8')).toBe('C');
  });
});
