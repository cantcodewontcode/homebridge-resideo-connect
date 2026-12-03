import type { PlatformAccessory, Service } from 'homebridge';

import type {
  DiscoveredDevice,
  Room,
  ThermostatConfiguration,
  ThermostatShadow,
} from '../api/types';
import {
  airQualityFromRating,
  carbonDioxideDetected,
  clamp,
  currentStateFromOperationMode,
  fahrenheitToCelsius,
  measurementValue,
  respectDeadband,
  setpointToWholeFahrenheit,
  systemSwitchFromTargetState,
  TargetHeatingCoolingState,
  targetStateFromSystemSwitch,
  targetTemperatureCelsius,
  validTargetStates,
} from '../mapping';
import {
  type Command,
  coolSetpoint,
  heatSetpoint,
  type SystemSwitchValue,
  systemSwitch,
} from '../api/commands';
import { occupancyServices, type ThermostatPlan } from '../features';
import type { ResideoConnectPlatform } from '../platform';
import { WRITE_DEBOUNCE_MS, WRITE_HOLD } from '../settings';

export interface ThermostatSnapshot {
  device: DiscoveredDevice;
  shadow: ThermostatShadow;
  configuration: ThermostatConfiguration;
  /** The room the thermostat's own built-in sensor reports in, if we found it. */
  ownRoom?: Room;
  /** mode and which sensor extras to expose, from presence tolerance and config. */
  plan: ThermostatPlan;
}

// HomeKit's own default bounds, used when the device advertises none.
const FALLBACK_MIN_C = 10;
const FALLBACK_MAX_C = 38;

/**
 * One accessory per thermostat, carrying its sensors as additional services.
 *
 * The built-in sensor is NOT a separate accessory. It is the thermostat - room 0
 * exists only as a detail of reading its values - and publishing it as a sibling
 * device would put a thing in the user's home that is not a thing in their house.
 */
export class ThermostatAccessory {
  // In control mode this holds the Thermostat service; in sensor-only mode it is
  // undefined and the temp/humidity readings live on their own sensor services
  // instead. The CO2, air-quality and occupancy services are the same either way.
  private thermostat?: Service;
  private tempSensor?: Service;
  private humiditySensor?: Service;

  constructor(
    private readonly platform: ResideoConnectPlatform,
    private readonly accessory: PlatformAccessory,
    private snapshot: ThermostatSnapshot,
  ) {
    const { Service } = this.platform;

    if (snapshot.plan.mode === 'sensor') {
      // Sensors only: the device's own readings, no control. This is the escape
      // hatch for the Matter case, where the thermostat already appears in HomeKit
      // natively and a second control tile would be a duplicate.
      this.dropService(Service.Thermostat);
      this.tempSensor = this.accessory.getService(Service.TemperatureSensor)
        ?? this.accessory.addService(Service.TemperatureSensor, 'Temperature');
      this.tempSensor.setPrimaryService(true);
      this.humiditySensor = this.accessory.getService(Service.HumiditySensor)
        ?? this.accessory.addService(Service.HumiditySensor, 'Humidity');
      this.bindSensors();
    } else {
      // Full or control-only: the thermostat tile. Reconcile away any sensor-only
      // services a previous mode left behind, so a mode change is clean after the
      // restart a config save triggers.
      this.dropService(Service.TemperatureSensor);
      this.dropService(Service.HumiditySensor);
      this.thermostat = this.accessory.getService(Service.Thermostat)
        ?? this.accessory.addService(Service.Thermostat);
      this.thermostat.setPrimaryService(true);
      this.bindThermostat();
    }

    this.update(snapshot);
  }

  // --- wiring ------------------------------------------------------------

  /** Sensor-only mode: expose the device's own temp and humidity, read only. */
  private bindSensors(): void {
    const { Characteristic } = this.platform;

    this.tempSensor?.getCharacteristic(Characteristic.CurrentTemperature)
      .onGet(() => this.read(() => {
        const f = this.snapshot.shadow.DisplayedIndoorTemperature;
        return typeof f === 'number' ? fahrenheitToCelsius(f) : undefined;
      }));

    this.humiditySensor?.getCharacteristic(Characteristic.CurrentRelativeHumidity)
      .onGet(() => this.read(() => this.snapshot.shadow.DisplayedIndoorHumidity));
  }

