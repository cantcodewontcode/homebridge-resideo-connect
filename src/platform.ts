import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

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
import {
  type DeviceConfig,
  DEFAULT_TOLERANCE_MS,
  planSensor,
  planThermostat,
  reconcileFeatures,
  type TrackerState,
} from './features';
import { airQualityFromRating, hasBattery, measurementValue } from './mapping';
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
  UNAVAILABLE_ESCALATE_AFTER,
  WRITE_READBACK_MS,
} from './settings';
import { CAPTURE_FILENAME, FEATURES_FILENAME, INVENTORY_FILENAME } from './constants';
import { redact } from './redact';

export interface ResideoConnectConfig extends PlatformConfig {
  pollIntervalSeconds?: number;
  co2AbnormalPpm?: number;
  // the push stream is on by default; the poll stays underneath it as a floor.
  // a toggle only because a stream that misbehaves should be switchable off
  // without losing the plugin.
  disableStream?: boolean;
  // how long a feature's presence must hold before it is added to or removed from
  // HomeKit, so a brief blip never flickers an accessory.
  featureToleranceMinutes?: number;
  // per-device choices, written by the custom settings UI. keyed by MAC
  // (thermostats) or serial (sensors).
  devices?: Record<string, DeviceConfig>;
  // legacy keys, migrated into `devices` on load.
  hiddenDevices?: string[];
  sensorOnlyThermostats?: string[];
  // the API host has moved twice. overridable so a move is a config change,
  // not a release.
  baseUrl?: string;
}

export interface Settings {
  pollIntervalSeconds: number;
  co2AbnormalPpm: number;
  useStream: boolean;
  toleranceMs: number;
  devices: Record<string, DeviceConfig>;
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

  // Consecutive polls that came back 503. A lone blip stays quiet; a run of them
  // escalates to a warning once. Reset to 0 by any fully successful poll.
  private unavailableStreak = 0;

  // The devices from the last discovery, keyed by MAC. The stream reads this to
  // know which locations to subscribe to and which devices to activate, and to
  // resolve a pushed DeviceId back to a device to re-read.
  private devices = new Map<string, DiscoveredDevice>();
  // Guards against overlapping reads: a stream burst and the floor poll can land
  // together, and two reads of one device at once gain nothing.
  private syncing = false;

  // Accumulated during a poll and written to disk for the settings UI, which has
  // no safe way to discover devices itself (a second API client would rotate the
  // shared token out from under the running plugin).
  private manifestThermostats: ManifestEntry[] = [];
  private manifestSensors: ManifestEntry[] = [];

  // Raw payloads from the last poll, redacted and written to disk for the "copy a
  // diagnostic" button. Accumulated per device, reset each poll.
  private capture: Array<Record<string, unknown>> = [];

  // Per-device-feature presence over time, for the tolerance window. Loaded from
  // disk on start and written back after each poll, so a restart does not reset
  // the clocks that decide when a feature appears or disappears.
  private featureState: TrackerState = {};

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

    const toleranceMinutes = typeof config.featureToleranceMinutes === 'number' && config.featureToleranceMinutes >= 0
      ? config.featureToleranceMinutes
      : DEFAULT_TOLERANCE_MS / 60_000;

    const settings: Settings = {
      pollIntervalSeconds,
      co2AbnormalPpm: config.co2AbnormalPpm ?? CO2_ABNORMAL_PPM_DEFAULT,
      useStream: config.disableStream !== true,
      toleranceMs: toleranceMinutes * 60_000,
      devices: this.readDeviceConfig(config),
      baseUrl: config.baseUrl?.trim() || undefined,
    };

