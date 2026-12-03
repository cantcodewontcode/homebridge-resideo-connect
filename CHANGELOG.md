# Changelog

## [0.9.0] - 2026-12-03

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
- Read-only mode reports everything without controlling the thermostat.

### Updates
- Live updates arrive in seconds over the Resideo push stream, with polling as a fallback.
