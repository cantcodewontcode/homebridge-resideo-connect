'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const {
  reconcileFeatures, planThermostat, planSensor, occupancyServices,
  DEFAULT_TOLERANCE_MS,
} = require('../dist/features.js');

const HOUR = DEFAULT_TOLERANCE_MS;

describe('reconcileFeatures (the tolerance tracker)', () => {
  it('applies a feature present at first sight immediately - the baseline', () => {
    const { state, applied } = reconcileFeatures({}, { 'A': { co2: true, airQuality: false } }, 1000);
    assert.equal(state.A.co2.applied, true);
    assert.equal(state.A.airQuality.applied, false);
    assert.deepEqual([...applied.A], ['co2']);
  });

  it('does not add a newly-present feature until the window has passed', () => {
    let s = reconcileFeatures({}, { 'A': { co2: false } }, 0).state; // baseline absent
    // co2 starts reporting at t=1000
    s = reconcileFeatures(s, { 'A': { co2: true } }, 1000).state;
    assert.equal(s.A.co2.applied, false, 'not yet - inside the window');
    // still inside the window
    let r = reconcileFeatures(s, { 'A': { co2: true } }, 1000 + HOUR - 1);
    assert.equal(r.state.A.co2.applied, false);
    // window elapsed
    r = reconcileFeatures(r.state, { 'A': { co2: true } }, 1000 + HOUR);
    assert.equal(r.state.A.co2.applied, true, 'flips once it has held for the window');
    assert.ok(r.applied.A.has('co2'));
  });

  it('does not drop a vanished feature until the window has passed', () => {
    let s = reconcileFeatures({}, { 'A': { co2: true } }, 0).state; // baseline present
    s = reconcileFeatures(s, { 'A': { co2: false } }, 1000).state;  // vanishes
    assert.equal(s.A.co2.applied, true, 'still shown - inside the window');
    const r = reconcileFeatures(s, { 'A': { co2: false } }, 1000 + HOUR);
    assert.equal(r.state.A.co2.applied, false, 'dropped once absence has held');
  });

  it('rides out a blip: present, gone before the window, never flips', () => {
    let s = reconcileFeatures({}, { 'A': { co2: false } }, 0).state;
    s = reconcileFeatures(s, { 'A': { co2: true } }, 1000).state;        // appears
    s = reconcileFeatures(s, { 'A': { co2: false } }, 1000 + 60_000).state; // gone after a minute
    const r = reconcileFeatures(s, { 'A': { co2: false } }, 1000 + HOUR + HOUR);
    assert.equal(r.state.A.co2.applied, false, 'the blip never became visible');
  });

  it('leaves a device untouched when it is not observed this poll', () => {
    const prior = { 'A': { co2: { present: true, since: 0, applied: true } } };
    const { state, applied } = reconcileFeatures(prior, { 'B': { humidity: true } }, HOUR * 5);
    assert.equal(state.A.co2.applied, true, 'A is preserved, its clock not advanced');
    assert.equal(applied.A, undefined, 'A is not in this round\'s applied set');
    assert.ok(applied.B.has('humidity'));
  });

  it('does not mutate the prior state it was given', () => {
    const prior = { 'A': { co2: { present: true, since: 0, applied: true } } };
    reconcileFeatures(prior, { 'A': { co2: false } }, 10);
    assert.equal(prior.A.co2.present, true, 'input untouched');
    assert.equal(prior.A.co2.since, 0);
  });
});

describe('planThermostat', () => {
  const all = new Set(['co2', 'airQuality', 'occupancy']);

  it('full mode: control implied, sensor extras from applied + config', () => {
    const p = planThermostat(all, { mode: 'full' });
    assert.equal(p.mode, 'full');
    assert.equal(p.co2, true);
    assert.equal(p.airQuality, true);
    assert.equal(p.occupancy, 'occupancy');
    assert.equal(p.temperature, false, 'temp is in the tile, not a separate sensor');
    assert.equal(p.humidity, false);
  });

  it('full mode respects a disabled sensor extra', () => {
    assert.equal(planThermostat(all, { mode: 'full', co2: false }).co2, false);
  });

  it('control-only mode builds no sensor extras at all', () => {
    const p = planThermostat(all, { mode: 'control' });
    assert.equal(p.co2, false);
    assert.equal(p.airQuality, false);
    assert.equal(p.occupancy, 'off');
    assert.equal(p.temperature, false);
  });

  it('sensor mode exposes temp and humidity as toggleable sensors', () => {
    const p = planThermostat(all, { mode: 'sensor' });
    assert.equal(p.temperature, true);
    assert.equal(p.humidity, true);
    assert.equal(p.co2, true);
    assert.equal(p.occupancy, 'occupancy');
  });

  it('a feature not present is off whatever the config says', () => {
    const p = planThermostat(new Set(['occupancy']), { mode: 'full', co2: true });
    assert.equal(p.co2, false, 'config cannot enable a feature the device lacks');
    assert.equal(p.occupancy, 'occupancy');
  });

  it('occupancy mode passes through, and is off when not present', () => {
    assert.equal(planThermostat(all, { occupancy: 'both' }).occupancy, 'both');
    assert.equal(planThermostat(new Set(['co2']), { occupancy: 'both' }).occupancy, 'off');
  });

  it('defaults: full mode, everything present on', () => {
    const p = planThermostat(all, undefined);
    assert.equal(p.mode, 'full');
    assert.equal(p.enabled, true);
    assert.equal(p.co2, true);
  });
});

describe('planSensor', () => {
  const all = new Set(['temperature', 'humidity', 'occupancy', 'battery']);

  it('all present features default on', () => {
    const p = planSensor(all, undefined);
    assert.deepEqual(
      { t: p.temperature, h: p.humidity, b: p.battery, o: p.occupancy, e: p.enabled },
      { t: true, h: true, b: true, o: 'occupancy', e: true },
    );
  });

  it('honors individual disables', () => {
    const p = planSensor(all, { humidity: false, battery: false, occupancy: 'off' });
    assert.equal(p.humidity, false);
    assert.equal(p.battery, false);
    assert.equal(p.occupancy, 'off');
    assert.equal(p.temperature, true);
  });

  it('only exposes features the sensor actually reports', () => {
    const p = planSensor(new Set(['temperature']), undefined);
    assert.equal(p.temperature, true);
    assert.equal(p.humidity, false);
    assert.equal(p.battery, false);
    assert.equal(p.occupancy, 'off');
  });

  it('enabled follows the top-level flag', () => {
    assert.equal(planSensor(all, { enabled: false }).enabled, false);
  });
});

describe('occupancyServices', () => {
  it('maps the dropdown to the two services', () => {
    assert.deepEqual(occupancyServices('occupancy'), { occupancy: true, motion: false });
    assert.deepEqual(occupancyServices('both'), { occupancy: true, motion: true });
    assert.deepEqual(occupancyServices('motion'), { occupancy: false, motion: true });
    assert.deepEqual(occupancyServices('off'), { occupancy: false, motion: false });
  });
});
