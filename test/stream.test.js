'use strict';

const assert = require('node:assert/strict');
const { describe, it, beforeEach, afterEach, mock } = require('node:test');

const { StreamClient } = require('../dist/api/stream.js');

const RS = '\x1e';
const frame = (obj) => JSON.stringify(obj) + RS;
const flush = () => new Promise((resolve) => setImmediate(resolve));

// A stand-in WebSocket the test drives by hand. Records what the client sends and
// lets the test deliver frames, an open, or a close on cue.
class FakeSocket {
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.closed = false;
    this.listeners = new Map();
    FakeSocket.instances.push(this);
  }

  send(data) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
  }

  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  emit(type, event) {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(event);
    }
  }

  // Walk the socket from fresh through to a live, activated feed.
  static async bringUp(hooks) {
    const log = { info() {}, warn() {}, error() {}, debug() {} };
    FakeSocket.instances = [];
    const client = new StreamClient(hooks, log, (url) => new FakeSocket(url));
    client.start();
    await flush(); // negotiate resolves, socket is created
    const socket = FakeSocket.instances.at(-1);
    socket.emit('open', {});
    socket.emit('message', { data: '{}' + RS }); // handshake ack
    await flush();
    await flush(); // afterHandshake: resync then activate
    return { client, socket };
  }
}

const baseHooks = (over = {}) => ({
  locations: () => ['loc-1'],
  negotiate: () => Promise.resolve('ws://fake/feed'),
  resync: () => Promise.resolve(),
  activate: () => Promise.resolve(),
  onChange: () => {},
  onHealth: () => {},
  ...over,
});

describe('StreamClient', () => {
  beforeEach(() => {
    FakeSocket.instances = [];
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  });
  afterEach(() => {
    mock.timers.reset();
  });

  it('handshakes, subscribes to the location, and activates', async () => {
    let activated = false;
    const { socket } = await FakeSocket.bringUp(baseHooks({
      activate: () => { activated = true; return Promise.resolve(); },
    }));

    assert.equal(socket.sent[0], '{"protocol":"json","version":1}' + RS, 'sends handshake first');
    const subscribe = socket.sent.map((s) => JSON.parse(s.replace(RS, '')))
      .find((m) => m.target === 'SubscribeSignalRV2');
    assert.ok(subscribe, 'sends a subscribe');
    assert.deepEqual(subscribe.arguments, ['loc-1'], 'subscribes to the location node');
    assert.ok(activated, 'activates the feed');
  });

  it('detects a rejected subscribe - the silent failure - and reconnects', async () => {
    const { socket } = await FakeSocket.bringUp(baseHooks());
    const subscribe = socket.sent.map((s) => JSON.parse(s.replace(RS, '')))
      .find((m) => m.target === 'SubscribeSignalRV2');

    // A type-3 completion carrying an error for OUR subscribe. The socket is still
    // open and healthy-looking; only this frame reveals the feed will never deliver.
    socket.emit('message', { data: frame({ type: 3, invocationId: subscribe.invocationId, error: 'denied' }) });

    assert.ok(socket.closed, 'tears the dead socket down');
    mock.timers.tick(5000); // the backoff before the first retry
    await flush();
    assert.equal(FakeSocket.instances.length, 2, 'builds a fresh socket');
  });

  it('ignores a type-3 completion that is not our subscribe', async () => {
    const { socket } = await FakeSocket.bringUp(baseHooks());
    socket.emit('message', { data: frame({ type: 3, invocationId: '999', error: 'unrelated' }) });
    assert.equal(socket.closed, false, 'a stranger\'s completion does not take the feed down');
  });

  it('coalesces a burst of events into one re-read per device', async () => {
    const changes = [];
    const { socket } = await FakeSocket.bringUp(baseHooks({
      onChange: (id) => changes.push(id),
    }));

    const event = (deviceId) => frame({
      type: 1,
      target: 'events',
      arguments: [JSON.stringify({ NotificationType: 'LiveFeedEvent', DeviceId: deviceId, Body: {} })],
    });
    // Three pushes for one device inside the debounce window.
    socket.emit('message', { data: event('ABC123') });
    socket.emit('message', { data: event('ABC123') });
    socket.emit('message', { data: event('ABC123') });
    assert.deepEqual(changes, [], 'nothing fires before the debounce elapses');

    mock.timers.tick(2000);
    await flush();
    assert.deepEqual(changes, ['ABC123'], 'one re-read for the whole burst');
  });

  it('reconnects when no frame arrives for the stall timeout', async () => {
    const { socket } = await FakeSocket.bringUp(baseHooks());
    assert.equal(socket.closed, false);

    mock.timers.tick(46_000); // past STALL_TIMEOUT with nothing delivered
    assert.ok(socket.closed, 'a stalled socket is torn down');
    await flush();
    mock.timers.tick(5000);
    await flush();
    assert.equal(FakeSocket.instances.length, 2, 'and rebuilt');
  });

  it('ignores a pushed expiry that is already in the past', async () => {
    const { socket } = await FakeSocket.bringUp(baseHooks());
    const past = new Date(Date.now() - 60_000).toISOString();
    const event = frame({
      type: 1,
      target: 'events',
      arguments: [JSON.stringify({
        NotificationType: 'LiveFeedEvent', DeviceId: 'X',
        Body: { SubscriptionExpiration: past },
      })],
    });
    socket.emit('message', { data: event });
    // A naive client would renew immediately and storm. This one must not: advancing
    // a few seconds past the event should NOT have torn the socket down.
    mock.timers.tick(3000);
    assert.equal(socket.closed, false, 'a stale expiry does not trigger a reconnect storm');
  });
});