  private bindThermostat(): void {
    const { Characteristic } = this.platform;
    const thermostat = this.thermostat;
    if (!thermostat) {
      return;
    }

    thermostat.getCharacteristic(Characteristic.CurrentTemperature)
      .onGet(() => this.read(() => {
        const f = this.snapshot.shadow.DisplayedIndoorTemperature;
        return typeof f === 'number' ? fahrenheitToCelsius(f) : undefined;
      }));

    thermostat.getCharacteristic(Characteristic.CurrentRelativeHumidity)
      .onGet(() => this.read(() => this.snapshot.shadow.DisplayedIndoorHumidity));

    thermostat.getCharacteristic(Characteristic.CurrentHeatingCoolingState)
      .onGet(() => this.read(() =>
        currentStateFromOperationMode(this.snapshot.shadow.OperationStatus?.Mode)));

    thermostat.getCharacteristic(Characteristic.TargetHeatingCoolingState)
      .onGet(() => this.read(() =>
        targetStateFromSystemSwitch(this.snapshot.shadow.SystemSwitch)))
      .onSet((value) => this.onSetMode(value as number));

    thermostat.getCharacteristic(Characteristic.TargetTemperature)
      .onGet(() => this.read(() => this.currentTargetCelsius()))
      .onSet((value) => this.onSetTargetTemperature(value as number));

    thermostat.getCharacteristic(Characteristic.HeatingThresholdTemperature)
      .onGet(() => this.read(() => {
        const f = this.snapshot.shadow.Setpoint?.HeatSetpoint;
        return typeof f === 'number' ? fahrenheitToCelsius(f) : undefined;
      }))
      .onSet((value) => this.onSetHeating(value as number));

    thermostat.getCharacteristic(Characteristic.CoolingThresholdTemperature)
      .onGet(() => this.read(() => {
        const f = this.snapshot.shadow.Setpoint?.CoolSetpoint;
        return typeof f === 'number' ? fahrenheitToCelsius(f) : undefined;
      }))
      .onSet((value) => this.onSetCooling(value as number));

    thermostat.getCharacteristic(Characteristic.TemperatureDisplayUnits)
      .onGet(() => (this.snapshot.configuration.TemperatureUnits === 'C'
        ? this.platform.Characteristic.TemperatureDisplayUnits.CELSIUS
        : this.platform.Characteristic.TemperatureDisplayUnits.FAHRENHEIT));
  }

  /**
   * In read-only mode a write is refused rather than accepted-and-ignored, so
   * HomeKit reverts the control to the real value instead of showing one the house
   * is not at.
   */
  private refuseWrite(what: string): never {
    this.platform.log.warn(`Ignored a ${what} change: read-only mode is on.`);
    throw new this.platform.api.hap.HapStatusError(
      this.platform.api.hap.HAPStatus.READ_ONLY_CHARACTERISTIC,
    );
  }

  // --- writes ------------------------------------------------------------

  // The desired state accumulated from HomeKit, flushed as one write after the
  // drag settles. Kept in whole °F, because that is what the device takes and what
  // "did this actually change" is judged in.
  private pending: { mode?: number; heatF?: number; coolF?: number } = {};
  private writeTimer?: NodeJS.Timeout;

  private onSetMode(state: number): void {
    if (this.platform.settings.readOnly) {
      this.refuseWrite('mode');
    }
    this.pending.mode = state;
    this.scheduleWrite();
  }

  private onSetTargetTemperature(celsius: number): void {
    if (this.platform.settings.readOnly) {
      this.refuseWrite('setpoint');
    }
    // TargetTemperature is the single-setpoint control, meaningful only in Heat or
    // Cool. In Auto the two threshold characteristics are the control, so a
    // TargetTemperature write there is ignored and the next read reverts it.
    const mode = this.pending.mode ?? targetStateFromSystemSwitch(this.snapshot.shadow.SystemSwitch);
    if (mode === TargetHeatingCoolingState.HEAT) {
      this.pending.heatF = setpointToWholeFahrenheit(celsius);
      this.scheduleWrite();
    } else if (mode === TargetHeatingCoolingState.COOL) {
      this.pending.coolF = setpointToWholeFahrenheit(celsius);
      this.scheduleWrite();
    }
  }

  private onSetHeating(celsius: number): void {
    if (this.platform.settings.readOnly) {
      this.refuseWrite('heating threshold');
    }
    this.pending.heatF = setpointToWholeFahrenheit(celsius);
    this.scheduleWrite();
  }

