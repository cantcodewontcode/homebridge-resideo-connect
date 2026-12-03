// Shapes of the payloads we read. Deliberately partial: these describe what this
// plugin uses, not everything the cloud sends.
//
// Every field is optional, and that is not laziness. Fields genuinely come and go:
// the hold fields exist only while a hold is active, the outdoor readings vanished
// entirely on a failing thermostat, and air-quality measurements are absent until
// the sensor finishes calibrating. A non-optional field here would be a promise
// the cloud has already been observed to break.

export interface Measurement {
  Measurement?: number;
  // The installer can switch air-quality monitoring off, and then this is false.
  // No service is created for a measurement the device is not showing its owner.
  Displayed?: boolean;
}

export interface QualityRating {
  Quality?: string;
  // Stays "NotAvailable" while a freshly installed sensor calibrates, even though
  // the measurement is already flowing.
  Status?: string;
}

export interface AccessoryValue {
  IndoorTemperature?: number;
  TemperatureActual?: number;
  IndoorHumidity?: number;
  MotionDet?: boolean;
  OccupancyDet?: boolean;
  BatteryStatus?: string;
  CarbonDioxide?: Measurement;
  TotalVolatileOrganicCompounds?: Measurement;
}

export interface AccessoryAttribute {
  Type?: string;
  Name?: string;
  Model?: string;
  SerialNumber?: string;
}

export interface RoomAccessory {
  AccessoryId?: number;
  AccessoryAttribute?: AccessoryAttribute;
  AccessoryValue?: AccessoryValue;
}

export interface Room {
  Id?: number;
  Name?: string;
  AvgTemperature?: number;
  AvgHumidity?: number;
  Accessories?: RoomAccessory[];
}

export interface RoomsResponse {
  Rooms?: Room[];
}

export interface Setpoint {
  HeatSetpoint?: number;
  CoolSetpoint?: number;
  SetpointStatus?: string;
  NextPeriodTime?: string;
}

export interface OperationStatus {
  Mode?: string;
  FanRequest?: boolean;
  CirculationFanRequest?: boolean;
}

export interface IndoorAirQuality {
  TotalIndoorAirQuality?: QualityRating;
  EstimatedCarbonDioxide?: QualityRating;
  TotalVolatileOrganicCompounds?: QualityRating;
}

export interface FirmwareSystem {
  SwPackage?: string;
}

export interface ThermostatShadow {
  Online?: boolean;
  FirmwareSystem?: FirmwareSystem;
  SystemSwitch?: string;
  HeatCoolMode?: string;
  OperationStatus?: OperationStatus;
  Setpoint?: Setpoint;
  DisplayedIndoorTemperature?: number;
  DisplayedIndoorHumidity?: number;
  DisplayedOutdoorTemperature?: number;
  DisplayedOutdoorHumidity?: number;
  ScheduleEnabled?: boolean;
  IndoorAirQuality?: IndoorAirQuality;
  InbuiltSensorState?: { RoomId?: number };
}

export interface SystemConfiguration {
  HeatingStages?: number;
  CoolingStages?: number;
}

export interface DeviceInfo {
  Model?: string;
  Manufacturer?: string;
}

export interface ThermostatConfiguration {
  DeviceInfo?: DeviceInfo;
  SystemSwitchCapabilities?: string[];
  MinimumHeatSetpointAllowed?: number;
  MaximumHeatSetpointAllowed?: number;
  MinimumCoolSetpointAllowed?: number;
  MaximumCoolSetpointAllowed?: number;
  SetpointDeadband?: number;
  TemperatureUnits?: string;
  SystemConfiguration?: SystemConfiguration;
  SupportedCapabilities?: string[];
}

/** v2 endpoints wrap everything. v1 endpoints do not - see the client. */
export interface ShadowEnvelope<T> {
  DeviceId?: string;
  Reported?: T;
  Desired?: Partial<T>;
}

export interface DiscoveredDevice {
  mac: string;
  name: string;
  /** Needed for the SignalR subscribe in stage 2, so it is captured now. */
  locationId: string;
  locationName: string;
  deviceType: string;
}
