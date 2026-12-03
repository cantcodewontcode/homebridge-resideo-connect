import type { Logging } from 'homebridge';

import {
  API_BASE_DEFAULT,
  APIM_SUBSCRIPTION_KEY,
  APP_USER_AGENT,
} from '../constants';
import { NeedsReauthError, type TokenManager } from '../auth/tokens';
import type {
  DiscoveredDevice,
  RoomsResponse,
  ShadowEnvelope,
  ThermostatConfiguration,
  ThermostatShadow,
} from './types';

const REQUEST_TIMEOUT_MS = 30_000;

// globalDeviceType is an internal codename - Flycatcher_T10, Denali_S1200 - and
// contains no word like "thermostat", so there is nothing to match positively on.
// Deny-list what we know is not a thermostat and let a wrong guess 404.
const NON_THERMOSTAT_HINTS = [
  'smoke', 'detector', 'camera', 'leak', 'water', 'siren', 'doorbell', 'alarm',
];

/** The endpoint may have moved rather than failed. Indistinguishable from an outage. */
export class ServiceUnavailableError extends Error {}

export class ResideoClient {
  private readonly baseUrl: string;

  constructor(
    private readonly tokens: TokenManager,
    private readonly log: Logging,
    baseUrl?: string,
  ) {
    this.baseUrl = (baseUrl ?? API_BASE_DEFAULT).replace(/\/+$/, '');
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

  // --- transport --------------------------------------------------------

  private async get<T>(path: string): Promise<T> {
    // On a 401, refresh once and retry once. A second 401 is not a stale token.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.tokens.accessToken(attempt > 0);
      const response = await this.send(path, token);

      if (response.status === 401 && attempt === 0) {
        continue;
      }
      return this.unwrap<T>(response, path);
    }
    throw new NeedsReauthError('Resideo kept rejecting the access token. Authorize again in the plugin settings.');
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
      throw new Error(`${path}: ${(error as Error).message}`);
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
