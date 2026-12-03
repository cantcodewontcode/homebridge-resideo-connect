'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('node:test');

const { interpretLoginResponse, LoginError } = require('../dist/auth/login.js');

// assert.throws returns undefined, so it cannot be used to inspect the error.
const typed = (fn) => {
  const error = thrown(fn);
  assert.ok(error instanceof LoginError, `expected a LoginError, got ${error}`);
  return error;
};

const thrown = (fn) => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return assert.fail('expected a LoginError');
};

const form = (wresult, wctx) =>
  '<html><body><form method="post" name="hiddenform" action="https://login.resideo.com/login/callback">'
  + `<input type="hidden" name="wa" value="wsignin1.0" /><input type="hidden" name="wresult" value="${wresult}" />`
  + (wctx === undefined ? '' : `<input type="hidden" name="wctx" value="${wctx}" />`)
  + '</form></body></html>';

describe('interpretLoginResponse', () => {
  it('pulls both hidden fields out of the self-submitting form', () => {
    const fields = interpretLoginResponse(200, form('assertion-blob', 'ctx-blob'));
    assert.equal(fields.wresult, 'assertion-blob');
    assert.equal(fields.wctx, 'ctx-blob');
  });

  it('treats wctx as optional', () => {
    assert.equal(interpretLoginResponse(200, form('assertion-blob')).wctx, '');
  });

  it('unescapes the entities Auth0 puts in those values', () => {
    const fields = interpretLoginResponse(200, form('a&amp;b&quot;c&lt;d&gt;e&#39;f', 'x&amp;y'));
    assert.equal(fields.wresult, 'a&b"c<d>e\'f');
    assert.equal(fields.wctx, 'x&y');
  });

  it('unescapes &amp; last, so an escaped entity survives', () => {
    // "&amp;lt;" is a literal "&lt;", not a "<". Replacing &amp; first would turn
    // it into one.
    assert.equal(interpretLoginResponse(200, form('a&amp;lt;b')).wresult, 'a&lt;b');
  });

  it('reports a wrong password as a wrong password, not a server error', () => {
    const error = typed(() => interpretLoginResponse(401, JSON.stringify({ code: 'invalid_user_password' })));
    assert.match(error.message, /Incorrect email or password/);
    assert.equal(error.blocked, false);
  });

  it('recognizes a wrong password from the body text when there is no code', () => {
    const error = typed(() => interpretLoginResponse(401, '<p>Wrong email or password.</p>'));
    assert.match(error.message, /Incorrect email or password/);
  });

  it('reads the error from any of the keys Auth0 uses', () => {
    for (const key of ['code', 'name', 'error']) {
      const error = typed(() => interpretLoginResponse(400, JSON.stringify({ [key]: 'too_many_attempts' })));
      assert.equal(error.blocked, true, key);
    }
  });

  it('marks a captcha as blocked, because only a browser can answer one', () => {
    const error = typed(() => interpretLoginResponse(400, JSON.stringify({ code: 'invalid_captcha' })));
    assert.equal(error.blocked, true);
    assert.match(error.message, /captcha/);
  });

  it('marks two-factor as blocked rather than as a bad password', () => {
    const error = typed(() => interpretLoginResponse(403, JSON.stringify({ code: 'mfa_required' })));
    assert.equal(error.blocked, true);
  });

  it('marks a 200 with no wresult as blocked - the New Universal Login case', () => {
    const error = typed(() => interpretLoginResponse(200, '<html><body><div id="root"></div></body></html>'));
    assert.equal(error.blocked, true);
    assert.match(error.message, /changed its sign-in page/);
  });

  it('passes an unrecognized failure through with its description', () => {
    const error = typed(() => interpretLoginResponse(500, JSON.stringify({ code: 'kaboom', description: 'it broke' })));
    assert.equal(error.blocked, false);
    assert.match(error.message, /it broke/);
  });

  it('still says something useful when a failure carries no detail at all', () => {
    const error = typed(() => interpretLoginResponse(502, ''));
    assert.match(error.message, /HTTP 502/);
  });
});
