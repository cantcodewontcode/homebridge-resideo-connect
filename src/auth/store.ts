import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { TOKEN_FILENAME } from '../constants';

interface StoredTokens {
  refreshToken: string;
}

/**
 * The refresh token on disk.
 *
 * Written atomically - temp file then rename - because the rotation rule means a
 * torn write is not a corrupt file we can re-read, it is a consumed token we can
 * never recover. Mode is left at the default 0644, matching every other
 * Homebridge-managed file; see the credentials note in CLAUDE.md.
 */
export class TokenStore {
  private readonly path: string;

  constructor(storagePath: string) {
    this.path = join(storagePath, TOKEN_FILENAME);
  }

  read(): string | undefined {
    let raw: string;
    try {
      raw = readFileSync(this.path, 'utf8');
    } catch {
      return undefined;
    }

    try {
      const parsed = JSON.parse(raw) as Partial<StoredTokens>;
      const token = parsed.refreshToken;
      return typeof token === 'string' && token.length > 0 ? token : undefined;
    } catch {
      // A corrupt file is the same situation as no file: the user re-authorizes.
      return undefined;
    }
  }

  /** Sign out. Removing the token is the whole of it - there is nothing to revoke. */
  clear(): void {
    rmSync(this.path, { force: true });
  }

  write(refreshToken: string): void {
    const payload: StoredTokens = { refreshToken };
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(tmp, this.path);
  }
}
