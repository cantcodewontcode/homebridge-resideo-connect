import { createHash, randomBytes } from 'node:crypto';

import {
  AUTH0_AUDIENCE,
  AUTH0_BASE,
  AUTH0_CLIENT_HEADER,
  AUTH0_CLIENT_ID,
  AUTH0_REDIRECT_URI,
  AUTH0_SCOPE,
} from '../constants';

export interface PkcePair {
  // kept in memory only, until the paste comes back. never written to disk:
  // a verifier on disk outliving its authorize request is a liability with no use.
  verifier: string;
  state: string;
  authorizeUrl: string;
}

function base64url(buf: Buffer): string {
  return buf.toString('base64url');
}

export function createPkcePair(): PkcePair {
  const verifier = base64url(randomBytes(32));
  const state = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());

  const params = new URLSearchParams({
    client_id: AUTH0_CLIENT_ID,
    response_type: 'code',
    redirect_uri: AUTH0_REDIRECT_URI,
    audience: AUTH0_AUDIENCE,
    scope: AUTH0_SCOPE,
    code_challenge_method: 'S256',
    code_challenge: challenge,
    state,
    prompt: 'login',
    max_age: '0',
    signUpUrl: 'https://myid.resideo.com/sign-up?userType=consumer',
    auth0Client: AUTH0_CLIENT_HEADER,
  });

  return {
    verifier,
    state,
    authorizeUrl: `${AUTH0_BASE}/authorize?${params.toString()}`,
  };
}

export class PasteError extends Error {}

/**
 * Pull the authorization code out of whatever the user pasted.
 *
 * They are pasting the address bar of a browser that failed to open a custom
 * scheme, so be generous about the surrounding shape and strict about the two
 * things that matter: the state must match, and there must be a code.
 */
export function extractCode(pasted: string, expectedState: string): string {
  const trimmed = pasted.trim();
  if (!trimmed) {
    throw new PasteError('Nothing pasted.');
  }

  // URL() rejects nothing useful here - the custom scheme parses fine - but a
  // user may paste a bare query string, or a URL with the fragment mangled.
  const query = trimmed.includes('?') ? trimmed.slice(trimmed.indexOf('?') + 1) : trimmed;
  const params = new URLSearchParams(query);

  const error = params.get('error');
  if (error) {
    const description = params.get('error_description');
    throw new PasteError(description ? `${error}: ${description}` : error);
  }

  const state = params.get('state');
  if (!state) {
    throw new PasteError('That URL has no state value. Copy the whole address, including everything after the "?".');
  }
  if (state !== expectedState) {
    throw new PasteError('That URL is from a different sign-in attempt. Start again.');
  }

  const code = params.get('code');
  if (!code) {
    throw new PasteError('That URL has no authorization code in it.');
  }

  return code;
}
