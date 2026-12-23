// Every file main writes from an email goes through here, so none misses the "from the internet" mark.
import { copyFile, writeFile } from 'node:fs/promises';
import { markFromInternet } from '../shared/zoneMark';

export function markMailFile(path: string): Promise<boolean> {
  return markFromInternet(path, (p, text) => writeFile(p, text), process.platform === 'win32');
}

export async function writeMailFile(path: string, data: Uint8Array, opts?: { flag?: string }): Promise<void> {
  await writeFile(path, data, opts);
  await markMailFile(path);
}

export async function copyMailFile(from: string, to: string): Promise<void> {
  await copyFile(from, to);
  await markMailFile(to);
}
