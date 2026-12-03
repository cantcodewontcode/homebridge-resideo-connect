'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const {
  heatSetpoint, coolSetpoint, systemSwitch, CommandError,
} = require('../dist/api/commands.js');

describe('command builders', () => {
  it('builds a heat setpoint with its value and hold', () => {
    const c = heatSetpoint(70, 'TemporaryHold');
    assert.equal(c.command, 'heatSetpoint');
    assert.deepEqual(c.body, { SetpointStatus: 'TemporaryHold', SetpointValue: 70 });
  });

  it('builds a cool setpoint the same way', () => {
    const c = coolSetpoint(76, 'PermanentHold');
    assert.equal(c.command, 'coolSetpoint');
    assert.deepEqual(c.body, { SetpointStatus: 'PermanentHold', SetpointValue: 76 });
  });

  it('builds a system switch', () => {
    const c = systemSwitch('Heat');
    assert.equal(c.command, 'systemSwitch');
    assert.deepEqual(c.body, { SystemSwitchValue: 'Heat' });
  });

  it('does NOT put ChannelId in the body - the transport adds it', () => {
    // The whole guard is pointless if a builder could emit a ChannelId-only body.
    assert.equal('ChannelId' in heatSetpoint(70, 'NoHold').body, false);
  });
});

describe('the safety guard', () => {
  // The danger this exists for: a body that reaches the cloud without its value
  // fields is accepted and a default applied - a bare systemSwitch once turned a
  // live thermostat Off. A guard failure must be a thrown CommandError, never a
  // body that goes out missing a value.

  it('refuses a setpoint that is not a finite number', () => {
    assert.throws(() => heatSetpoint(NaN, 'TemporaryHold'), CommandError);
    assert.throws(() => coolSetpoint(Infinity, 'TemporaryHold'), CommandError);
  });

  it('refuses a setpoint value that slipped through as undefined', () => {
    // Simulates a bad conversion handing undefined to the builder.
    assert.throws(() => heatSetpoint(undefined, 'TemporaryHold'), CommandError);
  });

  it('refuses an empty hold status', () => {
    assert.throws(() => heatSetpoint(70, ''), CommandError);
  });

  it('refuses an empty system switch value', () => {
    assert.throws(() => systemSwitch(''), CommandError);
  });

  it('names the missing field, so a failure is diagnosable', () => {
    const error = (() => {
      try {
        systemSwitch(undefined);
      } catch (e) {
        return e;
      }
      return assert.fail('expected a throw');
    })();
    assert.ok(error instanceof CommandError);
    assert.match(error.message, /SystemSwitchValue/);
  });

  it('accepts zero as a real value, not a missing one', () => {
    // 0 is falsy; a naive guard using truthiness would reject a valid 0°F.
    assert.doesNotThrow(() => heatSetpoint(0, 'TemporaryHold'));
  });
});
