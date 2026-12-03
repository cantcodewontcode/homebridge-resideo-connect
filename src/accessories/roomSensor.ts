import type { PlatformAccessory, Service } from 'homebridge';

import type { Room, RoomAccessory } from '../api/types';
import { fahrenheitToCelsius, hasBattery, isLowBattery } from '../mapping';
import type { ResideoConnectPlatform } from '../platform';

export interface RoomSensorSnapshot {
  room: Room;
  sensor: RoomAccessory;
  /** false when the thermostat itself has gone offline, so we stop asserting values. */
  online: boolean;
}

/**
 * One accessory per wireless sensor, grouped as a single device.
 *
 * Keyed by serial number, never by room or accessory id: those are reassigned
 * when sensors are re-paired, which already happened once here when the S1200
 * replaced the T10. Keying on them scrambles the user's HomeKit rooms and
 * automations for hardware that never moved.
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

  private bind(): void {
    const { Characteristic, Service } = this.platform;

    const temperature = this.accessory.getService(Service.TemperatureSensor)
      ?? this.accessory.addService(Service.TemperatureSensor, 'Temperature');
    temperature.setPrimaryService(true);
    temperature.getCharacteristic(Characteristic.CurrentTemperature)
      .onGet(() => this.read(() => {
        const f = this.value()?.IndoorTemperature ?? this.value()?.TemperatureActual;
        return typeof f === 'number' ? fahrenheitToCelsius(f) : undefined;
      }));
  }

  private value() {
    return this.snapshot.sensor.AccessoryValue;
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
    const { Characteristic, Service } = this.platform;
    const value = this.value();

    const information = this.accessory.getService(Service.AccessoryInformation);
    if (information) {
      information
        .setCharacteristic(Characteristic.Manufacturer, 'Resideo')
        .setCharacteristic(Characteristic.Model,
          snapshot.sensor.AccessoryAttribute?.Model ?? 'Indoor Air Sensor')
        .setCharacteristic(Characteristic.SerialNumber,
          snapshot.sensor.AccessoryAttribute?.SerialNumber ?? 'unknown');
    }

    const temperatureF = value?.IndoorTemperature ?? value?.TemperatureActual;
    if (typeof temperatureF === 'number') {
      this.accessory.getService(Service.TemperatureSensor)
        ?.updateCharacteristic(Characteristic.CurrentTemperature,
          fahrenheitToCelsius(temperatureF));
    }

    this.syncHumidity(value?.IndoorHumidity);
    this.syncOccupancy(value?.OccupancyDet);
    this.syncMotion(value?.MotionDet);
    this.syncBattery();
  }

  private syncHumidity(humidity: number | undefined): void {
    const { Characteristic, Service } = this.platform;
    if (typeof humidity !== 'number') {
      this.dropService(Service.HumiditySensor);
      return;
    }
    const service = this.accessory.getService(Service.HumiditySensor)
      ?? this.accessory.addService(Service.HumiditySensor, 'Humidity');
    service.updateCharacteristic(Characteristic.CurrentRelativeHumidity, humidity);
  }

  private syncOccupancy(occupied: boolean | undefined): void {
    const { Characteristic, Service } = this.platform;
    if (typeof occupied !== 'boolean') {
      this.dropService(Service.OccupancySensor);
      return;
    }
    const service = this.accessory.getService(Service.OccupancySensor)
      ?? this.accessory.addService(Service.OccupancySensor, 'Occupancy');
    service.updateCharacteristic(
      Characteristic.OccupancyDetected,
      occupied
        ? Characteristic.OccupancyDetected.OCCUPANCY_DETECTED
        : Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED,
    );
  }

  private syncMotion(motion: boolean | undefined): void {
    const { Characteristic, Service } = this.platform;
    if (!this.platform.settings.exposeMotion || typeof motion !== 'boolean') {
      this.dropService(Service.MotionSensor);
      return;
    }
    const service = this.accessory.getService(Service.MotionSensor)
      ?? this.accessory.addService(Service.MotionSensor, 'Motion');
    service.updateCharacteristic(Characteristic.MotionDetected, motion);
  }

  /**
   * Low battery only.
   *
   * BatteryStatus is a status string, not a percentage, so there is no
   * BatteryLevel to publish and a plausible-looking invented number would be
   * worse than none. Mains-powered accessories omit the key entirely and get no
   * battery service at all.
   */
  private syncBattery(): void {
    const { Characteristic, Service } = this.platform;
    const value = this.value();

    if (!hasBattery(value)) {
      this.dropService(Service.Battery);
      return;
    }

    const service = this.accessory.getService(Service.Battery)
      ?? this.accessory.addService(Service.Battery, 'Battery');
    service.updateCharacteristic(
      Characteristic.StatusLowBattery,
      isLowBattery(value?.BatteryStatus)
        ? Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW
        : Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL,
    );
  }

  private dropService(type: Parameters<PlatformAccessory['getService']>[0]): void {
    const existing = this.accessory.getService(type as never);
    if (existing) {
      this.accessory.removeService(existing as Service);
    }
  }
}
