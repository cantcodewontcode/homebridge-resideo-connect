'use strict';

// Settings-UI backend. Plain CommonJS: this file is not compiled, it is shipped
// as-is and run by the Homebridge UI in its own short-lived child process.
//
// It reuses the plugin's compiled auth code rather than reimplementing it, so the
// PKCE and token-rotation rules have exactly one implementation and it is the
// tested one.

const { HomebridgePluginUiServer, RequestError } = require('@homebridge/plugin-ui-utils');

const { createPkcePair, extractCode, PasteError } = require('../dist/auth/pkce.js');
const { LoginError, passwordLogin } = require('../dist/auth/login.js');
const { TokenStore } = require('../dist/auth/store.js');
const { NeedsReauthError, TokenManager } = require('../dist/auth/tokens.js');

// This process is started when the settings modal opens and killed when it
// closes, so the verifier lives exactly as long as one sign-in attempt. That is
// the right lifetime - a verifier outliving its authorize request is a liability
// with no use - but it does mean closing the modal mid-flow abandons the attempt,
// which the page says plainly.
let pending = null;

// The UI server has no homebridge Logging. Nothing here should be chatty, and
// nothing may log a code or a token, so this deliberately drops everything but
// warnings and errors.
const log = {
  debug() {},
  info() {},
  warn: (message) => console.warn(`[resideo-connect-ui] ${message}`),
  error: (message) => console.error(`[resideo-connect-ui] ${message}`),
};

class ResideoConnectUiServer extends HomebridgePluginUiServer {
  constructor() {
    super();

    this.store = new TokenStore(this.homebridgeStoragePath);
    this.tokens = new TokenManager(this.store, log);

    this.onRequest('/status', () => this.status());
    this.onRequest('/inventory', () => this.inventory());
    this.onRequest('/sign-in', (payload) => this.signIn(payload));
    this.onRequest('/authorize-url', () => this.authorizeUrl());
    this.onRequest('/finish', (payload) => this.finish(payload));
    this.onRequest('/sign-out', () => this.signOut());

    // must be last: tells the UI the server is accepting requests
    this.ready();
  }

  status() {
    return {
      signedIn: this.store.read() !== undefined,
      awaitingPaste: pending !== null,
    };
  }

  // The device list the running plugin writes after each poll. The UI cannot
  // discover devices itself: a second API client would rotate the shared refresh
  // token and strand the plugin. Empty until the plugin has polled once.
  inventory() {
    const fs = require('node:fs');
    const path = require('node:path');
    const file = path.join(this.homebridgeStoragePath, 'resideo-connect-inventory.json');
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return { thermostats: [], sensors: [], updatedAt: null };
    }
  }

  /**
   * Email and password, exchanged for a token here and never written anywhere.
   * `blocked` tells the page to stop offering this path and open the paste one.
   */
  async signIn(payload) {
    const email = typeof payload?.email === 'string' ? payload.email : '';
    const password = typeof payload?.password === 'string' ? payload.password : '';

    let result;
    try {
      result = await passwordLogin(email, password);
    } catch (error) {
      if (error instanceof LoginError) {
        throw new RequestError(error.message, { blocked: error.blocked === true });
      }
      throw error;
    }

    try {
      await this.tokens.exchangeCode(result.code, result.verifier);
    } catch (error) {
      throw new RequestError(`Could not complete sign-in: ${error.message}`);
    }

    pending = null;
    return { signedIn: true };
  }

  authorizeUrl() {
    pending = createPkcePair();
    return { url: pending.authorizeUrl };
  }

  async finish(payload) {
    if (!pending) {
      throw new RequestError('That sign-in attempt has expired. Start again from step 1.');
    }

    const pasted = typeof payload?.pasted === 'string' ? payload.pasted : '';

    let code;
    try {
      code = extractCode(pasted, pending.state);
    } catch (error) {
      if (error instanceof PasteError) {
        // The user's own mistake, and recoverable: keep the pending attempt alive
        // so they can paste again without redoing the browser step.
        throw new RequestError(error.message);
      }
      throw error;
    }

    try {
      await this.tokens.exchangeCode(code, pending.verifier);
    } catch (error) {
      if (error instanceof NeedsReauthError) {
        pending = null;
        throw new RequestError(`${error.message} Start again from step 1.`);
      }
      // A network failure leaves the code unused but it is single-use and the
      // attempt is no longer trustworthy, so do not invite a retry of the paste.
      pending = null;
      throw new RequestError(`Could not complete sign-in: ${error.message}`);
    }

    pending = null;
    return { signedIn: true };
  }

  signOut() {
    this.store.clear();
    pending = null;
    return { signedIn: false };
  }
}

new ResideoConnectUiServer();
