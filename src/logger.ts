/**
 * The slice of homebridge's Logging that the shared modules actually use.
 *
 * The settings-UI server runs as its own process with no homebridge API at all,
 * and it needs the same token code the plugin uses. Depending on this instead of
 * `Logging` is what lets both callers share it; homebridge's Logging satisfies it
 * structurally, so the platform passes its logger unchanged.
 */
export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  debug(message: string): void;
}
