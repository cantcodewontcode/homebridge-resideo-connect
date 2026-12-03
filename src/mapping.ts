// Pure conversions between what Resideo reports and what HomeKit characteristics
// expect. No HAP import on purpose: these are the functions most likely to be
// wrong, and keeping them free of homebridge makes them testable with node:test
// and no fixtures. The numeric values below are HAP's own and are stable.

import type { AccessoryValue, Measurement } from './api/types';

export const CurrentHeatingCoolingState = { OFF: 0, HEAT: 1, COOL: 2 } as const;
export const TargetHeatingCoolingState = { OFF: 0, HEAT: 1, COOL: 2, AUTO: 3 } as const;
export const AirQuality = {
  UNKNOWN: 0, EXCELLENT: 1, GOOD: 2, FAIR: 3, INFERIOR: 4, POOR: 5,
} as const;

// --- temperature ------------------------------------------------------------
// Everything on the wire is Fahrenheit whatever the display shows. HomeKit is
// always Celsius internally.

export function fahrenheitToCelsius(f: number): number {
  return (f - 32) / 1.8;
}

export function celsiusToFahrenheit(c: number): number {
  return c * 1.8 + 32;
}

/**
 * The whole degree Fahrenheit to actually send for a Celsius setpoint.
 *
 * The device takes integers, so a HomeKit value of 21.5 C becomes 71 F and the
 * characteristic will settle back at 21.67 C. That is the hardware's real
 * granularity, not an error to smooth over.
 */
