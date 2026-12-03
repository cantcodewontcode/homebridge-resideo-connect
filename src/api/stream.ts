import type { Logger } from '../logger';

/**
 * The Azure SignalR push feed, as a change trigger.
 *
 * This is where the plugin deliberately parts from the reference implementation.
 * The dashboard merges the feed's partial deltas into a shadow - a job full of
 * traps: keys renamed between push and REST, a `Sensor` header that is off by one,
 * and a no-clobber rule whose every slip zeroes a field. It does that because it
 * builds a time series and needs the exact pushed numbers.
 *
 * HomeKit does not. It needs to be current, not to record history. So this client
 * reads only the SHAPE of the traffic - that an event arrived, and for which device
 * - and never the values inside. An event means "re-read this device now", handed
 * back through onChange, where the plugin's own tested REST path produces the new
 * state. None of the delta-merge hazards can reach us, because we never parse a
 * delta.
 *
 * The connection itself is the hard part, and that is faithful to the reference.
 * The feed is a LEASE with a fixed ~12-minute life that heartbeats do not extend,
 * so staying live means tearing down and rebuilding before it expires. And it fails
 * in four distinct ways, three loud and one silent:
 *
 *   1. the socket drops          -> onclose/onerror; reconnect.
 *   2. the socket stalls         -> no frames for STALL_TIMEOUT; reconnect.
 *   3. the feed expires          -> proactive reconnect before the deadline.
 *   4. the subscribe is rejected -> the nasty one. The socket stays open and the
 *      server keeps pinging, so it looks healthy to every check while delivering
 *      nothing. Only a type-3 completion frame whose invocationId matches a
 *      subscribe we sent reveals it.
 */

const RS = '\x1e'; // SignalR frame delimiter
const HANDSHAKE = `${JSON.stringify({ protocol: 'json', version: 1 })}${RS}`;
const PING = `${JSON.stringify({ type: 6 })}${RS}`;

const PING_INTERVAL_MS = 15_000;
const STALL_TIMEOUT_MS = 45_000;
const FEED_TTL_FALLBACK_MS = 600_000; // 10 min, used until a push tells us the real expiry
const FEED_RECONNECT_MARGIN_MS = 120_000; // rebuild this long before the lease ends
const TICK_MS = 1_000;
const BACKOFF_START_MS = 5_000;
const BACKOFF_MAX_MS = 300_000;
const CONNECT_TIMEOUT_MS = 30_000;

// Coalesce a burst of pushes into one re-read. The cloud emits several events for
// one physical change (a setpoint touch moves Setpoint, OperationStatus and the
// displayed values), and each would otherwise be its own REST read.
const CHANGE_DEBOUNCE_MS = 2_000;

/**
 * The slice of a WebSocket this client uses. A real `WebSocket` satisfies it, and
 * so does a fake one in a test, which is the whole reason it is named - the failure
 * modes below are the kind of logic that has to be driven deterministically rather
 * than watched for over twelve-minute live cycles.
 */
export interface StreamSocket {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

export type SocketFactory = (url: string) => StreamSocket;

const defaultConnect: SocketFactory = (url) => new WebSocket(url) as unknown as StreamSocket;

export interface StreamHooks {
  /** Distinct location node ids to subscribe to. Usually one. */
  locations: () => string[];
  /** Negotiate and return a wss:// URL. */
  negotiate: () => Promise<string>;
  /** Re-read everything. Called on every (re)connect, before the feed is activated. */
  resync: () => Promise<void>;
  /** Start the values feed. Reading /priority per device is what actually does it. */
  activate: () => Promise<void>;
  /** A device changed, or undefined to mean "something did; re-read all". Debounced. */
  onChange: (deviceId: string | undefined) => void;
  /** Health transitions, for logging. */
  onHealth: (up: boolean, detail: string) => void;
}

interface SignalRFrame {
  type?: number;
  target?: string;
  invocationId?: string;
  error?: string;
  arguments?: unknown[];
}

export class StreamClient {
  private ws?: StreamSocket;
  private tick?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;

  private stopped = true;
  // A generation number so a late event from a socket we have already torn down
  // cannot drive a reconnect for the socket that replaced it.
  private generation = 0;

  private handshakeAcked = false;
  private readonly subscribeIds = new Set<string>();
  private invocationN = 0;

  private lastFrame = 0;
  private lastPing = 0;
  private feedExpiry = 0;
  private fatal?: string;
  private plannedReconnect = false;
  private backoff = BACKOFF_START_MS;
  private connected = false;
  // Whether we have told the plugin the feed is up. Kept separate from `connected`
  // so a routine lease renewal - which briefly drops `connected` - stays silent,
  // while a real outage and recovery is announced.
  private announced = false;

  private readonly pendingChanges = new Set<string>();
  private changeAll = false;
  private changeTimer?: NodeJS.Timeout;

