import {
  API_BASE_DEFAULT,
  APIM_SUBSCRIPTION_KEY,
  APP_USER_AGENT,
  SIGNALR_NEGOTIATE_PATH,
  WRITE_CHANNEL_ID,
} from '../constants';
import type { Logger } from '../logger';
import { NeedsReauthError, type TokenManager } from '../auth/tokens';
import type {
  DiscoveredDevice,
  RoomsResponse,
  ShadowEnvelope,
  ThermostatConfiguration,
  ThermostatShadow,
} from './types';

const REQUEST_TIMEOUT_MS = 30_000;

// Reads retry a transient network failure a couple of times before giving up. The
// Resideo API drops the odd connection, and one failed read among the three a sync
// fires in parallel would otherwise abort the whole sync for that poll.
const READ_RETRIES = 2;
const READ_RETRY_BASE_MS = 600;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// globalDeviceType is an internal codename - Flycatcher_T10, Denali_S1200 - and
// contains no word like "thermostat", so there is nothing to match positively on.
// Deny-list what we know is not a thermostat and let a wrong guess 404.
const NON_THERMOSTAT_HINTS = [
  'smoke', 'detector', 'camera', 'leak', 'water', 'siren', 'doorbell', 'alarm',
];

/** The endpoint may have moved rather than failed. Indistinguishable from an outage. */
export class ServiceUnavailableError extends Error {}

/** A network-level failure - dropped connection, DNS, TLS, timeout. Worth a retry. */
class TransientError extends Error {}

/**
 * undici reports a connection failure as a bare "fetch failed"; the real syscall is
 * on error.cause. Surface it so a flaky link is diagnosable from the log.
 */
function describeFetchError(error: unknown): string {
  const err = error as { name?: string; message?: string; cause?: { code?: string } };
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return 'request timed out';
  }
  const code = err?.cause?.code;
  const base = err?.message || 'fetch failed';
  return code ? `${base} (${code})` : base;
}

export class ResideoClient {
  private readonly baseUrl: string;
  // The API host without the /ris-public-api/api path. The SignalR negotiate lives
  // at the host root, not under the data-plane prefix, so it needs this. Derived
  // from baseUrl so a moved host (the one thing that moves) still carries both.
  private readonly host: string;

  constructor(
    private readonly tokens: TokenManager,
    private readonly log: Logger,
    baseUrl?: string,
  ) {
    this.baseUrl = (baseUrl ?? API_BASE_DEFAULT).replace(/\/+$/, '');
    this.host = this.baseUrl.replace(/\/ris-public-api\/api$/, '');
  }

  // --- reads ------------------------------------------------------------

  /**
   * Walk the account graph.
   *
   * The response carries the account holder's name and email, so it is never
   * logged, not even at debug.
   */
  async discover(): Promise<DiscoveredDevice[]> {
    const body = await this.get<AccountsResponse>('/v1/accounts');
    const devices: DiscoveredDevice[] = [];

    for (const user of body.data?.consumerUsers ?? []) {
      for (const location of user.consumerAccount?.locations ?? []) {
        const locationId = location.id;
        if (!locationId) {
          continue;
        }
        for (const entry of location.consumerDevices ?? []) {
          const mac = entry.device?.deviceId;
          if (!mac) {
            continue;
          }
          const deviceType = entry.device?.globalDeviceType ?? '';
          if (NON_THERMOSTAT_HINTS.some((hint) => deviceType.toLowerCase().includes(hint))) {
            continue;
          }
          devices.push({
            mac: mac.toUpperCase().replace(/[^0-9A-F]/g, ''),
            name: entry.name ?? 'Thermostat',
            locationId: String(locationId),
            locationName: location.name ?? '',
            deviceType,
          });
        }
      }
    }

    return devices;
  }

  /** v2. Returns the Reported block, which is the device's current state. */
  async shadow(mac: string): Promise<ThermostatShadow> {
    const body = await this.get<ShadowEnvelope<ThermostatShadow>>(
      `/v2/devices/thermostats/${mac}`,
    );
    return body.Reported ?? {};
  }