  private onSetCooling(celsius: number): void {
    if (this.platform.settings.readOnly) {
      this.refuseWrite('cooling threshold');
    }
    this.pending.coolF = setpointToWholeFahrenheit(celsius);
    this.scheduleWrite();
  }

  private scheduleWrite(): void {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
    }
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined;
      void this.flushWrite();
    }, WRITE_DEBOUNCE_MS);
    this.writeTimer.unref?.();
  }

  /**
   * Turn the accumulated desired state into the fewest commands that will realise
   * it, and only for what actually changed - which is also what keeps a setpoint
   * write from disturbing the mode, so an existing Emergency Heat survives.
   */
  private async flushWrite(): Promise<void> {
    const pending = this.pending;
    this.pending = {};
    const { shadow, configuration, device } = this.snapshot;
    const commands: Command[] = [];

    if (pending.mode !== undefined) {
      const value = systemSwitchFromTargetState(pending.mode) as SystemSwitchValue;
      const capable = configuration.SystemSwitchCapabilities?.includes(value) ?? true;
      if (capable && value !== shadow.SystemSwitch) {
        commands.push(systemSwitch(value));
      }
    }

    // Setpoints, holding the Auto deadband. In Auto, moving one side may have to
    // push the other to keep heat <= cool - deadband; that is the "both sides
    // written" case, and only the side that genuinely moves is sent.
    const effectiveMode = pending.mode ?? targetStateFromSystemSwitch(shadow.SystemSwitch);
    let { heatF, coolF } = pending;

    if (effectiveMode === TargetHeatingCoolingState.AUTO && (heatF !== undefined || coolF !== undefined)) {
      const deadbandF = typeof configuration.SetpointDeadband === 'number' ? configuration.SetpointDeadband : 0;
      const curHeat = shadow.Setpoint?.HeatSetpoint;
      const curCool = shadow.Setpoint?.CoolSetpoint;
      const h = heatF ?? (typeof curHeat === 'number' ? curHeat : undefined);
      const c = coolF ?? (typeof curCool === 'number' ? curCool : undefined);
      if (h !== undefined && c !== undefined) {
        const adjusted = respectDeadband(h, c, deadbandF, heatF !== undefined ? 'heat' : 'cool');
        heatF = adjusted.heatF;
        coolF = adjusted.coolF;
      }
    }

    if (heatF !== undefined && heatF !== shadow.Setpoint?.HeatSetpoint) {
      commands.push(heatSetpoint(heatF, WRITE_HOLD));
    }
    if (coolF !== undefined && coolF !== shadow.Setpoint?.CoolSetpoint) {
      commands.push(coolSetpoint(coolF, WRITE_HOLD));
    }

    if (commands.length === 0) {
      return;
    }

    try {
      await this.platform.writeThermostat(device.mac, commands);
    } catch (error) {
      this.platform.log.error(`Could not update ${device.name}: ${(error as Error).message}`);
      // Pull the real state back so HomeKit does not keep showing a change that
      // did not take.
      this.platform.requestRefresh(device.mac);
    }
  }

  /** Offline means No Response in HomeKit, not the last value presented as current. */
  private read(value: () => number | undefined): number {
    if (this.snapshot.shadow.Online === false) {
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
    const resolved = value();
    if (resolved === undefined) {
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
    return resolved;
  }

  private currentTargetCelsius(): number | undefined {
    const setpoint = this.snapshot.shadow.Setpoint;
    return targetTemperatureCelsius(
      targetStateFromSystemSwitch(this.snapshot.shadow.SystemSwitch),
      setpoint?.HeatSetpoint,
      setpoint?.CoolSetpoint,
    );
  }

  // --- updates -----------------------------------------------------------

  update(snapshot: ThermostatSnapshot): void {
    this.snapshot = snapshot;
    const { Characteristic } = this.platform;
    const { shadow, configuration } = snapshot;

    this.updateInformation();

    const indoorC = typeof shadow.DisplayedIndoorTemperature === 'number'
      ? fahrenheitToCelsius(shadow.DisplayedIndoorTemperature)
      : undefined;

    const thermostat = this.thermostat;
    if (thermostat) {
      this.applyBounds();

      thermostat.updateCharacteristic(
        Characteristic.TargetHeatingCoolingState,
        targetStateFromSystemSwitch(shadow.SystemSwitch),
      );
      thermostat.updateCharacteristic(
        Characteristic.CurrentHeatingCoolingState,
        currentStateFromOperationMode(shadow.OperationStatus?.Mode),
      );

      this.pushNumber(thermostat, Characteristic.CurrentTemperature, indoorC);
      this.pushNumber(thermostat, Characteristic.CurrentRelativeHumidity,
        shadow.DisplayedIndoorHumidity);
      this.pushNumber(thermostat, Characteristic.TargetTemperature,
        this.currentTargetCelsius());
      this.pushNumber(thermostat, Characteristic.HeatingThresholdTemperature,
        typeof shadow.Setpoint?.HeatSetpoint === 'number'
          ? fahrenheitToCelsius(shadow.Setpoint.HeatSetpoint)
          : undefined);
      this.pushNumber(thermostat, Characteristic.CoolingThresholdTemperature,
        typeof shadow.Setpoint?.CoolSetpoint === 'number'
          ? fahrenheitToCelsius(shadow.Setpoint.CoolSetpoint)
          : undefined);

      thermostat.updateCharacteristic(
        Characteristic.TemperatureDisplayUnits,
        configuration.TemperatureUnits === 'C'
          ? Characteristic.TemperatureDisplayUnits.CELSIUS
          : Characteristic.TemperatureDisplayUnits.FAHRENHEIT,
      );
    } else {
      // Sensor-only: the same readings, on their own sensor services.
      this.pushNumber(this.tempSensor, Characteristic.CurrentTemperature, indoorC);
      this.pushNumber(this.humiditySensor, Characteristic.CurrentRelativeHumidity,
        shadow.DisplayedIndoorHumidity);
    }

    this.syncCarbonDioxide();
    this.syncAirQuality();
    this.syncPresence();
  }

  private updateInformation(): void {
    const { Characteristic, Service } = this.platform;
    const { device, shadow, configuration } = this.snapshot;

    const information = this.accessory.getService(Service.AccessoryInformation);
    if (!information) {
      return;
    }
    information
      .setCharacteristic(Characteristic.Manufacturer, 'Resideo')
      .setCharacteristic(Characteristic.Model,
        configuration.DeviceInfo?.Model ?? (device.deviceType || 'Thermostat'))
      .setCharacteristic(Characteristic.SerialNumber, device.mac);

    const firmware = shadow.FirmwareSystem?.SwPackage;
    if (firmware) {
      information.setCharacteristic(Characteristic.FirmwareRevision, firmware);
    }
  }

  /**
   * Setpoint bounds come from the device, never from constants - and they are
   * writable on the device, so they are re-read rather than cached forever.
   */
  private applyBounds(): void {
    const { Characteristic } = this.platform;
    const thermostat = this.thermostat;
    if (!thermostat) {
      return;
    }
    const config = this.snapshot.configuration;

    // Only the modes the equipment actually has. A heat-only system must not be
    // offered Cool in the Home app, and this comes from the device rather than
    // from a model table.
    thermostat.getCharacteristic(Characteristic.TargetHeatingCoolingState)
      .setProps({ validValues: validTargetStates(config.SystemSwitchCapabilities) });

    const heatMin = this.toCelsiusBound(config.MinimumHeatSetpointAllowed, FALLBACK_MIN_C, 'down');
    const heatMax = this.toCelsiusBound(config.MaximumHeatSetpointAllowed, FALLBACK_MAX_C, 'up');
    const coolMin = this.toCelsiusBound(config.MinimumCoolSetpointAllowed, FALLBACK_MIN_C, 'down');
    const coolMax = this.toCelsiusBound(config.MaximumCoolSetpointAllowed, FALLBACK_MAX_C, 'up');

    // 0.5 C steps land on whole degrees Fahrenheit in the Home app, which is the
    // granularity the device actually has.
    thermostat.getCharacteristic(Characteristic.HeatingThresholdTemperature)
      .setProps({ minValue: heatMin, maxValue: heatMax, minStep: 0.5 });
    thermostat.getCharacteristic(Characteristic.CoolingThresholdTemperature)
      .setProps({ minValue: coolMin, maxValue: coolMax, minStep: 0.5 });
    thermostat.getCharacteristic(Characteristic.TargetTemperature)
      .setProps({
        minValue: Math.min(heatMin, coolMin),
        maxValue: Math.max(heatMax, coolMax),
        minStep: 0.5,
      });
  }

  private toCelsiusBound(
    fahrenheit: number | undefined,
    fallback: number,
    round: 'up' | 'down',
  ): number {
    if (typeof fahrenheit !== 'number') {
      return fallback;
    }
    const celsius = fahrenheitToCelsius(fahrenheit);
    // Round outward to a 0.5 step so the bound never excludes a reachable value.
    const stepped = round === 'down'
      ? Math.floor(celsius * 2) / 2
      : Math.ceil(celsius * 2) / 2;
    return clamp(stepped, -270, 100);
  }

  // --- optional services -------------------------------------------------

  private syncCarbonDioxide(): void {
    const { Characteristic, Service } = this.platform;
    if (!this.snapshot.plan.co2) {
      this.dropService(Service.CarbonDioxideSensor);
      return;
    }
    const ppm = measurementValue(
      this.snapshot.ownRoom?.Accessories?.[0]?.AccessoryValue?.CarbonDioxide,
    );
    const service = this.accessory.getService(Service.CarbonDioxideSensor)
      ?? this.accessory.addService(Service.CarbonDioxideSensor, 'Carbon Dioxide');
    if (ppm === undefined) {
      return; // plan keeps the service; a blank poll just skips the update
    }

    service.updateCharacteristic(
      Characteristic.CarbonDioxideDetected,
      carbonDioxideDetected(ppm, this.platform.settings.co2AbnormalPpm)
        ? Characteristic.CarbonDioxideDetected.CO2_LEVELS_ABNORMAL
        : Characteristic.CarbonDioxideDetected.CO2_LEVELS_NORMAL,
    );
    service.updateCharacteristic(Characteristic.CarbonDioxideLevel, ppm);
  }

  private syncAirQuality(): void {
    const { Characteristic, Service } = this.platform;
    if (!this.snapshot.plan.airQuality) {
      this.dropService(Service.AirQualitySensor);
      return;
    }
    const air = this.snapshot.shadow.IndoorAirQuality;
    const rating = airQualityFromRating(air?.TotalIndoorAirQuality?.Quality);
    const voc = measurementValue(
      this.snapshot.ownRoom?.Accessories?.[0]?.AccessoryValue?.TotalVolatileOrganicCompounds,
    );

    const service = this.accessory.getService(Service.AirQualitySensor)
      ?? this.accessory.addService(Service.AirQualitySensor, 'Air Quality');

    service.updateCharacteristic(Characteristic.AirQuality, rating);
    if (voc !== undefined) {
      // HomeKit calls this ug/m3. It is not: Honeywell publishes no unit for it,
      // and it is an index whose bands happen to fit 0-1000. Clamped to the
      // characteristic's range so an out-of-band reading does not throw.
      service.updateCharacteristic(Characteristic.VOCDensity, clamp(voc, 0, 1000));
    }
  }

  private syncPresence(): void {
    const { Characteristic, Service } = this.platform;
    const value = this.snapshot.ownRoom?.Accessories?.[0]?.AccessoryValue;
    const want = occupancyServices(this.snapshot.plan.occupancy);

    if (want.occupancy) {
      const service = this.accessory.getService(Service.OccupancySensor)
        ?? this.accessory.addService(Service.OccupancySensor, 'Occupancy');
      if (typeof value?.OccupancyDet === 'boolean') {
        service.updateCharacteristic(
          Characteristic.OccupancyDetected,
          value.OccupancyDet
            ? Characteristic.OccupancyDetected.OCCUPANCY_DETECTED
            : Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED,
        );
      }
    } else {
      this.dropService(Service.OccupancySensor);
    }

    if (want.motion) {
      const service = this.accessory.getService(Service.MotionSensor)
        ?? this.accessory.addService(Service.MotionSensor, 'Motion');
      if (typeof value?.MotionDet === 'boolean') {
        service.updateCharacteristic(Characteristic.MotionDetected, value.MotionDet);
      }
    } else {
      this.dropService(Service.MotionSensor);
    }
  }

  /**
   * Remove a service that is no longer warranted. Cached accessories outlive a
   * config change or an installer disabling air-quality monitoring, and a service
   * left behind reports stale values forever.
   */
  private dropService(type: Parameters<PlatformAccessory['getService']>[0]): void {
    const existing = this.accessory.getService(type as never);
    if (existing) {
      this.accessory.removeService(existing);
    }
  }

  private pushNumber(
    service: Service | undefined,
    characteristic: Parameters<Service['updateCharacteristic']>[0],
    value: number | undefined,
  ): void {
    if (service && value !== undefined) {
      service.updateCharacteristic(characteristic, value);
    }
  }
}
