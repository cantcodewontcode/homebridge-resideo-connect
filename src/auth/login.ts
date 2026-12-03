import {
  AUTH0_AUDIENCE,
  AUTH0_BASE,
  AUTH0_CLIENT_BROWSER,
  AUTH0_CLIENT_ID,
  AUTH0_CONNECTION,
  AUTH0_REDIRECT_URI,
  AUTH0_SCOPE,
  AUTH0_TENANT,
  AUTH0_TOKEN_USER_AGENT,
} from '../constants';
import { createPkcePair } from './pkce';

/**
 * Sign in with an email and password, without a browser.
 *
 * This drives Auth0's classic Universal Login the way its own login page does:
 * six requests, a CSRF cookie, and a self-submitting form whose hidden fields are
 * scraped out of the HTML. That is as fragile as it sounds, which is why the
 * authorize-and-paste flow stays. If Resideo moves this tenant to New Universal
 * Login, the `_csrf` cookie and the `wresult` field both disappear, and both
 * absences are reported as `blocked` so the UI can send the user to paste instead.
 *
 * The password is used for the duration of one POST and is never stored, logged or
 * returned. What comes back is an authorization code, exchanged by TokenManager on
 * exactly the same path a pasted code takes.
 */

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 10;

/**
 * `blocked` means the password path cannot succeed for this account right now, no
 * matter how the user retries it: a captcha has been raised, the account is locked
 * out, a second factor is required, or the tenant is not running the login page
 * this flow understands. Only a real browser can get past any of those, so the UI
 * promotes the paste flow rather than inviting another attempt.
 */
export class LoginError extends Error {
  constructor(
    message: string,
    readonly blocked = false,
  ) {
    super(message);
    this.name = 'LoginError';
  }
}

export interface LoginResult {
  code: string;
  verifier: string;
}

/**
 * The cookies for one sign-in attempt, and nothing else.
 *
 * Node has no cookie jar and this needs one cookie, so this is it. It is created
 * per attempt and discarded with the attempt, so no session outlives the password
 * that opened it.
 */
class CookieJar {
  private readonly jar = new Map<string, string>();

  absorb(response: Response): void {
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(';')[0] ?? '';
      const eq = pair.indexOf('=');
      if (eq > 0) {
        this.jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    }
  }

  get(name: string): string | undefined {
    return this.jar.get(name);
  }

  header(): string {
    return [...this.jar].map(([name, value]) => `${name}=${value}`).join('; ');
  }
}

/**
 * One request, with the jar applied and updated.
 *
 * Redirects are followed by hand rather than by fetch, because fetch exposes only
 * the final response's headers - so a `Set-Cookie` on an intermediate hop, which is
 * exactly where `_csrf` arrives, would be dropped on the floor.
 */
async function hop(jar: CookieJar, url: string, init: RequestInit): Promise<Response> {
  const cookies = jar.header();
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      redirect: 'manual',
      headers: {
        'User-Agent': AUTH0_TOKEN_USER_AGENT,
        ...(cookies ? { Cookie: cookies } : {}),
        ...init.headers,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new LoginError(`Could not reach Resideo sign-in: ${(error as Error).message}`);
  }
  jar.absorb(response);
  return response;
}

/** Follow redirects to the end, keeping every cookie set along the way. */
async function follow(jar: CookieJar, url: string, init: RequestInit): Promise<Response> {
  let current = url;
  for (let n = 0; n <= MAX_REDIRECTS; n += 1) {
    // Only the first request carries the method and body; a followed redirect is
    // always a GET, which is all this flow needs it to be.
    const response = await hop(jar, current, n === 0 ? init : {});
    const location = response.headers.get('location');
    if (response.status < 300 || response.status > 399 || !location) {
      return response;
    }
    current = new URL(location, current).toString();
  }
  throw new LoginError('Resideo sign-in redirected too many times.');
}