  /** v2. Capabilities and setpoint bounds. */
  async configuration(mac: string): Promise<ThermostatConfiguration> {
    const body = await this.get<ShadowEnvelope<ThermostatConfiguration>>(
      `/v2/devices/thermostats/${mac}/configuration`,
    );
    return body.Reported ?? {};
  }

  /** v1. Returns 404 under v2. */
  async rooms(mac: string): Promise<RoomsResponse> {
    return this.get<RoomsResponse>(`/v1/devices/thermostats/${mac}/group/0/rooms`);
  }

  /**
   * v1. Reading this is also what activates the SignalR values feed, which is why
   * stage 2 calls it per device on every reconnect. Harmless as a plain read.
   */
  async priority(mac: string): Promise<unknown> {
    return this.get<unknown>(`/v1/devices/thermostats/${mac}/priority`);
  }

  /**
   * Two-step SignalR negotiate. Returns a wss:// URL ready to connect.
   *
   * The two steps are mandatory and skipping the second fails SILENTLY: a socket
   * built from the Azure JWT alone handshakes, accepts the subscribe, and carries
   * the server's own pings, but never delivers a single live event. So:
   *
   *   1. POST the hub negotiate with our Auth0 bearer + APIM key. Returns the Azure
   *      SignalR base URL and a short-lived Azure JWT.
   *   2. POST that base's /client/negotiate with the Azure JWT ALONE - no Auth0
   *      bearer, no APIM key, because this is Azure's host, not Resideo's, and the
   *      APIM key is a Resideo credential that does not belong on a third party.
   *      Returns the connectionToken that the socket URL needs.
   */
  async signalrNegotiate(): Promise<string> {
    const hub = await this.postWithAuth<{ url?: string; accessToken?: string }>(
      `${this.host}${SIGNALR_NEGOTIATE_PATH}`,
    );
    const base = hub.url;
    const azureJwt = hub.accessToken;
    if (!base || !azureJwt) {
      throw new Error('SignalR negotiate returned no url or token.');
    }

    // .../client/?hub=x -> .../client/negotiate?hub=x
    const qmark = base.indexOf('?');
    const azureUrl = qmark >= 0
      ? `${base.slice(0, qmark)}negotiate?${base.slice(qmark + 1)}`
      : `${base}negotiate`;

    let conn: { connectionToken?: string; connectionId?: string };
    try {
      const response = await fetch(azureUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${azureJwt}`, 'User-Agent': APP_USER_AGENT },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`Azure SignalR negotiate returned HTTP ${response.status}.`);
      }
      conn = (await response.json()) as typeof conn;
    } catch (error) {
      throw new Error(`Azure SignalR negotiate failed: ${(error as Error).message}`);
    }

    const token = conn.connectionToken ?? conn.connectionId;
    if (!token) {
      throw new Error('Azure SignalR negotiate returned no connectionToken.');
    }

    const wss = base.replace('https://', 'wss://');
    return `${wss}&id=${encodeURIComponent(token)}&access_token=${encodeURIComponent(azureJwt)}`;
  }

  // --- writes -----------------------------------------------------------

  /**
   * Send one write command. Returns the TransactionId from the 202.
   *
   * A 202 is an acknowledgement, NOT confirmation the change took: a partial body
   * returns 202 and is silently ignored. The caller must read the state back. The
   * ChannelId every body requires is added here, so no caller can forget it, but
   * the guard against a value-less body lives in the command builders - by the time
   * a body reaches here it is already known to carry its values.
   */
  async put(mac: string, command: string, body: Record<string, unknown>): Promise<string | undefined> {
    const payload = JSON.stringify({ ...body, ChannelId: WRITE_CHANNEL_ID });
    const path = `/v1/devices/thermostats/${mac}/${command}`;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.tokens.accessToken(attempt > 0);
      let response: Response;
      try {
        response = await fetch(`${this.baseUrl}${path}`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${token}`,
            'Ocp-Apim-Subscription-Key': APIM_SUBSCRIPTION_KEY,
            'User-Agent': APP_USER_AGENT,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: payload,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        throw new Error(`${command}: ${(error as Error).message}`);
      }

      if (response.status === 401 && attempt === 0) {
        continue;
      }
      if (response.status === 202) {
        const ack = (await response.json().catch(() => ({}))) as { TransactionId?: string };
        return ack.TransactionId;
      }
      if (response.status === 400) {
        // The body names the offending field. A write body carries no user data.
        const detail = await response.text().catch(() => '');
        throw new Error(`${command}: HTTP 400. ${detail.slice(0, 300)}`);
      }
      if (response.status === 503) {
        throw new ServiceUnavailableError(`${command}: HTTP 503. Resideo may be down, or the API may have moved.`);
      }
      throw new Error(`${command}: HTTP ${response.status}.`);
    }
    throw new NeedsReauthError('Resideo kept rejecting the access token. Authorize again in the plugin settings.');
  }

