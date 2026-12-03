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
  targetStateFromSystemSwitch,
  targetTemperatureCelsius,
  validTargetStates,
} from '../mapping';
import type { ResideoConnectPlatform } from '../platform';

export interface ThermostatSnapshot {
  device: DiscoveredDevice;
  shadow: ThermostatShadow;
  configuration: ThermostatConfiguration;
  /** The room the thermostat's own built-in sensor reports in, if we found it. */
  ownRoom?: Room;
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
  private readonly thermostat: Service;

  constructor(
    private readonly platform: ResideoConnectPlatform,
    private readonly accessory: PlatformAccessory,
    private snapshot: ThermostatSnapshot,
  ) {
    this.thermostat = this.accessory.getService(this.platform.Service.Thermostat)
      ?? this.accessory.addService(this.platform.Service.Thermostat);

    this.thermostat.setPrimaryService(true);
    this.bindThermostat();
    this.update(snapshot);
  }

  // --- wiring ------------------------------------------------------------

  private bindThermostat(): void {
    const { Characteristic } = this.platform;

    this.thermostat.getCharacteristic(Characteristic.CurrentTemperature)
      .onGet(() => this.read(() => {
        const f = this.snapshot.shadow.DisplayedIndoorTemperature;
        return typeof f === 'number' ? fahrenheitToCelsius(f) : undefined;
      }));

    this.thermostat.getCharacteristic(Characteristic.CurrentRelativeHumidity)
      .onGet(() => this.read(() => this.snapshot.shadow.DisplayedIndoorHumidity));

    this.thermostat.getCharacteristic(Characteristic.CurrentHeatingCoolingState)
      .onGet(() => this.read(() =>
        currentStateFromOperationMode(this.snapshot.shadow.OperationStatus?.Mode)));

    this.thermostat.getCharacteristic(Characteristic.TargetHeatingCoolingState)
      .onGet(() => this.read(() =>
        targetStateFromSystemSwitch(this.snapshot.shadow.SystemSwitch)))
      .onSet(() => this.refuseWrite('mode'));

    this.thermostat.getCharacteristic(Characteristic.TargetTemperature)
      .onGet(() => this.read(() => this.currentTargetCelsius()))
      .onSet(() => this.refuseWrite('setpoint'));

    this.thermostat.getCharacteristic(Characteristic.HeatingThresholdTemperature)
      .onGet(() => this.read(() => {
        const f = this.snapshot.shadow.Setpoint?.HeatSetpoint;
        return typeof f === 'number' ? fahrenheitToCelsius(f) : undefined;
      }))
      .onSet(() => this.refuseWrite('heating threshold'));

    this.thermostat.getCharacteristic(Characteristic.CoolingThresholdTemperature)
      .onGet(() => this.read(() => {
        const f = this.snapshot.shadow.Setpoint?.CoolSetpoint;
        return typeof f === 'number' ? fahrenheitToCelsius(f) : undefined;
      }))
      .onSet(() => this.refuseWrite('cooling threshold'));

    this.thermostat.getCharacteristic(Characteristic.TemperatureDisplayUnits)
      .onGet(() => (this.snapshot.configuration.TemperatureUnits === 'C'
        ? this.platform.Characteristic.TemperatureDisplayUnits.CELSIUS
        : this.platform.Characteristic.TemperatureDisplayUnits.FAHRENHEIT));
  }