  constructor(
    private readonly hooks: StreamHooks,
    private readonly log: Logger,
    private readonly connect_: SocketFactory = defaultConnect,
  ) {}

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    this.teardownSocket();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (this.changeTimer) {
      clearTimeout(this.changeTimer);
      this.changeTimer = undefined;
    }
  }

  // --- connection -------------------------------------------------------

  private connect(): void {
    if (this.stopped) {
      return;
    }
    this.generation += 1;
    const gen = this.generation;
    this.handshakeAcked = false;
    this.subscribeIds.clear();
    this.fatal = undefined;

    void this.hooks
      .negotiate()
      .then((url) => {
        if (gen !== this.generation) {
          return; // superseded while negotiating
        }
        this.openSocket(url, gen);
      })
      .catch((error: unknown) => {
        this.fail(gen, `negotiate: ${(error as Error).message}`);
      });
  }

  private openSocket(url: string, gen: number): void {
    let ws: StreamSocket;
    try {
      ws = this.connect_(url);
    } catch (error) {
      this.fail(gen, `socket: ${(error as Error).message}`);
      return;
    }
    this.ws = ws;

    // If the handshake never completes, treat it as a failed connect rather than
    // hanging on a half-open socket forever.
    const openTimeout = setTimeout(() => {
      if (gen === this.generation && !this.handshakeAcked) {
        this.fail(gen, 'handshake timed out');
      }
    }, CONNECT_TIMEOUT_MS);
    openTimeout.unref?.();

    ws.addEventListener('open', () => {
      if (gen === this.generation) {
        ws.send(HANDSHAKE);
      }
    });
    ws.addEventListener('message', (event: { data?: unknown }) => {
      if (gen === this.generation) {
        this.onMessage(event.data, gen);
      }
    });
    ws.addEventListener('error', () => {
      clearTimeout(openTimeout);
      this.fail(gen, 'socket error');
    });
    ws.addEventListener('close', () => {
      clearTimeout(openTimeout);
      this.fail(gen, 'socket closed');
    });
  }

  private onMessage(data: unknown, gen: number): void {
    const text = typeof data === 'string' ? data : '';
    if (!text) {
      return; // SignalR's JSON protocol is text; anything else is not ours
    }
    this.lastFrame = Date.now();

    for (const frame of text.split(RS)) {
      if (!frame) {
        continue;
      }
      if (!this.handshakeAcked) {
        // The first frame is the handshake response: {} on success, or an object
        // with an error.
        const obj = parse(frame);
        if (obj && typeof obj.error === 'string' && obj.error) {
          this.fail(gen, `handshake: ${obj.error}`);
          return;
        }
        this.handshakeAcked = true;
        void this.afterHandshake(gen);
        continue;
      }
      this.handleFrame(frame, gen);
    }
  }

  private async afterHandshake(gen: number): Promise<void> {
    const now = Date.now();
    this.lastFrame = now;
    this.lastPing = now;
    this.feedExpiry = now + FEED_TTL_FALLBACK_MS;

    const locations = this.hooks.locations();
    if (locations.length === 0) {
      this.fail(gen, 'no location to subscribe to');
      return;
    }
    for (const node of locations) {
      this.subscribeIds.add(this.sendInvocation('SubscribeSignalRV2', [node]));
    }

    // Resync before activation: the plugin needs a current baseline, and the
    // priority reads in activate() are what light the feed up.
    try {
      await this.hooks.resync();
    } catch (error) {
      this.log.warn(`Stream resync failed: ${(error as Error).message}`);
    }
    if (gen !== this.generation) {
      return;
    }

    try {
      await this.hooks.activate();
    } catch (error) {
      this.log.warn(`Stream activation failed: ${(error as Error).message}`);
    }
    if (gen !== this.generation) {
      return;
    }

    this.connected = true;
    this.backoff = BACKOFF_START_MS; // a clean connect clears the penalty
    if (!this.announced) {
      this.announced = true;
      this.health(true, 'streaming');
    }
    this.startTick(gen);
  }

  private handleFrame(frame: string, gen: number): void {
    const obj = parse(frame);
    if (!obj) {
      return;
    }
    switch (obj.type) {
      case 6: // server keepalive
        return;
      case 3: // completion of one of our invocations
        if (obj.error && obj.invocationId && this.subscribeIds.has(obj.invocationId)) {
          // Failure mode 4. Fatal, because nothing else will ever notice.
          this.fatal = `subscribe rejected: ${obj.error}`;
          this.fail(gen, this.fatal);
        }
        return;
      case 1:
        if (obj.target === 'events') {
          for (const arg of obj.arguments ?? []) {
            this.dispatch(arg);
          }
        }
        return;
      default:
        return;
    }
  }

  private dispatch(arg: unknown): void {
    const notif = typeof arg === 'string' ? parse(arg) : (arg as Record<string, unknown> | undefined);
    if (!notif || typeof notif !== 'object') {
      return;
    }
    if ((notif as { NotificationType?: unknown }).NotificationType !== 'LiveFeedEvent') {
      return; // schedule and change-request confirmations carry no state we show
    }
    const body = ((notif as { Body?: Record<string, unknown> }).Body) ?? {};
    this.noteExpiry(body.SubscriptionExpiration);
    this.queueChange((notif as { DeviceId?: unknown }).DeviceId);
  }