export function setpointToWholeFahrenheit(celsius: number): number {
  return Math.round(celsiusToFahrenheit(celsius));
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

// --- modes ------------------------------------------------------------------

/** What the equipment is doing right now, from OperationStatus.Mode. */
export function currentStateFromOperationMode(mode: string | undefined): number {
  switch (mode) {
    case 'Heat':
      return CurrentHeatingCoolingState.HEAT;
    case 'Cool':
      return CurrentHeatingCoolingState.COOL;
    default:
      // EquipmentOff, and anything unrecognized. Reporting OFF for an unknown
      // mode is honest: we know it is not heating or cooling in a way we parse.
      return CurrentHeatingCoolingState.OFF;
  }
}

/**
 * The user-set mode, from SystemSwitch.
 *
 * EmergencyHeat reports as HEAT because HomeKit has exactly four values and none
 * of them is emergency heat. It is never written back - see
 * systemSwitchFromTargetState.
 */
export function targetStateFromSystemSwitch(systemSwitch: string | undefined): number {
  switch (systemSwitch) {
    case 'Heat':
    case 'EmergencyHeat':
      return TargetHeatingCoolingState.HEAT;
    case 'Cool':
      return TargetHeatingCoolingState.COOL;
    case 'Auto':
      return TargetHeatingCoolingState.AUTO;
    default:
      return TargetHeatingCoolingState.OFF;
  }
}

/**
 * What to write for a HomeKit mode change. Always plain Heat, never
 * EmergencyHeat: leaving emergency heat is a deliberate act, and HomeKit asking
 * for "heat" is not that act. Returning to it is done in the Resideo Connect app.
 */
export function systemSwitchFromTargetState(state: number): string {
  switch (state) {
    case TargetHeatingCoolingState.HEAT:
      return 'Heat';
    case TargetHeatingCoolingState.COOL:
      return 'Cool';
    case TargetHeatingCoolingState.AUTO:
      return 'Auto';
    default:
      return 'Off';
  }
}

// --- air quality ------------------------------------------------------------

/**
 * Resideo's own rating string to HomeKit's five levels.
 *
 * Mapped from the string rather than by rebanding the raw number, because
 * Honeywell's published tables have arithmetic gaps - the CO2 table jumps from
 * "2000 to 2099" straight to "> 3000" - and reimplementing them would encode
 * their typos. The manual uses two different vocabularies in one page, so both
 * are accepted.
 */
export function airQualityFromRating(rating: string | undefined): number {
  switch (normalizeRating(rating)) {
    case 'verygood':
    case 'great':
      return AirQuality.EXCELLENT;
    case 'good':
      return AirQuality.GOOD;
    case 'medium':
    case 'fair':
      return AirQuality.FAIR;
    case 'bad':
    case 'poor':
      return AirQuality.INFERIOR;
    case 'verybad':
    case 'verypoor':
      return AirQuality.POOR;
    default:
      return AirQuality.UNKNOWN;
  }
}

function normalizeRating(rating: string | undefined): string {
  return (rating ?? '').toLowerCase().replace(/[^a-z]/g, '');
}

// --- measurements -----------------------------------------------------------

/**
 * A measurement's value, or undefined if there is nothing honest to publish.
 *
 * Displayed: false means the installer switched air-quality monitoring off, which
 * the ElitePRO manual describes for homes where materials trigger constant false
 * alerts. Overriding that would be presumptuous, so no value means no service.
 */
export function measurementValue(measurement: Measurement | undefined): number | undefined {
  if (!measurement || measurement.Displayed === false) {
    return undefined;
  }
  return typeof measurement.Measurement === 'number' ? measurement.Measurement : undefined;
}

export function carbonDioxideDetected(ppm: number, abnormalAbove: number): boolean {
  return ppm >= abnormalAbove;
}

/**
 * Low battery from BatteryStatus.
 *
 * This is a STATUS STRING, not a percentage, so there is no BatteryLevel to
 * publish and inventing one would be worse than omitting it. Absent entirely
 * means mains powered - only the wireless sensors report it.
 */
export function isLowBattery(status: string | undefined): boolean {
  if (status === undefined) {
    return false;
  }
  return status.toLowerCase() !== 'ok';
}

export function hasBattery(value: AccessoryValue | undefined): boolean {
  return typeof value?.BatteryStatus === 'string';
}

// --- capability-driven bounds ------------------------------------------------

/**
 * Which TargetHeatingCoolingState values HomeKit should offer, from the device's
 * own SystemSwitchCapabilities.
 *
 * EmergencyHeat collapses onto HEAT, so a device advertising both yields one HEAT
 * and not a duplicate. OFF is always included: every thermostat can be off, and a
 * characteristic with no valid values is worse than a permissive one.
 */
export function validTargetStates(capabilities: string[] | undefined): number[] {
  if (!capabilities || capabilities.length === 0) {
    // Nothing advertised. Offer the four HomeKit knows rather than guessing narrow.
    return [
      TargetHeatingCoolingState.OFF,
      TargetHeatingCoolingState.HEAT,
      TargetHeatingCoolingState.COOL,
      TargetHeatingCoolingState.AUTO,
    ];
  }

  const states = new Set<number>([TargetHeatingCoolingState.OFF]);
  for (const capability of capabilities) {
    switch (capability) {
      case 'Heat':
      case 'EmergencyHeat':
        states.add(TargetHeatingCoolingState.HEAT);
        break;
      case 'Cool':
        states.add(TargetHeatingCoolingState.COOL);
        break;
      case 'Auto':
        states.add(TargetHeatingCoolingState.AUTO);
        break;
      default:
        // An unrecognized capability is not invented into a HomeKit value.
        break;
    }
  }
  return [...states].sort((a, b) => a - b);
}

/**
 * Which setpoint HomeKit's single TargetTemperature should show, in Celsius.
 *
 * In Auto neither one is "the" target - HomeKit uses the two threshold
 * characteristics instead - so this returns undefined and the caller leaves
 * TargetTemperature alone rather than picking a side.
 */
export function targetTemperatureCelsius(
  targetState: number,
  heatSetpointF: number | undefined,
  coolSetpointF: number | undefined,
): number | undefined {
  if (targetState === TargetHeatingCoolingState.HEAT && typeof heatSetpointF === 'number') {
    return fahrenheitToCelsius(heatSetpointF);
  }
  if (targetState === TargetHeatingCoolingState.COOL && typeof coolSetpointF === 'number') {
    return fahrenheitToCelsius(coolSetpointF);
  }
  if (targetState === TargetHeatingCoolingState.OFF) {
    // Off still needs a plausible value for the characteristic. Heat is the more
    // useful of the two to show, and in a northern winter it is the live one.
    if (typeof heatSetpointF === 'number') {
      return fahrenheitToCelsius(heatSetpointF);
    }
    if (typeof coolSetpointF === 'number') {
      return fahrenheitToCelsius(coolSetpointF);
    }
  }
  return undefined;
}

/**
 * Keep an Auto pair the right way round.
 *
 * The device requires heat <= cool - deadband, and HomeKit lets a user drag the
 * two thresholds past each other. Sending an inverted pair is rejected, or worse
 * accepted, so the pair is corrected before it is ever sent.
 */
export function respectDeadband(
  heatF: number,
  coolF: number,
  deadbandF: number,
  moved: 'heat' | 'cool',
): { heatF: number; coolF: number } {
  const gap = Math.max(deadbandF, 0);
  if (coolF - heatF >= gap) {
    return { heatF, coolF };
  }
  // Push the one the user did NOT just move, so their own change survives.
  return moved === 'heat'
    ? { heatF, coolF: heatF + gap }
    : { heatF: coolF - gap, coolF };
}