  // --- transport --------------------------------------------------------

  /** POST with the Resideo auth a data-plane call uses, and the same 401 retry. */
  private async postWithAuth<T>(url: string): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.tokens.accessToken(attempt > 0);
      let response: Response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Ocp-Apim-Subscription-Key': APIM_SUBSCRIPTION_KEY,
            'User-Agent': APP_USER_AGENT,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        throw new Error(`SignalR negotiate: ${(error as Error).message}`);
      }

      if (response.status === 401 && attempt === 0) {
        continue;
      }
      if (response.status === 503) {
        throw new ServiceUnavailableError('SignalR negotiate: HTTP 503. The push host may have moved.');
      }
      if (!response.ok) {
        throw new Error(`SignalR negotiate: HTTP ${response.status}.`);
      }
      return (await response.json()) as T;
    }
    throw new NeedsReauthError('Resideo kept rejecting the access token. Authorize again in the plugin settings.');
  }

  private async get<T>(path: string): Promise<T> {
    // Retry a transient network drop a few times; a single dropped read is common on
    // this API and must not fail the whole sync. HTTP errors are not retried here.
    for (let net = 0; ; net += 1) {
      try {
        // On a 401, refresh once and retry once. A second 401 is not a stale token.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const token = await this.tokens.accessToken(attempt > 0);
          const response = await this.send(path, token);

          if (response.status === 401 && attempt === 0) {
            continue;
          }
          return await this.unwrap<T>(response, path);
        }
        throw new NeedsReauthError('Resideo kept rejecting the access token. Authorize again in the plugin settings.');
      } catch (error) {
        if (error instanceof TransientError && net < READ_RETRIES) {
          await delay(READ_RETRY_BASE_MS * (net + 1));
          continue;
        }
        throw error;
      }
    }
  }

  private async send(path: string, token: string): Promise<Response> {
    try {
      return await fetch(`${this.baseUrl}${path}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          'Ocp-Apim-Subscription-Key': APIM_SUBSCRIPTION_KEY,
          'User-Agent': APP_USER_AGENT,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new TransientError(`${path}: ${describeFetchError(error)}`);
    }
  }

  private async unwrap<T>(response: Response, path: string): Promise<T> {
    if (response.ok) {
      return (await response.json()) as T;
    }

    if (response.status === 503) {
      throw new ServiceUnavailableError(
        `${path}: HTTP 503. Resideo may be down, or the API may have moved - if the Resideo Connect app still works, it moved.`,
      );
    }
    if (response.status === 429) {
      throw new Error(`${path}: rate limited (429). Backing off.`);
    }
    if (response.status === 404) {
      throw new Error(`${path}: HTTP 404. Wrong API version for this endpoint, or unknown device.`);
    }
    if (response.status === 400) {
      // Worth the body: a 400 here is a malformed request on our side, and the
      // body names the field. Reads carry no user data in their bodies.
      const detail = await response.text().catch(() => '');
      throw new Error(`${path}: HTTP 400. ${detail.slice(0, 300)}`);
    }

    throw new Error(`${path}: HTTP ${response.status}.`);
  }
}

// Only the parts of /v1/accounts that discovery walks.
interface AccountsResponse {
  data?: {
    consumerUsers?: {
      consumerAccount?: {
        locations?: {
          id?: string | number;
          name?: string;
          consumerDevices?: {
            name?: string;
            device?: { deviceId?: string; globalDeviceType?: string };
          }[];
        }[];
      };
    }[];
  };
}
