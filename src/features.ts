/**
 * Which pieces of a device HomeKit actually sees, and how that is decided.
 *
 * Three inputs combine:
 *   1. What the device reports. A T10 Pro has no CO2 or air quality; an S1200 does.
 *      Reported presence is observed each poll, never hardcoded from a model.
 *   2. A tolerance window. A data point that blips in or out for a few minutes must
 *      not flicker an accessory in and out of HomeKit, so a change in presence only
 *      "takes" once it has held for the window (default one hour), in either
 *      direction. A newly present feature then arrives on by default; a vanished one
 *      is dropped.
 *   3. The user's per-device choices, from the settings UI.
 *
 * This module is pure - no HAP, no I/O - so the awkward parts (the tolerance state
 * machine, the mode rules) are unit tested rather than watched for in a live house.
 */

export type ThermostatMode = 'full' | 'control' | 'sensor';
export type OccupancyMode = 'occupancy' | 'both' | 'motion' | 'off';

// Presence-tracked features. The thermostat's own temperature, humidity and
// control are inherent and always present, so they are not tracked here; these are
// the ones that come and go with the hardware and its configuration.
export const THERMOSTAT_FEATURES = ['co2', 'airQuality', 'occupancy'] as const;
export const SENSOR_FEATURES = ['temperature', 'humidity', 'occupancy', 'battery'] as const;

export interface DeviceConfig {
  enabled?: boolean;         // default true
  mode?: ThermostatMode;     // thermostat only, default 'full'
  co2?: boolean;             // default true
  airQuality?: boolean;      // default true
  temperature?: boolean;     // default true (sensor, or thermostat sensor-mode)
  humidity?: boolean;        // default true
  battery?: boolean;         // default true
  occupancy?: OccupancyMode; // default 'occupancy'
}

// --- the tolerance tracker --------------------------------------------------

export interface FeatureState {
  present: boolean; // what the device reported at the last observation
  since: number;    // when `present` last changed (epoch ms)
  applied: boolean; // what HomeKit currently reflects
}

export type TrackerState = Record<string, Record<string, FeatureState>>;

export const DEFAULT_TOLERANCE_MS = 3_600_000; // one hour

/**
 * Fold one poll's observations into the tracked state.
 *
 * `observed` carries, for each device read this poll, every candidate feature with
 * whether its data was present. Devices not read are left untouched, so a failed
 * read never starts a removal clock. A feature's `applied` flag - what HomeKit
 * shows - flips to match its presence only once that presence has held for the
 * window. First sight of a feature is applied at once: the window governs changes
 * from an established baseline, not the baseline itself.
 */
export function reconcileFeatures(
  prior: TrackerState,
  observed: Record<string, Record<string, boolean>>,
  now: number,
  toleranceMs: number = DEFAULT_TOLERANCE_MS,
): { state: TrackerState; applied: Record<string, Set<string>> } {
  const state: TrackerState = JSON.parse(JSON.stringify(prior ?? {})) as TrackerState;
  const applied: Record<string, Set<string>> = {};

  for (const [key, features] of Object.entries(observed)) {
    const device = state[key] ?? (state[key] = {});
    const appliedSet = new Set<string>();
    applied[key] = appliedSet;

    for (const [feature, present] of Object.entries(features)) {
      let fs = device[feature];
      if (!fs) {
        fs = device[feature] = { present, since: now, applied: present };
      } else {
        if (fs.present !== present) {
          fs.present = present;
          fs.since = now;
        }
        if (fs.applied !== fs.present && now - fs.since >= toleranceMs) {
          fs.applied = fs.present;
        }
      }
      if (fs.applied) {
        appliedSet.add(feature);
      }
    }
  }

  return { state, applied };
}

// --- resolving a device to what should be built -----------------------------

export interface ThermostatPlan {
  enabled: boolean;
  mode: ThermostatMode;
  co2: boolean;
  airQuality: boolean;
  temperature: boolean; // only built in sensor mode
  humidity: boolean;    // only built in sensor mode
  occupancy: OccupancyMode;
}

export interface SensorPlan {
  enabled: boolean;
  temperature: boolean;
  humidity: boolean;
  battery: boolean;
  occupancy: OccupancyMode;
}

function featureOn(config: DeviceConfig | undefined, applied: Set<string>, key: keyof DeviceConfig): boolean {
  return applied.has(key) && config?.[key] !== false;
}

function occupancyMode(config: DeviceConfig | undefined, applied: Set<string>): OccupancyMode {
  if (!applied.has('occupancy')) {
    return 'off';
  }
  return config?.occupancy ?? 'occupancy';
}

export function planThermostat(applied: Set<string>, config: DeviceConfig | undefined): ThermostatPlan {
  const mode = config?.mode ?? 'full';
  const sensorsAllowed = mode !== 'control'; // control-only means the tile and nothing else
  return {
    enabled: config?.enabled !== false,
    mode,
    co2: sensorsAllowed && featureOn(config, applied, 'co2'),
    airQuality: sensorsAllowed && featureOn(config, applied, 'airQuality'),
    // Temperature and humidity are inherent to a thermostat, so they are not
    // presence-gated; they are toggleable only in sensor mode, where they stand on
    // their own. In full and control modes they live in the control tile.
    temperature: mode === 'sensor' && config?.temperature !== false,
    humidity: mode === 'sensor' && config?.humidity !== false,
    occupancy: sensorsAllowed ? occupancyMode(config, applied) : 'off',
  };
}

export function planSensor(applied: Set<string>, config: DeviceConfig | undefined): SensorPlan {
  return {
    enabled: config?.enabled !== false,
    temperature: featureOn(config, applied, 'temperature'),
    humidity: featureOn(config, applied, 'humidity'),
    battery: featureOn(config, applied, 'battery'),
    occupancy: occupancyMode(config, applied),
  };
}

/** Whether an occupancy mode builds each of the two sensor services. */
export function occupancyServices(mode: OccupancyMode): { occupancy: boolean; motion: boolean } {
  return {
    occupancy: mode === 'occupancy' || mode === 'both',
    motion: mode === 'motion' || mode === 'both',
  };
}
