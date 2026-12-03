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
import type { Command } from './api/commands';
import { StreamClient } from './api/stream';
import type {
  DiscoveredDevice,
  Room,
  RoomAccessory,
  ThermostatConfiguration,
  ThermostatShadow,
} from './api/types';
import { RoomSensorAccessory } from './accessories/roomSensor';
import { ThermostatAccessory } from './accessories/thermostat';
import { TokenStore } from './auth/store';
import { NeedsReauthError, TokenManager } from './auth/tokens';
import {
  CO2_ABNORMAL_PPM_DEFAULT,
  PLATFORM_NAME,
  PLUGIN_NAME,
  POLL_FLOOR_SECONDS,
  WRITE_READBACK_MS,
} from './settings';

export interface ResideoConnectConfig extends PlatformConfig {
  // block every write. on while developing against a live house.
  readOnly?: boolean;
  pollIntervalSeconds?: number;
  co2AbnormalPpm?: number;
  exposeMotion?: boolean;
  // the push stream is on by default; the poll stays underneath it as a floor.
  // a toggle only because a stream that misbehaves should be switchable off
  // without losing the plugin.
  disableStream?: boolean;
  // the API host has moved twice. overridable so a move is a config change,
  // not a release.
  baseUrl?: string;
}

export interface Settings {
  readOnly: boolean;
  pollIntervalSeconds: number;
  co2AbnormalPpm: number;
  exposeMotion: boolean;
  useStream: boolean;
  baseUrl?: string;
}

type Handler = ThermostatAccessory | RoomSensorAccessory;

