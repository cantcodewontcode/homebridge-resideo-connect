'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  AirQuality,
  CurrentHeatingCoolingState,
  TargetHeatingCoolingState,
  airQualityFromRating,
  carbonDioxideDetected,
  celsiusToFahrenheit,
  clamp,
  currentStateFromOperationMode,
  fahrenheitToCelsius,
  hasBattery,
  isLowBattery,
  measurementValue,
  setpointToWholeFahrenheit,
  systemSwitchFromTargetState,
  targetStateFromSystemSwitch,
} = require('../dist/mapping.js');

test('temperature conversions round-trip', () => {
  for (const f of [55, 60, 68, 70, 73, 78, 80]) {
    assert.ok(Math.abs(celsiusToFahrenheit(fahrenheitToCelsius(f)) - f) < 1e-9, `${f}F`);
  }
  assert.equal(fahrenheitToCelsius(32), 0);
  assert.equal(celsiusToFahrenheit(100), 212);
});

test('setpoints go to the device as whole Fahrenheit', () => {
  assert.equal(setpointToWholeFahrenheit(fahrenheitToCelsius(70)), 70);
  assert.equal(setpointToWholeFahrenheit(21.5), 71);
  assert.equal(setpointToWholeFahrenheit(21.67), 71);
  // never a fraction, whatever HomeKit sends
  for (const c of [12.78, 18.3, 20.01, 26.67]) {
    assert.equal(setpointToWholeFahrenheit(c) % 1, 0, `${c}C produced a fraction`);
  }
});

test('clamp holds the characteristic inside its bounds', () => {
  assert.equal(clamp(5, 10, 20), 10);
  assert.equal(clamp(25, 10, 20), 20);
  assert.equal(clamp(15, 10, 20), 15);
});

test('current state comes from what the equipment is doing', () => {
  assert.equal(currentStateFromOperationMode('Heat'), CurrentHeatingCoolingState.HEAT);
  assert.equal(currentStateFromOperationMode('Cool'), CurrentHeatingCoolingState.COOL);
  assert.equal(currentStateFromOperationMode('EquipmentOff'), CurrentHeatingCoolingState.OFF);
  // an unrecognized mode must not be guessed into HEAT or COOL
  assert.equal(currentStateFromOperationMode('SomethingNew'), CurrentHeatingCoolingState.OFF);
  assert.equal(currentStateFromOperationMode(undefined), CurrentHeatingCoolingState.OFF);
});

test('EmergencyHeat reports as HEAT', () => {
  assert.equal(targetStateFromSystemSwitch('EmergencyHeat'), TargetHeatingCoolingState.HEAT);
  assert.equal(targetStateFromSystemSwitch('Heat'), TargetHeatingCoolingState.HEAT);
  assert.equal(targetStateFromSystemSwitch('Cool'), TargetHeatingCoolingState.COOL);
  assert.equal(targetStateFromSystemSwitch('Auto'), TargetHeatingCoolingState.AUTO);
  assert.equal(targetStateFromSystemSwitch('Off'), TargetHeatingCoolingState.OFF);
});

test('EmergencyHeat is never written back', () => {
  // the whole point: HomeKit asking for heat must not silently re-arm aux heat,
  // and must not leave the device in it either.
  const written = [0, 1, 2, 3].map(systemSwitchFromTargetState);
  assert.deepEqual(written, ['Off', 'Heat', 'Cool', 'Auto']);
  assert.ok(!written.includes('EmergencyHeat'));
});

test('air quality maps from both of Honeywell vocabularies', () => {
  // the table vocabulary
  assert.equal(airQualityFromRating('Very Good'), AirQuality.EXCELLENT);
  assert.equal(airQualityFromRating('Good'), AirQuality.GOOD);
  assert.equal(airQualityFromRating('Medium'), AirQuality.FAIR);
  assert.equal(airQualityFromRating('Bad'), AirQuality.INFERIOR);
  assert.equal(airQualityFromRating('Very Bad'), AirQuality.POOR);
  // the intro vocabulary on the same manual page
  assert.equal(airQualityFromRating('Great'), AirQuality.EXCELLENT);
  assert.equal(airQualityFromRating('Fair'), AirQuality.FAIR);
  assert.equal(airQualityFromRating('Poor'), AirQuality.INFERIOR);
  assert.equal(airQualityFromRating('Very Poor'), AirQuality.POOR);
});

test('air quality does not confuse Very Good with Good', () => {
  // substring matching would make "verygood" match "good" and silently downgrade
  assert.notEqual(airQualityFromRating('VeryGood'), airQualityFromRating('Good'));
  assert.notEqual(airQualityFromRating('VeryBad'), airQualityFromRating('Bad'));
  assert.notEqual(airQualityFromRating('VeryPoor'), airQualityFromRating('Poor'));
});

test('an unknown rating is UNKNOWN, not a guess', () => {
  assert.equal(airQualityFromRating('Excellent-ish'), AirQuality.UNKNOWN);
  assert.equal(airQualityFromRating(''), AirQuality.UNKNOWN);
  assert.equal(airQualityFromRating(undefined), AirQuality.UNKNOWN);
  assert.equal(airQualityFromRating('NotAvailable'), AirQuality.UNKNOWN);
});

