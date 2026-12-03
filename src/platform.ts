import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';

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
}

export class ResideoConnectPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  // accessories homebridge restores from its cache, keyed by UUID. populated by
  // configureAccessory() before didFinishLaunching fires.
  private readonly restored = new Map<string, PlatformAccessory>();

  private readonly settings: Settings;

  constructor(
    public readonly log: Logging,
    config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.settings = this.readConfig(config as ResideoConnectConfig);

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
    };

    if (settings.readOnly) {
      this.log.warn('Read-only mode: the plugin will not send any command to the thermostat.');
    }

    return settings;
  }

  private async start(): Promise<void> {
    // stage 1, in this order (docs/ARCHITECTURE.md):
    //   auth/tokens      load the refresh token, or report NeedsReauth and stop
    //   api/client       GET /v1/accounts, then shadow + configuration + rooms
    //   accessories      build from what each device reports, never from a model table
    //   poll             every settings.pollIntervalSeconds
    // the stream and writes are stages 2 and 3; nothing here should assume them.
    this.log.info('Resideo Connect platform launched. No devices are configured yet.');
  }

  private stop(): void {
    // stage 2 adds the stream worker, which needs tearing down here.
  }
}