  /**
   * Stage 1 is read-only. A write is refused rather than accepted-and-ignored,
   * so HomeKit reverts the control instead of showing a value the house is not
   * actually at. Stage 3 replaces this with the real command path.
   */
  private refuseWrite(what: string): never {
    this.platform.log.warn(
      `Ignored a ${what} change: this version of the plugin cannot control the thermostat yet.`,
    );
    throw new this.platform.api.hap.HapStatusError(
      this.platform.api.hap.HAPStatus.READ_ONLY_CHARACTERISTIC,
    );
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
    this.applyBounds();

    this.thermostat.updateCharacteristic(
      Characteristic.TargetHeatingCoolingState,
      targetStateFromSystemSwitch(shadow.SystemSwitch),
    );
    this.thermostat.updateCharacteristic(
      Characteristic.CurrentHeatingCoolingState,
      currentStateFromOperationMode(shadow.OperationStatus?.Mode),
    );

    this.pushNumber(this.thermostat, Characteristic.CurrentTemperature,
      typeof shadow.DisplayedIndoorTemperature === 'number'
        ? fahrenheitToCelsius(shadow.DisplayedIndoorTemperature)
        : undefined);
    this.pushNumber(this.thermostat, Characteristic.CurrentRelativeHumidity,
      shadow.DisplayedIndoorHumidity);
    this.pushNumber(this.thermostat, Characteristic.TargetTemperature,
      this.currentTargetCelsius());
    this.pushNumber(this.thermostat, Characteristic.HeatingThresholdTemperature,
      typeof shadow.Setpoint?.HeatSetpoint === 'number'
        ? fahrenheitToCelsius(shadow.Setpoint.HeatSetpoint)
        : undefined);
    this.pushNumber(this.thermostat, Characteristic.CoolingThresholdTemperature,
      typeof shadow.Setpoint?.CoolSetpoint === 'number'
        ? fahrenheitToCelsius(shadow.Setpoint.CoolSetpoint)
        : undefined);

    this.thermostat.updateCharacteristic(
      Characteristic.TemperatureDisplayUnits,
      configuration.TemperatureUnits === 'C'
        ? Characteristic.TemperatureDisplayUnits.CELSIUS
        : Characteristic.TemperatureDisplayUnits.FAHRENHEIT,
    );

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
    const config = this.snapshot.configuration;

    // Only the modes the equipment actually has. A heat-only system must not be
    // offered Cool in the Home app, and this comes from the device rather than
    // from a model table.
    this.thermostat.getCharacteristic(Characteristic.TargetHeatingCoolingState)
      .setProps({ validValues: validTargetStates(config.SystemSwitchCapabilities) });

    const heatMin = this.toCelsiusBound(config.MinimumHeatSetpointAllowed, FALLBACK_MIN_C, 'down');
    const heatMax = this.toCelsiusBound(config.MaximumHeatSetpointAllowed, FALLBACK_MAX_C, 'up');
    const coolMin = this.toCelsiusBound(config.MinimumCoolSetpointAllowed, FALLBACK_MIN_C, 'down');
    const coolMax = this.toCelsiusBound(config.MaximumCoolSetpointAllowed, FALLBACK_MAX_C, 'up');

    // 0.5 C steps land on whole degrees Fahrenheit in the Home app, which is the
    // granularity the device actually has.
    this.thermostat.getCharacteristic(Characteristic.HeatingThresholdTemperature)
      .setProps({ minValue: heatMin, maxValue: heatMax, minStep: 0.5 });
    this.thermostat.getCharacteristic(Characteristic.CoolingThresholdTemperature)
      .setProps({ minValue: coolMin, maxValue: coolMax, minStep: 0.5 });
    this.thermostat.getCharacteristic(Characteristic.TargetTemperature)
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
    const ppm = measurementValue(
      this.snapshot.ownRoom?.Accessories?.[0]?.AccessoryValue?.CarbonDioxide,
    );

    if (ppm === undefined) {
      this.dropService(Service.CarbonDioxideSensor);
      return;
    }

    const service = this.accessory.getService(Service.CarbonDioxideSensor)
      ?? this.accessory.addService(Service.CarbonDioxideSensor, 'Carbon Dioxide');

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
    const air = this.snapshot.shadow.IndoorAirQuality;
    const rating = airQualityFromRating(air?.TotalIndoorAirQuality?.Quality);
    const voc = measurementValue(
      this.snapshot.ownRoom?.Accessories?.[0]?.AccessoryValue?.TotalVolatileOrganicCompounds,
    );

    if (rating === 0 && voc === undefined) {
      // Nothing to say. A sensor still calibrating reports NotAvailable, and an
      // installer can switch monitoring off entirely.
      this.dropService(Service.AirQualitySensor);
      return;
    }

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

    if (typeof value?.OccupancyDet === 'boolean') {
      const service = this.accessory.getService(Service.OccupancySensor)
        ?? this.accessory.addService(Service.OccupancySensor, 'Occupancy');
      service.updateCharacteristic(
        Characteristic.OccupancyDetected,
        value.OccupancyDet
          ? Characteristic.OccupancyDetected.OCCUPANCY_DETECTED
          : Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED,
      );
    } else {
      this.dropService(Service.OccupancySensor);
    }

    if (this.platform.settings.exposeMotion && typeof value?.MotionDet === 'boolean') {
      const service = this.accessory.getService(Service.MotionSensor)
        ?? this.accessory.addService(Service.MotionSensor, 'Motion');
      service.updateCharacteristic(Characteristic.MotionDetected, value.MotionDet);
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
    service: Service,
    characteristic: Parameters<Service['updateCharacteristic']>[0],
    value: number | undefined,
  ): void {
    if (value !== undefined) {
      service.updateCharacteristic(characteristic, value);
    }
  }
}