function locationOf(response: Response, base: string, step: string): string {
  if (response.status < 300 || response.status > 399) {
    throw new LoginError(`Resideo sign-in failed at the ${step} step (HTTP ${response.status}).`);
  }
  const location = response.headers.get('location');
  if (!location) {
    throw new LoginError(`Resideo sign-in returned no redirect at the ${step} step.`);
  }
  return new URL(location, base).toString();
}

interface Auth0Error {
  code: string;
  description: string;
}

/** Auth0 names its errors in several different keys depending on the endpoint. */
function auth0Error(body: string): Auth0Error {
  let parsed: Record<string, unknown> = {};
  try {
    const json = JSON.parse(body) as unknown;
    if (json && typeof json === 'object') {
      parsed = json as Record<string, unknown>;
    }
  } catch {
    // An HTML body is normal here; fall through to the text match below.
  }

  const pick = (...keys: string[]): string => {
    for (const key of keys) {
      const value = parsed[key];
      if (typeof value === 'string' && value) {
        return value;
      }
    }
    return '';
  };

  let code = pick('code', 'name', 'error');
  if (!code && /Wrong email or password|invalid_grant/i.test(body)) {
    code = 'invalid_credentials';
  }
  return { code, description: pick('description', 'error_description', 'message') };
}

const BAD_CREDENTIALS = new Set([
  'invalid_credentials',
  'invalid_user_password',
  'invalid_grant',
  'invalid_password',
]);

// Each of these needs a real browser, so each one hands the user to the paste flow.
const BLOCKED: Record<string, string> = {
  invalid_captcha: 'Resideo is asking for a captcha, which only a browser can answer.',
  captcha_required: 'Resideo is asking for a captcha, which only a browser can answer.',
  too_many_attempts: 'Resideo has temporarily locked sign-in after too many attempts.',
  blocked_user: 'Resideo has blocked this account from signing in.',
  mfa_required: 'This account uses two-factor authentication.',
  unauthorized: 'Resideo would not complete sign-in for this account.',
};

export interface LoginFields {
  wresult: string;
  wctx: string;
}

/**
 * Read the username/password response: either the signed assertion a browser
 * would post onward, or the reason it did not get one.
 *
 * Pure, and the only part of this flow that is, which is why it is the part with
 * tests. It is also the part most likely to break without notice - a tenant moved
 * to New Universal Login returns a perfectly healthy 200 with no `wresult` in it.
 */
export function interpretLoginResponse(status: number, body: string): LoginFields {
  const { code, description } = auth0Error(body);

  if (BAD_CREDENTIALS.has(code)) {
    throw new LoginError('Incorrect email or password.');
  }
  const blocked = BLOCKED[code];
  if (blocked) {
    throw new LoginError(blocked, true);
  }
  if (status < 200 || status > 299) {
    const detail = description || code;
    throw new LoginError(
      detail
        ? `Resideo rejected the sign-in: ${detail}`
        : `Resideo rejected the sign-in (HTTP ${status}).`,
    );
  }

  // The success body is a form a browser would submit immediately. We submit it
  // instead, which means scraping its two hidden fields.
  const wresult = /name="wresult"\s+value="([^"]+)"/.exec(body)?.[1];
  if (!wresult) {
    throw new LoginError(
      'Resideo has changed its sign-in page, so signing in with a password no longer works here.',
      true,
    );
  }
  const wctx = /name="wctx"\s+value="([^"]+)"/.exec(body)?.[1];

  return { wresult: unescapeHtml(wresult), wctx: wctx ? unescapeHtml(wctx) : '' };
}

