import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';

import { ResideoClient, ServiceUnavailableError } from './api/client';
import { TokenStore } from './auth/store';
import { NeedsReauthError, TokenManager } from './auth/tokens';
import {
  CO2_ABNORMAL_PPM_DEFAULT,
  POLL_FLOOR_SECONDS,
} from './settings';

export interface ResideoConnectConfig extends PlatformConfig {
  // block every write. on while developing against a live house.
  readOnly?: boolean;
  pollIntervalSeconds?: number;
  co2AbnormalPpm?: number;
  exposeMotion?: boolean;
  // the API host has moved twice. overridable so a move is a config change,
  // not a release.
  baseUrl?: string;
}

interface Settings {
  readOnly: boolean;
  pollIntervalSeconds: number;
  co2AbnormalPpm: number;
  exposeMotion: boolean;
  baseUrl?: string;
}

export class ResideoConnectPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  // accessories homebridge restores from its cache, keyed by UUID. populated by
  // configureAccessory() before didFinishLaunching fires.
  private readonly restored = new Map<string, PlatformAccessory>();

  private readonly settings: Settings;
  private readonly tokens: TokenManager;
  private readonly client: ResideoClient;

  private pollTimer?: NodeJS.Timeout;

  constructor(
    public readonly log: Logging,
    config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.settings = this.readConfig(config as ResideoConnectConfig);

    const store = new TokenStore(api.user.storagePath());
    this.tokens = new TokenManager(store, log);
    this.client = new ResideoClient(this.tokens, log, this.settings.baseUrl);

    this.api.on('didFinishLaunching', () => {
      void this.start();
    });

    this.api.on('shutdown', () => {
      this.stop();
    });
  }

  // homebridge calls this once per cached accessory, before launch completes.
  // never create services here - only remember the accessory.
  configureAccessory(accessory: PlatformAccessory): void {
    this.restored.set(accessory.UUID, accessory);
  }

  private readConfig(config: ResideoConnectConfig): Settings {
    const requested = config.pollIntervalSeconds ?? POLL_FLOOR_SECONDS;
    const pollIntervalSeconds = Math.max(requested, POLL_FLOOR_SECONDS);
    if (requested < POLL_FLOOR_SECONDS) {
      this.log.warn(
        `Poll interval of ${requested}s is below the ${POLL_FLOOR_SECONDS}s minimum. Using ${POLL_FLOOR_SECONDS}s.`,
      );
    }

    const settings: Settings = {
      readOnly: config.readOnly === true,
      pollIntervalSeconds,
      co2AbnormalPpm: config.co2AbnormalPpm ?? CO2_ABNORMAL_PPM_DEFAULT,
      exposeMotion: config.exposeMotion === true,
      baseUrl: config.baseUrl?.trim() || undefined,
    };

    if (settings.readOnly) {
      this.log.warn('Read-only mode: the plugin will not send any command to the thermostat.');
    }
    if (settings.baseUrl) {
      this.log.warn(`Using a custom API base URL: ${settings.baseUrl}`);
    }

    return settings;
  }

  private async start(): Promise<void> {
    if (!this.tokens.authorized) {
      this.log.warn('Not signed in to Resideo Connect. Open this plugin\'s settings to sign in.');
      return;
    }

    await this.refresh();
    this.pollTimer = setInterval(() => {
      void this.refresh();
    }, this.settings.pollIntervalSeconds * 1000);
    // do not hold the event loop open on this alone
    this.pollTimer.unref();
  }

  private async refresh(): Promise<void> {
    try {
      const devices = await this.client.discover();
      if (devices.length === 0) {
        this.log.warn('No thermostats found on this Resideo Connect account.');
        return;
      }

      // Never log the /v1/accounts body itself - it carries the account holder's
      // name and email. Device names and MACs are what the user already sees.
      for (const device of devices) {
        const shadow = await this.client.shadow(device.mac);
        this.log.info(
          `${device.name} (${device.mac}): ${shadow.Online === false ? 'offline' : 'online'}, `
          + `mode ${shadow.SystemSwitch ?? 'unknown'}, indoor ${shadow.DisplayedIndoorTemperature ?? '?'}F`,
        );
      }

      // accessories are built in the next piece of stage 1, from the shadow,
      // configuration and rooms payloads. nothing is published yet.
    } catch (error) {
      if (error instanceof NeedsReauthError) {
        this.log.error(error.message);
        this.stop();
        return;
      }
      if (error instanceof ServiceUnavailableError) {
        this.log.warn(error.message);
        return;
      }
      this.log.error(`Poll failed: ${(error as Error).message}`);
    }
  }

  private stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    // stage 2 adds the stream worker, which needs tearing down here too.
  }
}
