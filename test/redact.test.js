'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { redact } = require('../dist/redact.js');

describe('redact', () => {
  it('replaces identifying values with stable placeholders', () => {
    const out = redact({ name: 'Adam Bedroom', deviceId: 'ABC123' });
    assert.equal(out.name, '[NAME_1]');
    assert.equal(out.deviceId, '[DEVICEID_1]');
  });

  it('gives the same value the same placeholder, a different value the next one', () => {
    const out = redact({
      rooms: [
        { name: 'Kitchen' },
        { name: 'Kitchen' },
        { name: 'Office' },
      ],
    });
    assert.equal(out.rooms[0].name, '[NAME_1]');
    assert.equal(out.rooms[1].name, '[NAME_1]');
    assert.equal(out.rooms[2].name, '[NAME_2]');
  });

  it('leaves non-identifying keys untouched', () => {
    const out = redact({ name: 'Den', IndoorTemperature: 71, Online: true });
    assert.equal(out.IndoorTemperature, 71);
    assert.equal(out.Online, true);
  });

  it('only redacts string values; numbers and empties pass through', () => {
    const out = redact({ serial: 0, mac: '', name: '  ' });
    assert.equal(out.serial, 0);
    assert.equal(out.mac, '');
    assert.equal(out.name, '  ');
  });

  it('matches keys case-insensitively and walks nested structures', () => {
    const out = redact({ Device: { SerialNumber: 'SN-9', inner: [{ MacAddress: 'aa:bb' }] } });
    assert.equal(out.Device.SerialNumber, '[SERIALNUMBER_1]');
    assert.equal(out.Device.inner[0].MacAddress, '[MACADDRESS_1]');
  });

  it('keys bucket independently, so a serial and a name never collide', () => {
    const out = redact({ a: { name: 'x' }, b: { serial: 'x' } });
    assert.equal(out.a.name, '[NAME_1]');
    assert.equal(out.b.serial, '[SERIAL_1]');
  });

  it('passes primitives and null through unchanged', () => {
    assert.equal(redact(null), null);
    assert.equal(redact(42), 42);
    assert.equal(redact('plain'), 'plain');
  });
});