export async function passwordLogin(email: string, password: string): Promise<LoginResult> {
  if (!email.trim() || !password) {
    throw new LoginError('Enter your Resideo Connect email and password.');
  }

  const pkce = createPkcePair();
  const jar = new CookieJar();

  // 1. Start the authorize request the app would start, and take Auth0's own state
  //    out of the redirect. The login page is keyed to that value, not to ours.
  const authorize = await hop(jar, pkce.authorizeUrl, { method: 'GET' });
  const loginPage = locationOf(authorize, AUTH0_BASE, 'authorize');
  const auth0State = new URL(loginPage).searchParams.get('state');
  if (!auth0State) {
    throw new LoginError('Resideo sign-in did not start a login session.', true);
  }

  // Auth0 serves New Universal Login under /u/. Verified 2026-12-03: this tenant
  // does, so everything below this line is unreachable in production and is kept
  // only because the endpoints it drives are what the tenant would fall back to.
  //
  // This check has to be here rather than at the `_csrf` test below, because the
  // legacy /login endpoint still answers and still sets that cookie on a New ULP
  // tenant. Without it the flow walks all the way to /usernamepassword/login and
  // reports Auth0's own "Invalid state", which blames the wrong thing entirely.
  if (new URL(loginPage).pathname.startsWith('/u/')) {
    throw new LoginError(
      'Resideo\'s sign-in page does not accept a password from outside a browser. Use browser sign-in below.',
      true,
    );
  }

  // 2. Load the login page, for its CSRF cookie and nothing else.
  const page = await follow(jar, `${AUTH0_BASE}/login?state=${encodeURIComponent(auth0State)}`, {
    method: 'GET',
  });
  if (!page.ok) {
    throw new LoginError(`Resideo's sign-in page returned HTTP ${page.status}.`);
  }
  const csrf = jar.get('_csrf');
  if (!csrf) {
    throw new LoginError(
      'Resideo has changed its sign-in page, so signing in with a password no longer works here.',
      true,
    );
  }

  // 3. The password, once.
  const credentials = await follow(jar, `${AUTH0_BASE}/usernamepassword/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/html',
      Origin: AUTH0_BASE,
      'Auth0-Client': AUTH0_CLIENT_BROWSER,
    },
    body: JSON.stringify({
      client_id: AUTH0_CLIENT_ID,
      redirect_uri: AUTH0_REDIRECT_URI,
      tenant: AUTH0_TENANT,
      response_type: 'code',
      scope: AUTH0_SCOPE,
      audience: AUTH0_AUDIENCE,
      _csrf: csrf,
      state: auth0State,
      _intstate: 'deprecated',
      username: email.trim(),
      password,
      connection: AUTH0_CONNECTION,
    }),
  });

  const fields = interpretLoginResponse(credentials.status, await credentials.text());

  const form = new URLSearchParams({ wa: 'wsignin1.0', wresult: fields.wresult });
  if (fields.wctx) {
    form.set('wctx', fields.wctx);
  }

  // 4. Submit it, which turns the signed assertion into a resumable authorize.
  const callback = await hop(jar, `${AUTH0_BASE}/login/callback`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: AUTH0_BASE,
    },
    body: form.toString(),
  });
  const resume = locationOf(callback, AUTH0_BASE, 'callback');

  // 5. Resume it. This redirect is the one a phone would hand to the app.
  const resumed = await hop(jar, resume, { method: 'GET' });
  const redirect = locationOf(resumed, AUTH0_BASE, 'resume');
  const params = new URL(redirect).searchParams;

  const code = params.get('code');
  if (!code) {
    const detail = params.get('error_description') ?? params.get('error') ?? '';
    throw new LoginError(
      detail ? `Resideo did not complete sign-in: ${detail}` : 'Resideo did not return an authorization code.',
    );
  }
  // Checked against OUR state, not Auth0's: this is the value we would have
  // verified had the user pasted this same redirect in by hand.
  if (params.get('state') !== pkce.state) {
    throw new LoginError('Resideo returned a sign-in for a different attempt.');
  }

  return { code, verifier: pkce.verifier };
}

/** The five entities Auth0 escapes in those hidden fields. No DOM here to do it. */
function unescapeHtml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(?:39|x27);/g, '\'')
    .replace(/&amp;/g, '&');
}
