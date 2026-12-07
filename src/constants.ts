// Values baked into the Resideo Connect app. None of these is a per-user secret:
// the Auth0 client is a public native-app client, and the APIM key is an Azure
// gateway constant identical for every user of the app.
//
// They are constants, not configuration, because changing one does not produce a
// working client - it produces a rejected request. The one thing that genuinely
// moves is the API host, which is why that alone is overridable in config.

export const AUTH0_BASE = 'https://login.resideo.com';
export const AUTH0_CLIENT_ID = 'SRmiA7CaYi1JgivDZdzzoZu4X5VBogGt';
export const AUTH0_AUDIENCE = 'https://resideo-prod.auth0.com/api/v2/';
export const AUTH0_SCOPE = 'openid profile email offline_access';

// The https twin of the app's iOS custom scheme. Both are registered callbacks on
// the Auth0 client (verified 2026-12-03: an unlisted redirect_uri is bounced to
// myid.resideo.com/auth-error, this one proceeds to login). We use the https one
// because a desktop browser CAN follow it: after sign-in it lands on this URL -
// a harmless 404 page - with ?code=&state= in the address bar, where the user can
// read it. The custom scheme produced the same code but behind a redirect no
// desktop browser can follow, which is what forced the old devtools paste.
//
// The redirect_uri sent at the token exchange must match the one sent at
// /authorize exactly, so this single constant feeds both.
export const AUTH0_REDIRECT_URI =
  'https://login.resideo.com/ios/com.resideo.firstalert/callback';

// Auth0 telemetry header the app sends. Auth0 accepts the exchange without it, but
// sending what the app sends keeps our traffic unremarkable.
export const AUTH0_CLIENT_HEADER =
  'eyJ2ZXJzaW9uIjoiMS4xNC4wIiwibmFtZSI6ImF1dGgwLWZsdXR0ZXIiLCJlbnYiOnsiY29yZSI6IjIuMTAuMCIsImlPUyI6IjI2LjEiLCJzd2lmdCI6IjUueCJ9fQ';

export const AUTH0_TOKEN_USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)';

// Data plane. The host moved in September 2026 and will move again; see
// ResideoConnectConfig.baseUrl.
export const API_BASE_DEFAULT = 'https://api.ha.resideo.com/ris-public-api/api';
export const API_HOST_DEFAULT = 'https://api.ha.resideo.com';
export const APIM_SUBSCRIPTION_KEY = 'b60885e8a9b44680a29ea1f03452878a';
export const APP_USER_AGENT = 'First Alert/2440 CFNetwork/3860.600.12 Darwin/25.5.0';

export const SIGNALR_NEGOTIATE_PATH =
  '/ds-notification-service/Hub/negotiate?negotiateVersion=1';

// Every write body carries this. A body without it is rejected.
export const WRITE_CHANNEL_ID = 'ds-notification-service';

// Token file in the Homebridge storage directory. 0644 like every other
// Homebridge-managed file - see the credentials note in CLAUDE.md.
export const TOKEN_FILENAME = 'resideo-connect-tokens.json';

// Auth0's own browser-side telemetry header, sent only on the username/password
// POST. The classic Universal Login page sends this value, not the app's; the
// endpoint behaves differently without it.
export const AUTH0_CLIENT_BROWSER = 'eyJuYW1lIjoiYXV0aDAuanMtdWxwIiwidmVyc2lvbiI6IjkuMTMuMiJ9';

// Required fields on the username/password POST. The connection is the Auth0
// database name; a wrong value is rejected rather than defaulted.
export const AUTH0_TENANT = 'resideo-prod';
export const AUTH0_CONNECTION = 'Username-Password-Authentication';

// Discovered-device list the plugin writes for the settings UI to read. The UI
// cannot discover devices itself without rotating the shared token.
export const INVENTORY_FILENAME = 'resideo-connect-inventory.json';

// Per-feature presence history for the tolerance window. Plugin-written, in the
// Homebridge storage directory like the token and inventory files.
export const FEATURES_FILENAME = 'resideo-connect-features.json';

// Redacted snapshot of the last poll's raw payloads, for a bug report. Written
// already redacted (see redact.ts), so no raw serials or names sit on disk.
export const CAPTURE_FILENAME = 'resideo-connect-capture.json';
