import type { PlatformAccessory, Service } from 'homebridge';

import type { Room, RoomAccessory } from '../api/types';
import { fahrenheitToCelsius, isLowBattery } from '../mapping';
import { occupancyServices, type SensorPlan } from '../features';
import type { ResideoConnectPlatform } from '../platform';

export interface RoomSensorSnapshot {
  room: Room;
  sensor: RoomAccessory;
  /** false when the thermostat itself has gone offline, so we stop asserting values. */
  online: boolean;
  /** which pieces to expose, resolved from presence tolerance and the user's config. */
  plan: SensorPlan;
}

/**
 * One accessory per wireless sensor, grouped as a single device.
 *
 * Keyed by serial number, never by room or accessory id: those are reassigned
 * when sensors are re-paired, which already happened once here when the S1200
 * replaced the T10. Keying on them scrambles the user's HomeKit rooms and
 * automations for hardware that never moved.
 *
 * Which services exist is driven by the plan, not by whether a given poll carried
 * a value. The platform's tolerance tracker already decided what is genuinely
 * present; a momentarily blank reading here just skips that update, it does not
 * tear the service down.
 */
export class RoomSensorAccessory {
  constructor(
    private readonly platform: ResideoConnectPlatform,
    private readonly accessory: PlatformAccessory,
    private snapshot: RoomSensorSnapshot,
  ) {
    this.bind();
    this.update(snapshot);
  }

  // onGet handlers read the live snapshot, so they are wired once and never change.
  private bind(): void {
    const { Characteristic, Service } = this.platform;

    this.accessory.getService(Service.TemperatureSensor)
      ?.getCharacteristic(Characteristic.CurrentTemperature)
      .onGet(() => this.read(() => this.temperatureCelsius()));
    this.accessory.getService(Service.HumiditySensor)
      ?.getCharacteristic(Characteristic.CurrentRelativeHumidity)
      .onGet(() => this.read(() => this.numberValue(this.value()?.IndoorHumidity)));
  }

  private value() {
    return this.snapshot.sensor.AccessoryValue;
  }

  private numberValue(v: unknown): number | undefined {
    return typeof v === 'number' ? v : undefined;
  }

  private temperatureCelsius(): number | undefined {
    const f = this.value()?.IndoorTemperature ?? this.value()?.TemperatureActual;
    return typeof f === 'number' ? fahrenheitToCelsius(f) : undefined;
  }

  private read(resolve: () => number | undefined): number {
    const value = this.snapshot.online ? resolve() : undefined;
    if (value === undefined) {
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
    return value;
  }

  update(snapshot: RoomSensorSnapshot): void {
    this.snapshot = snapshot;
    const value = this.value();
    const { plan } = snapshot;
    const occ = occupancyServices(plan.occupancy);

    this.updateInformation();
    this.syncTemperature(plan.temperature);
    this.syncHumidity(plan.humidity, value?.IndoorHumidity);
    this.syncOccupancy(occ.occupancy, value?.OccupancyDet);
    this.syncMotion(occ.motion, value?.MotionDet);
    this.syncBattery(plan.battery);
    this.assignPrimary();
  }

  private updateInformation(): void {
    const { Characteristic, Service } = this.platform;
    const information = this.accessory.getService(Service.AccessoryInformation);
    if (information) {
      information
        .setCharacteristic(Characteristic.Manufacturer, 'Resideo')
        .setCharacteristic(Characteristic.Model,
          this.snapshot.sensor.AccessoryAttribute?.Model ?? 'Indoor Air Sensor')
        .setCharacteristic(Characteristic.SerialNumber,
          this.snapshot.sensor.AccessoryAttribute?.SerialNumber ?? 'unknown');
    }
  }

  private syncTemperature(enabled: boolean): void {
    const { Characteristic, Service } = this.platform;
    if (!enabled) {
      this.dropService(Service.TemperatureSensor);
      return;
    }
    const service = this.accessory.getService(Service.TemperatureSensor)
      ?? this.accessory.addService(Service.TemperatureSensor, 'Temperature');
    service.getCharacteristic(Characteristic.CurrentTemperature)
      .onGet(() => this.read(() => this.temperatureCelsius()));
    const celsius = this.temperatureCelsius();
    if (celsius !== undefined) {
      service.updateCharacteristic(Characteristic.CurrentTemperature, celsius);
    }
  }

  private syncHumidity(enabled: boolean, humidity: number | undefined): void {
    const { Characteristic, Service } = this.platform;
    if (!enabled) {
      this.dropService(Service.HumiditySensor);
      return;
    }
    const service = this.accessory.getService(Service.HumiditySensor)
      ?? this.accessory.addService(Service.HumiditySensor, 'Humidity');
    service.getCharacteristic(Characteristic.CurrentRelativeHumidity)
      .onGet(() => this.read(() => this.numberValue(this.value()?.IndoorHumidity)));
    if (typeof humidity === 'number') {
      service.updateCharacteristic(Characteristic.CurrentRelativeHumidity, humidity);
    }
  }

  private syncOccupancy(enabled: boolean, occupied: boolean | undefined): void {
    const { Characteristic, Service } = this.platform;
    if (!enabled) {
      this.dropService(Service.OccupancySensor);
      return;
    }
    const service = this.accessory.getService(Service.OccupancySensor)
      ?? this.accessory.addService(Service.OccupancySensor, 'Occupancy');
    if (typeof occupied === 'boolean') {
      service.updateCharacteristic(
        Characteristic.OccupancyDetected,
        occupied
          ? Characteristic.OccupancyDetected.OCCUPANCY_DETECTED
          : Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED,
      );
    }
  }

  private syncMotion(enabled: boolean, motion: boolean | undefined): void {
    const { Characteristic, Service } = this.platform;
    if (!enabled) {
      this.dropService(Service.MotionSensor);
      return;
    }
    const service = this.accessory.getService(Service.MotionSensor)
      ?? this.accessory.addService(Service.MotionSensor, 'Motion');
    if (typeof motion === 'boolean') {
      service.updateCharacteristic(Characteristic.MotionDetected, motion);
    }
  }

  /**
   * Low battery only. BatteryStatus is a status string, not a percentage, so there
   * is no BatteryLevel to publish and a plausible invented number is worse than
   * none.
   */
  private syncBattery(enabled: boolean): void {
    const { Characteristic, Service } = this.platform;
    if (!enabled) {
      this.dropService(Service.Battery);
      return;
    }
    const service = this.accessory.getService(Service.Battery)
      ?? this.accessory.addService(Service.Battery, 'Battery');
    service.updateCharacteristic(
      Characteristic.StatusLowBattery,
      isLowBattery(this.value()?.BatteryStatus)
        ? Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW
        : Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL,
    );
  }

  /** The first existing service, in order, is the primary tile. */
  private assignPrimary(): void {
    const { Service } = this.platform;
    const order = [
      Service.TemperatureSensor,
      Service.HumiditySensor,
      Service.OccupancySensor,
      Service.MotionSensor,
      Service.Battery,
    ];
    let chosen = false;
    for (const type of order) {
      const service = this.accessory.getService(type);
      if (service) {
        service.setPrimaryService(!chosen);
        chosen = true;
      }
    }
  }

  private dropService(type: Parameters<PlatformAccessory['getService']>[0]): void {
    const existing = this.accessory.getService(type as never);
    if (existing) {
      this.accessory.removeService(existing as Service);
    }
  }
}
