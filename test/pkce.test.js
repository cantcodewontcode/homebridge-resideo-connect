'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

const { createPkcePair, extractCode, PasteError } = require('../dist/auth/pkce.js');

function challengeFrom(url) {
  return new URL(url).searchParams.get('code_challenge');
}

test('the challenge is a real S256 of the verifier', () => {
  const pair = createPkcePair();
  const expected = createHash('sha256').update(pair.verifier).digest('base64url');
  assert.equal(challengeFrom(pair.authorizeUrl), expected);
  assert.equal(new URL(pair.authorizeUrl).searchParams.get('code_challenge_method'), 'S256');
});

test('the authorize URL carries what Auth0 needs', () => {
  const params = new URL(createPkcePair().authorizeUrl).searchParams;
  assert.equal(params.get('response_type'), 'code');
  // offline_access is what yields a refresh token. Without it the plugin would
  // need re-authorizing every hour.
  assert.match(params.get('scope'), /offline_access/);
  // The https twin of the app's custom scheme. A desktop browser can follow it,
  // so the code lands in the address bar rather than behind an un-followable
  // custom-scheme redirect. Both are registered callbacks on the Auth0 client.
  assert.equal(
    params.get('redirect_uri'),
    'https://login.resideo.com/ios/com.resideo.firstalert/callback',
  );
});

test('verifier and state are fresh every time', () => {
  const a = createPkcePair();
  const b = createPkcePair();
  assert.notEqual(a.verifier, b.verifier);
  assert.notEqual(a.state, b.state);
});

test('a pasted redirect yields its code', () => {
  const { state } = createPkcePair();
  const pasted = `com.resideo.firstalert://login.resideo.com/ios/com.resideo.firstalert/callback?code=abc123&state=${state}`;
  assert.equal(extractCode(pasted, state), 'abc123');
});

test('a bare query string is accepted too', () => {
  assert.equal(extractCode('?code=xyz&state=S', 'S'), 'xyz');
  assert.equal(extractCode('code=xyz&state=S', 'S'), 'xyz');
});

test('surrounding whitespace from a copy-paste is tolerated', () => {
  assert.equal(extractCode('  \n code=xyz&state=S \n ', 'S'), 'xyz');
});

test('a mismatched state is refused', () => {
  assert.throws(() => extractCode('code=abc&state=OTHER', 'MINE'), PasteError);
});

test('a missing code is refused', () => {
  assert.throws(() => extractCode('state=S', 'S'), PasteError);
});

test('an error in the redirect is surfaced, not swallowed', () => {
  assert.throws(
    () => extractCode('error=access_denied&error_description=User+said+no&state=S', 'S'),
    (err) => err instanceof PasteError && /access_denied/.test(err.message),
  );
});

test('nothing pasted is refused', () => {
  assert.throws(() => extractCode('   ', 'S'), PasteError);
});
