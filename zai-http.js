'use strict';
// The quota request: node:https instead of the global fetch.
//
// Node's fetch (undici) and net.connect with autoSelectFamily give the first
// resolved address 250 ms before racing the next one. api.z.ai resolves to
// two IPv4 and two IPv6 addresses, there is usually no IPv6 route, and the
// z.ai edge sits ~300 ms away: every attempt was aborted at 250 ms and the
// request died with ETIMEDOUT (2026-12-12; curl to the same URL was fine).
// So: IPv4 first, and a human attempt timeout.
//
// The monitor endpoint answers HTTP 200 even when the key is dead — the
// verdict is in the body (`code`: 401 expired, 1000 deleted). assertApiOk
// turns that into an error; before, a dead key rendered as a green "0%".

const https = require('https');
const dns = require('dns');

const DEFAULT_ATTEMPT_TIMEOUT_MS = 3000;

// dns.lookup for net.connect: all addresses, IPv4 before IPv6. Answers both
// shapes — the array one (options.all, used with autoSelectFamily) and the
// legacy (address, family) one.
function makeIpv4FirstLookup(dnsImpl) {
  return function ipv4FirstLookup(hostname, options, callback) {
    dnsImpl.lookup(hostname, { ...options, all: true, order: 'ipv4first' }, (err, addresses) => {
      if (err) {
        callback(err);
      } else if (options && options.all) {
        callback(null, addresses);
      } else {
        const first = addresses[0];
        callback(null, first ? first.address : undefined, first ? first.family : undefined);
      }
    });
  };
}

// GET url → parsed JSON. Rejects with Error('HTTP 401 (invalid key)'),
// Error('invalid JSON'), Error('timeout') or the socket error.
function getJson(url, { headers, timeoutMs, attemptTimeoutMs = DEFAULT_ATTEMPT_TIMEOUT_MS } = {}, deps = { https, dns }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (fn, arg) => {
      if (!settled) {
        settled = true;
        fn(arg);
      }
    };
    const req = deps.https.request(
      url,
      { headers, lookup: makeIpv4FirstLookup(deps.dns), autoSelectFamilyAttemptTimeout: attemptTimeoutMs },
      (res) => {
        const status = res.statusCode || 0;
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('error', (err) => settle(reject, err));
        res.on('end', () => {
          if (status < 200 || status >= 300) {
            settle(reject, new Error(`HTTP ${status}${status === 401 ? ' (invalid key)' : ''}`));
            return;
          }
          try {
            settle(resolve, JSON.parse(body));
          } catch {
            settle(reject, new Error('invalid JSON'));
          }
        });
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', (err) => settle(reject, err));
    req.end();
  });
}

// HTTP 200 is not a success on its own here: the verdict is `code` in the body.
function assertApiOk(json) {
  const code = json && typeof json.code === 'number' ? json.code : 200;
  if (code !== 200 || (json && json.success === false)) {
    throw new Error(`z.ai code ${code}${code === 401 || code === 1000 ? ' (invalid key)' : ''}`);
  }
  return json;
}

module.exports = { getJson, assertApiOk, makeIpv4FirstLookup, DEFAULT_ATTEMPT_TIMEOUT_MS };
