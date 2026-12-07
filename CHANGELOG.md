# Changelog

## [0.9.4] - 2026-12-07

### Fixed
- Declare the `supports-hap` transport keyword, and move the config schema's `required` to the object-level array form, satisfying the Homebridge verification checks.

## [0.9.3] - 2026-12-07

### Added
- A "Copy a diagnostic for a bug report" button in the settings page. It captures a snapshot of your devices with serials, names, MACs and network details already replaced with placeholders.
- Thermostat changes made from HomeKit are now logged to the console.

### Changed
- A brief Resideo 503 is logged quietly now; the warning that the service may be down or moved appears only if it persists across several polls.

## [0.9.2] - 2026-12-03

First public release. Directly tested on the ElitePRO S1200, and built to work with any Resideo Connect thermostat and its room sensors by exposing whatever each device reports.

### Thermostats
- Mode and temperature setpoint control from HomeKit. A change holds until the next period in your Resideo Connect schedule.
- Temperature, humidity, occupancy, motion, CO2 and VOC air quality, on the models that report them.

### Room sensors
- One accessory per wireless sensor, with temperature, humidity, occupancy and low-battery.

### Setup and settings
- Sign in by authorizing in the browser and pasting the result back. Your password is never stored; only the returned token is kept, in Homebridge's storage folder.
- Per-device settings: enable or disable each device, pick a thermostat mode (full, thermostat only, or room sensor only), toggle individual sensors, and choose how occupancy is reported.
- Only the data points a device actually reports are shown, and the plugin adds or removes them on its own as a device's reporting changes.

### Updates
- Live updates arrive in seconds over the Resideo push stream, with polling as a fallback.
