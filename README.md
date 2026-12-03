# Resideo Connect for Homebridge

Honeywell Home and Resideo thermostats, and their wireless room sensors, in HomeKit.

**Pre-release. Not published, not usable yet.** Nothing works at this version.

## What this is for

This plugin talks to the **Resideo Connect** app's cloud — the app formerly called
First Alert. If your thermostat is registered in Resideo Connect, this is the plugin
for it.

If you are on the older Honeywell Home or Total Connect Comfort system, use
[`@homebridge-plugins/homebridge-resideo`](https://github.com/homebridge-plugins/homebridge-resideo)
instead. That plugin uses Resideo's official developer API, it is actively
maintained, and it covers devices this one cannot. The two are not alternatives to
each other — they talk to different clouds.

Registering a thermostat in Resideo Connect moves it off the older system
permanently, so a device belongs to one plugin or the other, never both.

## Thermostats

Resideo lists T5, T6, T9, T10, FocusPro X2S and S200, and ElitePRO X12 and S1200 as
working in the Resideo Connect app. This plugin builds what each device actually
reports rather than matching a model list, so it should work with any of them.

Directly tested on the **ElitePRO S1200**. Everything else is untested.

## What it exposes

Depends on the device, since the plugin only creates what the thermostat reports:

- Thermostat: mode, setpoints, temperature, humidity
- CO2 and air quality, on models with the sensor
- Occupancy, and motion if you turn it on
- Room sensors: temperature, humidity, occupancy, low battery

Emergency Heat shows as Heat, because HomeKit has no equivalent. Setting Heat from
HomeKit always sets normal heat, so returning to Emergency Heat has to be done in the
Resideo Connect app.

Temperature changes from HomeKit hold until the next period in your Resideo Connect
schedule, the same as turning the dial on the thermostat. If you have no schedule,
they hold indefinitely.

## Already using Matter?

The S1200 can pair with HomeKit directly over Matter. If it is paired that way and
this plugin is running, you get two thermostats in the Home app. Turn off the
thermostat for that device in the plugin settings to keep only the room sensors and
air quality.

## Requirements

- Homebridge 2.0 or newer
- Node 22.12, 24 or 26
- A Resideo Connect account with at least one thermostat

## Not affiliated with Resideo or Honeywell.
