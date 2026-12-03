// the platform name users write in config.json, and the package name homebridge
// matches against. changing either breaks every existing install.
export const PLATFORM_NAME = 'ResideoConnect';
export const PLUGIN_NAME = 'homebridge-resideo-connect';

// rate limits on this API are unpublished. the dashboard project has run 300s
// against it for months without a 429; nothing goes below this.
export const POLL_FLOOR_SECONDS = 300;

// start of Honeywell's own "Medium" air quality band.
export const CO2_ABNORMAL_PPM_DEFAULT = 1000;
