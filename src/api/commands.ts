/**
 * Thermostat write commands, built and guarded.
 *
 * This plugin controls heating in people's houses, and the single most dangerous
 * fact about this API is that a command body missing its value fields is ACCEPTED,
 * with a default applied - a bare body to `systemSwitch` once turned a live
 * thermostat Off. So every builder here takes its values as required parameters,
 * and a runtime guard rejects any body with a missing, null or non-finite value
 * before it can reach the network. The compiler enforces the first; the guard
 * enforces the second, because types do not survive to runtime and a NaN from a bad
 * conversion would otherwise sail straight through.
 *
 * Builders produce only the value fields. The transport adds `ChannelId`, so a
 * value-less body is unrepresentable here: there is no builder that makes one.
 */

export type HoldStatus =
  | 'NoHold'
  | 'TemporaryHold'
  | 'PermanentHold'
  | 'HoldUntil'
  | 'VacationHold';

export type SystemSwitchValue = 'Heat' | 'Cool' | 'Auto' | 'Off' | 'EmergencyHeat';

export interface Command {
  command: string;
  body: Record<string, unknown>;
}

/** A command was built without a value it must carry. Never send it. */
export class CommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommandError';
  }
}

function guard(command: string, body: Record<string, unknown>, required: string[]): void {
  for (const key of required) {
    const value = body[key];
    if (value === undefined || value === null) {
      throw new CommandError(`${command}: refusing to send a body missing "${key}".`);
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new CommandError(`${command}: "${key}" is not a finite number.`);
    }
    if (typeof value === 'string' && value.length === 0) {
      throw new CommandError(`${command}: "${key}" is empty.`);
    }
  }
}

/**
 * A heat setpoint, in whole °F. The hold status rides with it - the API has no way
 * to change a setpoint without also stating a hold - so a setpoint write always
 * establishes one.
 */
export function heatSetpoint(valueF: number, status: HoldStatus): Command {
  const body = { SetpointStatus: status, SetpointValue: valueF };
  guard('heatSetpoint', body, ['SetpointStatus', 'SetpointValue']);
  return { command: 'heatSetpoint', body };
}

/** A cool setpoint, in whole °F. Same shape as heat. */
export function coolSetpoint(valueF: number, status: HoldStatus): Command {
  const body = { SetpointStatus: status, SetpointValue: valueF };
  guard('coolSetpoint', body, ['SetpointStatus', 'SetpointValue']);
  return { command: 'coolSetpoint', body };
}

/**
 * The user-set mode. Never EmergencyHeat: HomeKit has no representation for it, so
 * the plugin never writes it (though it reports an existing one as Heat). The value
 * should still be validated against the device's SystemSwitchCapabilities by the
 * caller before it reaches here.
 */
export function systemSwitch(value: SystemSwitchValue): Command {
  const body = { SystemSwitchValue: value };
  guard('systemSwitch', body, ['SystemSwitchValue']);
  return { command: 'systemSwitch', body };
}
