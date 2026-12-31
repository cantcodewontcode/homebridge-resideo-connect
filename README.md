# Resideo Connect for Homebridge

[![certified-by-homebridge](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/homebridge-resideo-connect.json&style=flat&logo=homebridge&logoColor=white&label=)](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge)

Homebridge plugin for Resideo Connect (formerly called First Alert), which brings Honeywell Home and Resideo thermostats, and their wireless room sensors, into HomeKit.


## What this plugin does

This plugin talks to the **Resideo Connect** cloud. If your thermostat is registered in Resideo Connect, this is the plugin for it.

If you are using the legacy Honeywell Home setup, or older Honeywell devices (such as the Lyric Round thermostat), you will want to use the [@homebridge-plugins/homebridge-resideo](https://github.com/homebridge-plugins/homebridge-resideo) Homebridge plugin instead.

Most newer Honeywell Home and Resideo thermostats can work with either system, but once they have been moved to Resideo Connect, they cannot be reverted to Honeywell Home.

### Supported Devices
A partial list of supported devices include:
* T5 and T6 thermostats
* T9 and T10 thermostats
* FocusPro X2S and S200 thermostats
* ElitePRO X12 and S1200 thermostats
* Supported room sensors for the above thermostats

**Please note:** This plugin has actively been tested against my own S1200 thermostat, and has also been evaluated against the known API structure of the T10 thermostat. It is believed to work against all supported Resideo Connect models.

## What this plugin enables

Most of the supported thermostats already work with HomeKit or Matter directly (and therefore can connect to your Apple Home environment). However, these integrations are often limited and missing key pieces. Here is the full feature list that this plugin brings:

* Basic thermostat functionality: Control the thermostats mode and temperature setpoint.
* Thermostat sensor data: temperature, humidity, occupancy, motion, CO2, VOC air quality
* Room sensor support, each with temperature, humidity, occupancy, low battery alerts

Each thermostat has a slightly different list of supported features, and this plugin is designed to detect the feature set and provide access to those features.

#### Current Limitations

* Apple Home doesn't have a concept of *Emergency Heat* or *Backup Heat* and only shows control for *Heat* mode. For setups with dual fuel or multi-stage heating, any current Heat setting shows as *Heat* and setting the mode to *Heat* always selects the basic Heat setting.
* Fan control in Apple Home is not designed for the three-way control of a furnace fan, and is not currently supported, although this might be considered for a future release.
* Other Resideo Connect devices, such as fire alarms and video doorbells, are not currently planned for support.
* Temperature changes made via Apple Home will always hold until the next scheduled period set in the Resideo Connect app's schedule. (If you don't use the scheduling feature, then they should stay until changed manually.)

#### Co-existence with native integrations:

Most of the supported thermostats already natively support HomeKit or Matter for Apple Home integration. However, many of those integrations are more limited in scope. (For example, the S1200 does not expose support for room sensors via Matter integration.)

When setting up this plugin, you can optionally disable the thermostat, exposing it only as a room sensor for its advanced metrics (such as reporting humidity, CO2 and VOC), as well as integrating room sensors. This allows you to maintain the officially-supported integration for the basic functionality, and this integration for the additional functionality (instead of showing two thermostats, for instance).

## Installation

Install from the Homebridge UI, or from the command line.

**Homebridge UI**
1. Open the Homebridge UI and go to the **Plugins** tab.
2. Search for **Resideo Connect**.
3. Click **Install**, then open the plugin's **Settings** to sign in.

**Command line**
```
npm install -g homebridge-resideo-connect
```

## Signing in

Resideo has no public developer API for Resideo Connect, so the plugin signs in through the same login the app uses. It is a one-time copy and paste:

1. Open the plugin **Settings**. It will show **Not signed in**.
2. Click **Open Resideo sign-in**. Resideo's login page opens in a new browser tab.
3. Sign in with your Resideo Connect email and password — the same ones you use in the app.
4. After you sign in, Resideo sends you to a page that looks blank or shows an error. That is expected. Copy the full address of that page from your browser's address bar.
5. Paste it into the box in the plugin settings and click **Finish sign-in**.
6. Restart Homebridge to pick up your devices.

Your password is never stored, and you never type it into Homebridge — you enter it only on Resideo's own sign-in page. The plugin keeps only the token Resideo returns, in Homebridge's storage folder.

## Configuration

Most settings live on a card for each device, which appears once Homebridge has run with the plugin:

* **Enable or disable** any thermostat or room sensor.
* **Thermostat mode** — full functionality, thermostat control only, or room sensor only (see co-existence above).
* **Per-sensor toggles** for the pieces a device reports: temperature, humidity, CO2, air quality, battery.
* **Occupancy** — occupancy, occupancy and motion, motion only, or off.

Only the data points a device actually reports are shown. If a thermostat starts or stops reporting something, the plugin picks it up on its own.

Advanced settings:

* **CO2 alert level** — where HomeKit starts reporting CO2 as abnormal.
* **Poll interval** — a fallback floor; live updates normally arrive in seconds over the push stream.
* **Feature change tolerance** — how long a reading must appear or disappear before its HomeKit tile is added or removed.

## Requirements

- Homebridge 2.0 or newer
- Node 22.12, 24 or 26
- A Resideo Connect account with at least one thermostat

## Troubleshooting

* **No devices appear.** Restart Homebridge after signing in — the plugin reads your account at startup.
* **A new sensor doesn't show in Apple Home.** Apple Home only reads an accessory's services when it is first added. If the plugin begins reporting something new (for example CO2 after a thermostat firmware update), disable that device in the plugin settings and restart Homebridge, then re-enable it and restart — this re-registers just that one accessory so Apple Home reads it afresh, without disturbing your other devices. If it still doesn't appear, remove and re-add the Resideo Connect bridge in the Home app.
* **Signed out unexpectedly.** Open the plugin settings and sign in again.

## Parting thoughts

If you encounter any bugs, please file a ticket here in GitHub.

This project is in no way affiliated with Honeywell, Resideo, or First Alert. We make no claims to the stability or functionality of this plugin for your home. Use at your own risk.