  // --- the periodic checks ----------------------------------------------

  private startTick(gen: number): void {
    this.stopTick();
    this.tick = setInterval(() => {
      if (gen !== this.generation) {
        return;
      }
      this.onTick(gen);
    }, TICK_MS);
    this.tick.unref?.();
  }

  private onTick(gen: number): void {
    const now = Date.now();

    if (this.fatal) {
      this.fail(gen, this.fatal);
      return;
    }
    if (now - this.lastFrame > STALL_TIMEOUT_MS) {
      // Server pings alone would keep this from firing, so nothing at all arrived.
      this.fail(gen, 'no frames; stalled');
      return;
    }
    if (now - this.lastPing > PING_INTERVAL_MS) {
      try {
        this.ws?.send(PING);
      } catch {
        this.fail(gen, 'ping failed');
        return;
      }
      this.lastPing = now;
    }
    if (now > this.feedExpiry - FEED_RECONNECT_MARGIN_MS) {
      // The lease is nearly up and cannot be renewed in place. A planned rebuild,
      // not a failure, so it must not be penalised with backoff.
      this.plannedReconnect = true;
      this.log.debug?.('Stream feed lease renewing.');
      this.fail(gen, 'feed lease renewing');
    }
  }

  private noteExpiry(iso: unknown): void {
    if (typeof iso !== 'string') {
      return;
    }
    const ts = Date.parse(iso);
    if (Number.isNaN(ts)) {
      return;
    }
    // The cloud sometimes stamps a push with an expiry already in the past. Taken
    // at face value that forces a reconnect on the very next tick, and since every
    // push carries one, the client would rebuild every few seconds forever. Discard
    // anything at or inside the margin; a genuine, later stamp still shortens the
    // window.
    if (ts <= Date.now() + FEED_RECONNECT_MARGIN_MS) {
      return;
    }
    this.feedExpiry = ts;
  }

  // --- change coalescing ------------------------------------------------

  private queueChange(deviceId: unknown): void {
    if (typeof deviceId === 'string' && deviceId) {
      this.pendingChanges.add(deviceId);
    } else {
      this.changeAll = true;
    }
    if (this.changeTimer) {
      return;
    }
    this.changeTimer = setTimeout(() => {
      this.changeTimer = undefined;
      this.flushChanges();
    }, CHANGE_DEBOUNCE_MS);
    this.changeTimer.unref?.();
  }

  private flushChanges(): void {
    const all = this.changeAll;
    const ids = [...this.pendingChanges];
    this.changeAll = false;
    this.pendingChanges.clear();

    if (all || ids.length === 0) {
      this.hooks.onChange(undefined);
      return;
    }
    for (const id of ids) {
      this.hooks.onChange(id);
    }
  }

  // --- plumbing ---------------------------------------------------------

  private sendInvocation(target: string, args: unknown[]): string {
    this.invocationN += 1;
    const invocationId = String(this.invocationN);
    this.ws?.send(`${JSON.stringify({ type: 1, invocationId, target, arguments: args })}${RS}`);
    return invocationId;
  }

  /** Every failure path funnels here: tear down, report, and schedule a rebuild. */
  private fail(gen: number, reason: string): void {
    if (gen !== this.generation) {
      return; // a stale handler; the current socket is unaffected
    }
    this.generation += 1; // invalidate any other handler still holding `gen`
    this.teardownSocket();

    const planned = this.plannedReconnect;
    this.plannedReconnect = false;

    if (this.connected) {
      this.connected = false;
      // A planned lease renewal is expected and routine, so it is not announced as
      // an outage. A real drop is, and clears `announced` so recovery is announced.
      if (!planned) {
        this.announced = false;
        this.health(false, reason);
      }
    } else if (!planned) {
      this.log.debug?.(`Stream not connected: ${reason}`);
    }

    if (this.stopped) {
      return;
    }

    const delay = planned ? 0 : this.backoff;
    if (!planned) {
      this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS);
    }

    this.retryTimer = setTimeout(() => this.connect(), delay);
    this.retryTimer.unref?.();
  }

  private teardownSocket(): void {
    this.stopTick();
    const ws = this.ws;
    this.ws = undefined;
    if (ws) {
      try {
        ws.close();
      } catch {
        // closing is best effort
      }
    }
  }

  private stopTick(): void {
    if (this.tick) {
      clearInterval(this.tick);
      this.tick = undefined;
    }
  }

  private health(up: boolean, detail: string): void {
    try {
      this.hooks.onHealth(up, detail);
    } catch {
      // a logging hook must never take the stream down
    }
  }
}

function parse(frame: string): SignalRFrame | undefined {
  try {
    const obj = JSON.parse(frame) as unknown;
    return obj && typeof obj === 'object' ? (obj as SignalRFrame) : undefined;
  } catch {
    return undefined;
  }
}