export class ResideoConnectPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;
  public readonly settings: Settings;

  // accessories homebridge restores from its cache, keyed by UUID. populated by
  // configureAccessory() before didFinishLaunching fires.
  private readonly restored = new Map<string, PlatformAccessory>();
  private readonly handlers = new Map<string, Handler>();

  private readonly tokens: TokenManager;
  private readonly client: ResideoClient;

  private pollTimer?: NodeJS.Timeout;
  private stream?: StreamClient;

  // The devices from the last discovery, keyed by MAC. The stream reads this to
  // know which locations to subscribe to and which devices to activate, and to
  // resolve a pushed DeviceId back to a device to re-read.
  private devices = new Map<string, DiscoveredDevice>();
  // Guards against overlapping reads: a stream burst and the floor poll can land
  // together, and two reads of one device at once gain nothing.
  private syncing = false;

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
      useStream: config.disableStream !== true,
      baseUrl: config.baseUrl?.trim() || undefined,
    };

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

    if (this.settings.readOnly) {
      this.log.info('Read-only mode is on.');
    }
    await this.poll();
    // The poll stays on as a floor even with the stream running: a stream can fail
    // silently (a rejected subscribe looks healthy), and the floor guarantees data
    // is never more stale than one interval no matter what the stream does.
    this.pollTimer = setInterval(() => {
      void this.poll();
    }, this.settings.pollIntervalSeconds * 1000);
    this.pollTimer.unref();

    if (this.settings.useStream) {
      this.startStream();
    }
  }

  private startStream(): void {
    if (this.stream) {
      return;
    }
    this.stream = new StreamClient(
      {
        // distinct, non-empty location ids from the devices we know about
        locations: () => [
          ...new Set([...this.devices.values()].map((d) => d.locationId).filter(Boolean)),
        ],
        negotiate: () => this.client.signalrNegotiate(),
        // on every (re)connect, re-read everything: the stream only says a change
        // happened, never what it was, so the baseline comes from REST.
        resync: () => this.poll(),
        activate: () => this.activateFeed(),
        onChange: (deviceId) => {
          void this.onStreamChange(deviceId);
        },
        onHealth: (up, detail) => {
          if (up) {
            this.log.info(`Live updates on (${detail}).`);
          } else {
            this.log.debug?.(`Live updates interrupted: ${detail}.`);
          }
        },
      },
      this.log,
    );
    this.stream.start();
  }

  /** Reading /priority per device is what actually starts the values feed. */
  private async activateFeed(): Promise<void> {
    for (const device of this.devices.values()) {
      try {
        await this.client.priority(device.mac);
      } catch (error) {
        this.log.debug?.(`Priority read failed for ${device.name}: ${(error as Error).message}`);
      }
    }
  }

  /** A push arrived. Re-read the named device, or everything if it is unknown. */
  private async onStreamChange(deviceId: string | undefined): Promise<void> {
    const device = deviceId ? this.devices.get(normalizeMac(deviceId)) : undefined;
    if (!device) {
      await this.poll();
      return;
    }
    await this.refreshDevice(device);
  }

  /** Re-read one device, updating its accessories. Serialised against other reads. */
  private async refreshDevice(device: DiscoveredDevice): Promise<void> {
    if (this.syncing) {
      return; // a read is already running; it will carry the change
    }
    this.syncing = true;
    try {
      await this.syncDevice(device);
    } catch (error) {
      this.reportPollError(error, device.name);
    } finally {
      this.syncing = false;
    }
  }

  /**
   * Send write commands for one thermostat, then read the state back.
   *
   * Read-only is enforced here as a backstop as well as at the characteristic, so
   * no path can write while it is on. The read-back matters because a 202 is only
   * an acknowledgement; the stream usually confirms a real change sooner with a
   * push, and this covers the rest.
   */
  async writeThermostat(mac: string, commands: Command[]): Promise<void> {
    if (this.settings.readOnly) {
      throw new Error('Read-only mode is on.');
    }
    for (const command of commands) {
      await this.client.put(mac, command.command, command.body);
    }
    const device = this.devices.get(mac);
    if (device) {
      setTimeout(() => {
        void this.refreshDevice(device);
      }, WRITE_READBACK_MS).unref?.();
    }
  }

  /** Ask for a device re-read soon, e.g. to revert HomeKit after a failed write. */
  requestRefresh(mac: string): void {
    const device = this.devices.get(mac);
    if (device) {
      void this.refreshDevice(device);
    }
  }

  private async poll(): Promise<void> {
    let devices: DiscoveredDevice[];
    try {
      devices = await this.client.discover();
    } catch (error) {
      this.reportPollError(error);
      return;
    }

    if (devices.length === 0) {
      this.log.warn('No thermostats found on this Resideo Connect account.');
      return;
    }

    // Refresh the map the stream reads for its subscriptions and activations.
    this.devices = new Map(devices.map((device) => [device.mac, device]));

    const seen = new Set<string>();
    // A partial failure must not look like a device going away, so pruning only
    // happens when every device was read successfully.
    let complete = true;

    for (const device of devices) {
      try {
        for (const uuid of await this.syncDevice(device)) {
          seen.add(uuid);
        }
      } catch (error) {
        complete = false;
        this.reportPollError(error, device.name);
      }
    }

    if (complete) {
      this.prune(seen);
    }
  }

  /**
   * One device, one set of reads.
   *
   * The thermostat and its room sensors come out of the SAME shadow and rooms
   * payloads. Fetching them per-accessory would double the request count against
   * an API whose rate limits are unpublished, for no new information.
   */
  private async syncDevice(device: DiscoveredDevice): Promise<string[]> {
    const [shadow, configuration, rooms] = await Promise.all([
      this.client.shadow(device.mac),
      this.client.configuration(device.mac),
      this.client.rooms(device.mac),
    ]);

    // The thermostat's own sensor lives in the room InbuiltSensorState names,
    // which is 0 on everything seen so far but is not assumed to be.
    const inbuiltRoomId = shadow.InbuiltSensorState?.RoomId ?? 0;
    const ownRoom = (rooms.Rooms ?? []).find((room) => room.Id === inbuiltRoomId);
    const online = shadow.Online !== false;

    const uuids: string[] = [this.syncThermostat(device, shadow, configuration, ownRoom)];
    for (const room of rooms.Rooms ?? []) {
      if (room.Id === inbuiltRoomId) {
        // that one is the thermostat itself, and it is not a separate accessory
        continue;
      }
      for (const sensor of room.Accessories ?? []) {
        const uuid = this.syncSensor(room, sensor, online);
        if (uuid) {
          uuids.push(uuid);
        }
      }
    }
    return uuids;
  }

  private syncThermostat(
    device: DiscoveredDevice,
    shadow: ThermostatShadow,
    configuration: ThermostatConfiguration,
    ownRoom: Room | undefined,
  ): string {
    const snapshot = { device, shadow, configuration, ownRoom };
    const uuid = this.uuidFor(device.mac);
    const existing = this.handlers.get(uuid);

    if (existing instanceof ThermostatAccessory) {
      existing.update(snapshot);
      return uuid;
    }

    const accessory = this.adopt(uuid, device.name, { mac: device.mac });
    this.handlers.set(uuid, new ThermostatAccessory(this, accessory, snapshot));
    return uuid;
  }

  private syncSensor(room: Room, sensor: RoomAccessory, online: boolean): string | undefined {
    const serial = sensor.AccessoryAttribute?.SerialNumber;
    if (!serial) {
      // Without a stable key we would have to fall back to a room id, which is
      // exactly the thing that scrambles on a re-pair. Skip it instead.
      return undefined;
    }

    const uuid = this.uuidFor(serial);
    const snapshot = { room, sensor, online };
    const existing = this.handlers.get(uuid);

    if (existing instanceof RoomSensorAccessory) {
      existing.update(snapshot);
      return uuid;
    }

    // The room name, not the sensor's own name. The Resideo app labels a sensor by
    // the room it is in, and the two can differ: a sensor first paired elsewhere
    // keeps its old AccessoryAttribute.Name while the room is renamed around it.
    // (Observed: a sensor still named "Fairhaven" in a room the app calls "Adam
    // Bedroom".) Room names also drift over time, so the room name is the live,
    // authoritative label to match.
    const name = room.Name ?? sensor.AccessoryAttribute?.Name ?? 'Room Sensor';
    const accessory = this.adopt(uuid, name, { serial });
    this.handlers.set(uuid, new RoomSensorAccessory(this, accessory, snapshot));
    return uuid;
  }

  /** Restore from homebridge's cache if it is there, otherwise register a new one. */
  private adopt(uuid: string, name: string, context: Record<string, string>): PlatformAccessory {
    const cached = this.restored.get(uuid);
    if (cached) {
      cached.context = { ...cached.context, ...context };
      if (cached.displayName !== name) {
        // The room was renamed on the account. Follow it so our record and the
        // Homebridge UI stay truthful, and so a fresh HomeKit pairing gets the
        // current name. Apple Home itself only accepts an accessory name once, at
        // pairing, and ignores later changes - a tile already in a home keeps its
        // name until the user changes it there. That is fine; this is not trying to
        // reach into HomeKit, only to keep our own name honest.
        this.log.info(`Renaming ${cached.displayName} to ${name}.`);
        cached.displayName = name;
      }
      this.api.updatePlatformAccessories([cached]);
      return cached;
    }

    const accessory = new this.api.platformAccessory(name, uuid);
    accessory.context = context;
    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    this.restored.set(uuid, accessory);
    this.log.info(`Added ${name}.`);
    return accessory;
  }

  private prune(seen: Set<string>): void {
    for (const [uuid, accessory] of this.restored) {
      if (seen.has(uuid)) {
        continue;
      }
      this.log.info(`Removing ${accessory.displayName}, which is no longer on the account.`);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.restored.delete(uuid);
      this.handlers.delete(uuid);
    }
  }

  private uuidFor(key: string): string {
    return this.api.hap.uuid.generate(`${PLUGIN_NAME}:${key}`);
  }

  private reportPollError(error: unknown, context?: string): void {
    const where = context ? `${context}: ` : '';
    if (error instanceof NeedsReauthError) {
      this.log.error(`${where}${error.message}`);
      this.stop();
      return;
    }
    if (error instanceof ServiceUnavailableError) {
      this.log.warn(`${where}${error.message}`);
      return;
    }
    this.log.error(`${where}${(error as Error).message}`);
  }

  private stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.stream?.stop();
    this.stream = undefined;
  }
}

/** The MAC as discovery stores it: upper-case hex, no separators. */
function normalizeMac(id: string): string {
  return id.toUpperCase().replace(/[^0-9A-F]/g, '');
}
