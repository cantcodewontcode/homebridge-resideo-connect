import type { Logging } from 'homebridge';

import {
  AUTH0_BASE,
  AUTH0_CLIENT_HEADER,
  AUTH0_CLIENT_ID,
  AUTH0_REDIRECT_URI,
  AUTH0_TOKEN_USER_AGENT,
} from '../constants';
import type { TokenStore } from './store';

// Refresh this far before expiry, so a request already in flight never carries a
// token that expires between being read and being used.
const REFRESH_MARGIN_MS = 300_000;

const REQUEST_TIMEOUT_MS = 30_000;

/**
 * The refresh chain is dead and no amount of retrying will revive it. A human has
 * to sign in again. Callers must stop, not back off.
 */
export class NeedsReauthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NeedsReauthError';
  }
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
}

export class TokenManager {
  private access?: string;
  private expiresAt = 0;

  // Single-flight. Two concurrent refreshes with the same token burn the chain,
  // so every caller awaits the same promise.
  private inFlight?: Promise<string>;

  private needsReauth = false;

  constructor(
    private readonly store: TokenStore,
    private readonly log: Logging,
  ) {}

  get authorized(): boolean {
    return !this.needsReauth && this.store.read() !== undefined;
  }

  /** Exchange a freshly pasted authorization code. Stores the refresh token. */
  async exchangeCode(code: string, verifier: string): Promise<void> {
    const body = await this.post({
      grant_type: 'authorization_code',
      client_id: AUTH0_CLIENT_ID,
      code,
      code_verifier: verifier,
      redirect_uri: AUTH0_REDIRECT_URI,
    });

    const refresh = body.refresh_token;
    if (!refresh) {
      // Without offline_access there is no refresh token, and a plugin that has to
      // be re-authorized hourly is not a plugin.
      throw new NeedsReauthError('Resideo returned no refresh token. Sign in again.');
    }

    this.store.write(refresh);
    this.adopt(body);
    this.needsReauth = false;
    this.log.info('Signed in to Resideo Connect.');
  }

  async accessToken(forceRefresh = false): Promise<string> {
    if (this.needsReauth) {
      throw new NeedsReauthError('Resideo Connect needs authorizing again in the plugin settings.');
    }
    if (!forceRefresh && this.access && Date.now() + REFRESH_MARGIN_MS < this.expiresAt) {
      return this.access;
    }
    this.inFlight ??= this.refresh().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async refresh(): Promise<string> {
    const stored = this.store.read();
    if (!stored) {
      this.needsReauth = true;
      throw new NeedsReauthError('No Resideo Connect sign-in stored. Authorize in the plugin settings.');
    }

    let body: TokenResponse;
    try {
      body = await this.post({
        grant_type: 'refresh_token',
        client_id: AUTH0_CLIENT_ID,
        refresh_token: stored,
      });
    } catch (error) {
      if (error instanceof NeedsReauthError) {
        this.needsReauth = true;
      }
      throw error;
    }

    const access = body.access_token;
    if (!access) {
      this.needsReauth = true;
      throw new NeedsReauthError('Refresh succeeded but returned no access token.');
    }

    const rotated = body.refresh_token;
    if (rotated && rotated !== stored) {
      // Written through BEFORE the access token is handed out. If the process died
      // between using a rotated token and saving it, the stored one would already
      // have been consumed and nothing could recover it.
      this.store.write(rotated);
    }

    this.adopt(body);
    return access;
  }

  private adopt(body: TokenResponse): void {
    this.access = body.access_token;
    this.expiresAt = body.expires_in ? Date.now() + body.expires_in * 1000 : 0;
  }

  private async post(payload: Record<string, string>): Promise<TokenResponse> {
    let response: Response;
    try {
      response = await fetch(`${AUTH0_BASE}/oauth/token`, {
        method: 'POST',
        headers: {
          // JSON, not form-encoded. Auth0 accepts both; the app sends JSON.
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': AUTH0_TOKEN_USER_AGENT,
          'Auth0-Client': AUTH0_CLIENT_HEADER,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      // Network failures are transient and must NOT mark the chain dead.
      throw new Error(`Could not reach Resideo sign-in: ${(error as Error).message}`);
    }

    if (response.status === 400 || response.status === 401 || response.status === 403) {
      // invalid_grant and friends. Terminal.
      throw new NeedsReauthError('Resideo rejected the stored sign-in. Authorize again in the plugin settings.');
    }
    if (!response.ok) {
      throw new Error(`Resideo sign-in returned HTTP ${response.status}.`);
    }

    return (await response.json()) as TokenResponse;
  }
}
