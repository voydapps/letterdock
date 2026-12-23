// Windows programs and libraries are always started by their full path, and the app never works from the folder it
// was started in. A bare name such as "reg.exe" is also looked for in the current folder, and that can be the
// Downloads folder when the user double-clicked a .eml file there.
import { win32 } from 'node:path';

/** The System32 folder. A strange SystemRoot (relative, or a network path) is ignored. */
export function system32Dir(env: NodeJS.ProcessEnv = process.env): string {
  const root = env['SystemRoot'] ?? env['windir'] ?? '';
  return win32.join(/^[A-Za-z]:\\[^"<>|?*]+$/.test(root) ? root : 'C:\\Windows', 'System32');
}

export function system32File(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(system32Dir(env), name);
}

/**
 * Leaves the start folder. System32 always exists, ordinary programs cannot write there, and (unlike the
 * install folder) standing in it does not block an update or an uninstall. Child processes inherit it.
 */
export function useSafeWorkingDirectory(
  chdir: (dir: string) => void = (d) => process.chdir(d),
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'win32') return;
  try {
    chdir(system32Dir());
  } catch {
    /* keep going: the full paths above are the main protection */
  }
}