    if (settings.baseUrl) {
      this.log.warn(`Using a custom API base URL: ${settings.baseUrl}`);
    }
    return settings;
  }

  /**
   * The per-device config, with the old coarse keys migrated in. `devices` wins
   * where both are set, so a migration never overrides a newer choice.
   */
  private readDeviceConfig(config: ResideoConnectConfig): Record<string, DeviceConfig> {
    const devices: Record<string, DeviceConfig> = {};

    for (const key of normalizeKeys(config.hiddenDevices)) {
      (devices[key] ??= {}).enabled = false;
    }
    for (const key of normalizeKeys(config.sensorOnlyThermostats)) {
      (devices[key] ??= {}).mode = 'sensor';
    }

    const explicit = config.devices;
    if (explicit && typeof explicit === 'object') {
      for (const [rawKey, value] of Object.entries(explicit)) {
        if (value && typeof value === 'object') {
          const key = normalizeKeys([rawKey])[0] ?? rawKey;
          devices[key] = { ...devices[key], ...value };
        }
      }
    }
    return devices;
  }

  private async start(): Promise<void> {
    if (!this.tokens.authorized) {
      this.log.warn('Not signed in to Resideo Connect. Open this plugin\'s settings to sign in.');
      return;
    }

    this.loadFeatureState();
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
   * Send write commands for one thermostat, then read the state back. The read-back
   * matters because a 202 is only an acknowledgement; the stream usually confirms a
   * real change sooner with a push, and this covers the rest.
   */
  async writeThermostat(mac: string, commands: Command[]): Promise<void> {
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

    this.manifestThermostats = [];
    this.manifestSensors = [];
    this.capture = [];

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
      this.unavailableStreak = 0;
      this.saveFeatureState();
      this.writeManifest();
      this.writeCapture();
      this.prune(seen);
    }
  }

  private loadFeatureState(): void {
    try {
      const raw = readFileSync(join(this.api.user.storagePath(), FEATURES_FILENAME), 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object') {
        this.featureState = parsed as TrackerState;
      }
    } catch {
      // First run, or an unreadable file: start from an empty baseline.
    }
  }

  private saveFeatureState(): void {
    const path = join(this.api.user.storagePath(), FEATURES_FILENAME);
    try {
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.featureState), 'utf8');
      renameSync(tmp, path);
    } catch (error) {
      this.log.debug?.(`Could not save feature state: ${(error as Error).message}`);
    }
  }

  /** Save the discovered inventory for the settings UI to read. Atomic write. */
  private writeManifest(): void {
    const payload = JSON.stringify({
      updatedAt: new Date().toISOString(),
      thermostats: this.manifestThermostats,
      sensors: this.manifestSensors,
    });
    const path = join(this.api.user.storagePath(), INVENTORY_FILENAME);
    try {
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, payload, 'utf8');
      renameSync(tmp, path);
    } catch (error) {
      this.log.debug?.(`Could not write the device list for the UI: ${(error as Error).message}`);
    }
  }

  // The last poll's raw payloads, redacted, for the "copy a diagnostic" button.
  // Redacted before it touches disk, so no raw serials or names are stored.
  private writeCapture(): void {
    const payload = JSON.stringify(
      redact({ updatedAt: new Date().toISOString(), devices: this.capture }),
      null,
      2,
    );
    const path = join(this.api.user.storagePath(), CAPTURE_FILENAME);
    try {
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, payload, 'utf8');
      renameSync(tmp, path);
    } catch (error) {
      this.log.debug?.(`Could not write the diagnostic snapshot: ${(error as Error).message}`);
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

    // Keep the raw payloads for the redacted diagnostic snapshot.
    this.capture.push({ mac: device.mac, name: device.name, shadow, configuration, rooms });

    // The thermostat's own sensor lives in the room InbuiltSensorState names,
    // which is 0 on everything seen so far but is not assumed to be.
    const inbuiltRoomId = shadow.InbuiltSensorState?.RoomId ?? 0;
    const ownRoom = (rooms.Rooms ?? []).find((room) => room.Id === inbuiltRoomId);
    const online = shadow.Online !== false;

    // Observe which features this device reports, then fold that into the tolerance
    // tracker. `applied` is what has held long enough to actually show in HomeKit.
    const observed: Record<string, Record<string, boolean>> = {
      [device.mac]: observeThermostat(shadow, ownRoom),
    };
    const sensors: { room: Room; sensor: RoomAccessory; serial: string }[] = [];
    for (const room of rooms.Rooms ?? []) {
      if (room.Id === inbuiltRoomId) {
        continue; // that one is the thermostat itself, not a separate accessory
      }
      for (const sensor of room.Accessories ?? []) {
        const serial = sensor.AccessoryAttribute?.SerialNumber;
        if (serial) {
          observed[serial] = observeSensor(sensor);
          sensors.push({ room, sensor, serial });
        }
      }
    }

    const { state, applied } = reconcileFeatures(this.featureState, observed, Date.now(), this.settings.toleranceMs);
    this.featureState = state;

    const uuids: string[] = [];
    const thermostatUuid = this.syncThermostat(
      device, shadow, configuration, ownRoom, applied[device.mac] ?? new Set(),
    );
    if (thermostatUuid) {
      uuids.push(thermostatUuid);
    }
    for (const { room, sensor, serial } of sensors) {
      const uuid = this.syncSensor(room, sensor, serial, online, applied[serial] ?? new Set());
      if (uuid) {
        uuids.push(uuid);
      }
    }
    return uuids;
  }

  private syncThermostat(
    device: DiscoveredDevice,
    shadow: ThermostatShadow,
    configuration: ThermostatConfiguration,
    ownRoom: Room | undefined,
    available: Set<string>,
  ): string | undefined {
    const plan = planThermostat(available, this.settings.devices[device.mac]);

    // Record it for the UI before the enabled check, so a hidden device can still
    // be turned back on there. The UI shows only the pieces that are available.
    this.manifestThermostats.push({ key: device.mac, name: device.name, kind: 'thermostat', features: [...available] });

    if (!plan.enabled) {
      return undefined; // hidden: not built, and pruned if it was there before
    }

    const snapshot = { device, shadow, configuration, ownRoom, plan };
    const uuid = this.uuidFor(device.mac);
    const existing = this.handlers.get(uuid);

    if (existing instanceof ThermostatAccessory) {
      this.buildAndPersist(uuid, () => existing.update(snapshot));
      return uuid;
    }

    const accessory = this.adopt(uuid, device.name, { mac: device.mac });
    this.buildAndPersist(uuid, () => {
      this.handlers.set(uuid, new ThermostatAccessory(this, accessory, snapshot));
    });
    return uuid;
  }

  private syncSensor(
    room: Room,
    sensor: RoomAccessory,
    serial: string,
    online: boolean,
    available: Set<string>,
  ): string | undefined {
    const plan = planSensor(available, this.settings.devices[serial]);
    const name = room.Name ?? sensor.AccessoryAttribute?.Name ?? 'Room Sensor';
    this.manifestSensors.push({ key: serial, name, kind: 'sensor', features: [...available] });

    // Hidden, or every piece turned off: nothing to build, and prune removes it.
    if (!plan.enabled || !(plan.temperature || plan.humidity || plan.battery || plan.occupancy !== 'off')) {
      return undefined;
    }

    const uuid = this.uuidFor(serial);
    const snapshot = { room, sensor, online, plan };
    const existing = this.handlers.get(uuid);

    if (existing instanceof RoomSensorAccessory) {
      this.buildAndPersist(uuid, () => existing.update(snapshot));
      return uuid;
    }

    // The name is the room's, not the sensor's own: the Resideo app labels a sensor
    // by its room, and the two can differ when a sensor keeps the name it was first
    // paired under while the room is renamed around it.
    const accessory = this.adopt(uuid, name, { serial });
    this.buildAndPersist(uuid, () => {
      this.handlers.set(uuid, new RoomSensorAccessory(this, accessory, snapshot));
    });
    return uuid;
  }

  /**
   * Run a build or update that may add or drop services, and write the accessory
   * back to Homebridge's cache when its service set changed.
   *
   * A handler adds services (the thermostat's CO2 and air-quality sensors, a room
   * sensor's tiles) in its constructor and in update(), which run AFTER adopt() has
   * already registered or persisted the accessory. Without this, those services
   * live only in memory: they never reach cachedAccessories, so a restart loses
   * them and HomeKit never sees them. The thermostat's air sensors did exactly that.
   */
  private buildAndPersist(uuid: string, build: () => void): void {
    const accessory = this.restored.get(uuid);
    const before = serviceSignature(accessory);
    build();
    const after = this.restored.get(uuid);
    if (after && serviceSignature(after) !== before) {
      this.api.updatePlatformAccessories([after]);
    }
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
      // One 503 is almost always a transient blip. Keep it quiet; only warn, once,
      // when they pile up - a persistent 503 is the "it may have moved" signal.
      this.unavailableStreak += 1;
      this.log.debug?.(`${where}${error.message}`);
      if (this.unavailableStreak === UNAVAILABLE_ESCALATE_AFTER) {
        this.log.warn(
          'Resideo has returned 503 for several polls in a row. It may be down, or the '
          + 'API may have moved.',
        );
      }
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

interface ManifestEntry {
  key: string;
  name: string;
  kind: 'thermostat' | 'sensor';
  features: string[];
}

/** A stable fingerprint of an accessory's services, to detect add/drop/swap. */
function serviceSignature(accessory: PlatformAccessory | undefined): string {
  if (!accessory) {
    return '';
  }
  return accessory.services
    .map((service) => `${service.UUID}/${service.subtype ?? ''}`)
    .sort()
    .join(',');
}

/** Which of the thermostat's presence-tracked features carry data this poll. */
function observeThermostat(shadow: ThermostatShadow, ownRoom: Room | undefined): Record<string, boolean> {
  const value = ownRoom?.Accessories?.[0]?.AccessoryValue;
  const rating = airQualityFromRating(shadow.IndoorAirQuality?.TotalIndoorAirQuality?.Quality);
  const voc = measurementValue(value?.TotalVolatileOrganicCompounds);
  return {
    co2: measurementValue(value?.CarbonDioxide) !== undefined,
    airQuality: rating !== 0 || voc !== undefined,
    occupancy: typeof value?.OccupancyDet === 'boolean',
  };
}

/** Which of a room sensor's presence-tracked features carry data this poll. */
function observeSensor(sensor: RoomAccessory): Record<string, boolean> {
  const value = sensor.AccessoryValue;
  const temp = value?.IndoorTemperature ?? value?.TemperatureActual;
  return {
    temperature: typeof temp === 'number',
    humidity: typeof value?.IndoorHumidity === 'number',
    occupancy: typeof value?.OccupancyDet === 'boolean',
    battery: hasBattery(value),
  };
}

/** The MAC as discovery stores it: upper-case hex, no separators. */
function normalizeMac(id: string): string {
  return id.toUpperCase().replace(/[^0-9A-F]/g, '');
}

/** Config keys may be MACs (which discovery upper-cases) or sensor serials. */
function normalizeKeys(keys: string[] | undefined): string[] {
  if (!Array.isArray(keys)) {
    return [];
  }
  return keys
    .filter((key): key is string => typeof key === 'string' && key.length > 0)
    .map((key) => (/^[0-9a-fA-F]+$/.test(key) ? key.toUpperCase() : key));
}
