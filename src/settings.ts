// the platform name users write in config.json, and the package name homebridge
// matches against. changing either breaks every existing install.
export const PLATFORM_NAME = 'ResideoConnect';
export const PLUGIN_NAME = 'homebridge-resideo-connect';

// rate limits on this API are unpublished. the dashboard project has run 300s
// against it for months without a 429; nothing goes below this.
export const POLL_FLOOR_SECONDS = 300;

// start of Honeywell's own "Medium" air quality band.
export const CO2_ABNORMAL_PPM_DEFAULT = 1000;

// A single 503 is almost always a transient blip, so it is logged quietly. Only
// after this many polls in a row come back 503 do we warn that Resideo may be down
// or the API may have moved - the one thing a user might need to act on.
export const UNAVAILABLE_ESCALATE_AFTER = 3;

// How long to wait after the last HomeKit change before writing, so a slider drag
// becomes one write at its final value rather than a burst along the way.
export const WRITE_DEBOUNCE_MS = 1500;

// A 202 is not confirmation the device applied the change (it applies in ~1-10s),
// so read the state back this long after a write. The stream usually beats this
// with a push; this covers a disabled stream and a silently-ignored write.
export const WRITE_READBACK_MS = 8000;

// Every setpoint write establishes a hold - the API cannot change a setpoint
// without one. TemporaryHold reverts at the next schedule period, so a user's
// Resideo schedule keeps working and a home with no schedule holds indefinitely.
export const WRITE_HOLD = 'TemporaryHold' as const;
