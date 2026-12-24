// Secrets live in ONE safeStorage-encrypted blob (DPAPI on Windows). No plaintext fallback.
import { AppException } from '../../shared/errors';
import type { SecretRecord } from '../../shared/internal';
import { isMissing, isUnreadable, putAside, readPatiently, replaceFile } from '../safeFile';

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export type SecretMap = Record<string, SecretRecord & Record<string, unknown>>;

export class SecretStore {
  private data: SecretMap = {};
  /**
   * What is in the file is not known (yet): it could not be read, or Windows could not decrypt. Nothing may be written
   * then, or the passwords in it would be lost.
   */
  private unread = true;
  private warned = false;

  /** `warn` gets a line for the log. Never anything out of the file. */
  constructor(
    private readonly file: string,
    private readonly safe: SafeStorageLike,
    private readonly warn: (message: string) => void = () => undefined,
  ) {}

  get available(): boolean {
    return this.safe.isEncryptionAvailable();
  }

  async load(): Promise<void> {
    try {
      this.read();
    } catch {
      /* logged; the next use reads the file again */
    }
  }

  /** Read the file, if that did not work before. Throws while that is not possible. */
  private read(): void {
    if (!this.unread || !this.safe.isEncryptionAvailable()) return;
    let raw: Buffer | null = null;
    try {
      raw = readPatiently(this.file);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? 'unknown';
      if (isUnreadable(e)) {
        if (!this.warned) this.warn(`the saved passwords cannot be read right now (${code})`);
        this.warned = true;
        throw new AppException('INTERNAL', 'Letterdock cannot read its saved passwords right now. Try again in a moment.', {
          retryable: true,
          details: code,
        });
      }
      if (!isMissing(e)) putAside(this.file);
    }
    if (raw) {
      let data: unknown = null;
      try {
        data = JSON.parse(this.safe.decryptString(raw));
      } catch {
        /* another Windows user, or damaged (the error could quote the content: not for the log) */
      }
      if (data && typeof data === 'object' && !Array.isArray(data)) this.data = data as SecretMap;
      else {
        this.warn('the saved passwords cannot be decrypted; the file is kept as .corrupt');
        putAside(this.file);
      }
    }
    this.unread = false;
  }

  /** Throws (and does not say "no password") while the file cannot be read. */
  get(key: string): SecretRecord | undefined {
    this.read();
    return this.data[key];
  }

  /**
   * Save. When that fails nothing has changed, unless `keep` is set: then the value is used all the same and
   * goes into the file with the next change (a new token of an account that is signed in).
   */
  async set(key: string, value: SecretRecord, opts: { keep?: boolean } = {}): Promise<void> {
    this.requireEncryption();
    this.read();
    const next = { ...this.data, [key]: { ...this.data[key], ...value } };
    try {
      this.write(next);
    } catch (e) {
      if (!opts.keep) throw e;
      this.warn(`a new token could not be saved (${(e as NodeJS.ErrnoException).code ?? 'unknown'}); it is used from memory`);
      this.data = next;
    }
  }

  async delete(key: string): Promise<void> {
    if (this.unread) this.requireEncryption(); // (`read` does nothing without it: the password may be in the file)
    this.read();
    if (!(key in this.data)) return;
    const { [key]: _gone, ...next } = this.data;
    this.write(next);
  }

  private requireEncryption(): void {
    if (!this.safe.isEncryptionAvailable()) {
      throw new AppException(
        'INTERNAL',
        'Windows secure storage is not available, so passwords cannot be saved safely.',
      );
    }
  }

  /** In one go (no waiting in between), so two changes cannot mix. */
  private write(next: SecretMap): void {
    this.requireEncryption();
    replaceFile(this.file, this.safe.encryptString(JSON.stringify(next)));
    this.data = next;
  }
}
