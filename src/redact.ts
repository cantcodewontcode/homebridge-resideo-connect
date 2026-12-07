/**
 * Replace identifying values with stable placeholders before a diagnostic snapshot
 * is written to disk, so a serial, a MAC or a room name never lands in a capture
 * file or a pasted bug report. The same value reads as the same placeholder
 * everywhere, so the structure and the relationships stay legible; only the
 * identifiers are gone. Pure (value in, value out) so it can be unit tested.
 */

// Keys whose string values are identifying. Matched case-insensitively. Over-
// matching only costs readability, so the list leans inclusive.
const REDACTED_KEYS = new Set([
  'name', 'displayname', 'roomname',
  'email', 'emailaddress', 'firstname', 'lastname',
  'serial', 'serialnumber', 'deviceserial',
  'deviceid', 'macaddress', 'macid', 'mac',
  'ssid', 'userid', 'username',
  'locationid', 'locationname',
  'apikey', 'token', 'accesstoken', 'refreshtoken',
  'latitude', 'longitude', 'address', 'street', 'city', 'zipcode', 'postalcode',
]);

export function redact(value: unknown): unknown {
  const seen = new Map<string, string>();

  const placeholderFor = (key: string, raw: string): string => {
    const bucket = key.toUpperCase();
    const id = `${bucket}|${raw}`;
    let placeholder = seen.get(id);
    if (placeholder === undefined) {
      const used = [...seen.keys()].filter((k) => k.startsWith(`${bucket}|`)).length;
      placeholder = `[${bucket}_${used + 1}]`;
      seen.set(id, placeholder);
    }
    return placeholder;
  };

  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      return node.map(walk);
    }
    if (node !== null && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        if (REDACTED_KEYS.has(key.toLowerCase()) && typeof val === 'string' && val.trim() !== '') {
          out[key] = placeholderFor(key, val);
        } else {
          out[key] = walk(val);
        }
      }
      return out;
    }
    return node;
  };

  return walk(value);
}