test('a measurement the device is not displaying is not published', () => {
  assert.equal(measurementValue({ Measurement: 459, Displayed: true }), 459);
  // installer switched air-quality monitoring off
  assert.equal(measurementValue({ Measurement: 459, Displayed: false }), undefined);
  // remote sensors send the key with nothing in it
  assert.equal(measurementValue({}), undefined);
  assert.equal(measurementValue(undefined), undefined);
  // Displayed absent in a push delta means do not suppress
  assert.equal(measurementValue({ Measurement: 35 }), 35);
});

test('a measurement of zero is still a measurement', () => {
  assert.equal(measurementValue({ Measurement: 0, Displayed: true }), 0);
});

test('CO2 abnormal threshold is inclusive at the boundary', () => {
  assert.equal(carbonDioxideDetected(999, 1000), false);
  assert.equal(carbonDioxideDetected(1000, 1000), true);
  assert.equal(carbonDioxideDetected(1500, 1000), true);
});

test('battery is a status, never a level', () => {
  assert.equal(isLowBattery('Ok'), false);
  assert.equal(isLowBattery('ok'), false);
  assert.equal(isLowBattery('Low'), true);
  assert.equal(isLowBattery('Critical'), true);
  // mains powered: the key is absent entirely and that is not a low battery
  assert.equal(isLowBattery(undefined), false);
});

test('only accessories reporting BatteryStatus get a battery service', () => {
  assert.equal(hasBattery({ BatteryStatus: 'Ok' }), true);
  assert.equal(hasBattery({ IndoorTemperature: 70 }), false);
  assert.equal(hasBattery(undefined), false);
});

const {
  respectDeadband,
  targetTemperatureCelsius,
  validTargetStates,
} = require('../dist/mapping.js');

test('valid modes come from the device, not from a model table', () => {
  assert.deepEqual(
    validTargetStates(['EmergencyHeat', 'Heat', 'Off', 'Cool', 'Auto']),
    [
      TargetHeatingCoolingState.OFF,
      TargetHeatingCoolingState.HEAT,
      TargetHeatingCoolingState.COOL,
      TargetHeatingCoolingState.AUTO,
    ],
  );
  // heat-only equipment must not be offered cooling
  assert.deepEqual(
    validTargetStates(['Heat', 'Off']),
    [TargetHeatingCoolingState.OFF, TargetHeatingCoolingState.HEAT],
  );
});

test('EmergencyHeat does not produce a duplicate HEAT', () => {
  const states = validTargetStates(['Heat', 'EmergencyHeat', 'Off']);
  assert.equal(new Set(states).size, states.length);
  assert.equal(states.filter((s) => s === TargetHeatingCoolingState.HEAT).length, 1);
});

test('OFF is always offered, and unknown capabilities are not invented', () => {
  assert.ok(validTargetStates(['Heat']).includes(TargetHeatingCoolingState.OFF));
  assert.deepEqual(
    validTargetStates(['Heat', 'SomeNewMode']),
    [TargetHeatingCoolingState.OFF, TargetHeatingCoolingState.HEAT],
  );
});

test('no advertised capabilities falls back to all four, not to none', () => {
  assert.equal(validTargetStates(undefined).length, 4);
  assert.equal(validTargetStates([]).length, 4);
});

test('TargetTemperature follows the active mode', () => {
  const heatC = targetTemperatureCelsius(TargetHeatingCoolingState.HEAT, 70, 78);
  const coolC = targetTemperatureCelsius(TargetHeatingCoolingState.COOL, 70, 78);
  assert.equal(Math.round(celsiusToFahrenheit(heatC)), 70);
  assert.equal(Math.round(celsiusToFahrenheit(coolC)), 78);
});

test('Auto leaves TargetTemperature alone rather than picking a side', () => {
  assert.equal(targetTemperatureCelsius(TargetHeatingCoolingState.AUTO, 70, 78), undefined);
});

test('a missing setpoint yields undefined, never a default temperature', () => {
  assert.equal(targetTemperatureCelsius(TargetHeatingCoolingState.HEAT, undefined, 78), undefined);
  assert.equal(targetTemperatureCelsius(TargetHeatingCoolingState.COOL, 70, undefined), undefined);
});

test('the deadband keeps an Auto pair the right way round', () => {
  // already fine
  assert.deepEqual(respectDeadband(68, 76, 2, 'heat'), { heatF: 68, coolF: 76 });
  // exactly at the gap is acceptable
  assert.deepEqual(respectDeadband(70, 72, 2, 'heat'), { heatF: 70, coolF: 72 });
});

test('the deadband pushes the setpoint the user did not touch', () => {
  // user dragged heat up past cool: heat wins, cool moves
  assert.deepEqual(respectDeadband(78, 76, 2, 'heat'), { heatF: 78, coolF: 80 });
  // user dragged cool down past heat: cool wins, heat moves
  assert.deepEqual(respectDeadband(78, 76, 2, 'cool'), { heatF: 74, coolF: 76 });
});

test('a zero deadband still forbids an inverted pair', () => {
  // the S1200 reports SetpointDeadband 0.0, so heat may equal cool but not exceed it
  assert.deepEqual(respectDeadband(75, 70, 0, 'heat'), { heatF: 75, coolF: 75 });
  assert.deepEqual(respectDeadband(75, 70, 0, 'cool'), { heatF: 70, coolF: 70 });
});
