'use strict';
// node --test  (zero dependencies, no network: node:https and dns are faked)
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { getJson, assertApiOk, makeIpv4FirstLookup, DEFAULT_ATTEMPT_TIMEOUT_MS } = require('../zai-http');

// A fake node:https and a fake dns. Records what the request was given.
function transport({ statusCode = 200, chunks = ['{"code":200}'], failWith = null, fireTimeout = false } = {}) {
  const calls = [];
  const lookups = [];
  const timeouts = [];
  const https = {
    request(url, opts, onResponse) {
      calls.push({ url, opts });
      const req = new EventEmitter();
      req.destroy = (err) => setImmediate(() => req.emit('error', err || new Error('destroyed')));
      req.setTimeout = (ms, fn) => {
        timeouts.push(ms);
        if (fireTimeout) {
          setImmediate(fn);
        }
        return req;
      };
      req.end = () => {
        if (failWith) {
          setImmediate(() => req.emit('error', failWith));
          return;
        }
        if (fireTimeout) {
          return;
        }
        setImmediate(() => {
          const res = new EventEmitter();
          res.statusCode = statusCode;
          res.setEncoding = () => {};
          onResponse(res);
          setImmediate(() => {
            for (const chunk of chunks) {
              res.emit('data', chunk);
            }
            res.emit('end');
          });
        });
      };
      return req;
    },
  };
  const dns = {
    lookup(host, opts, cb) {
      lookups.push({ host, opts });
      setImmediate(() => cb(null, [{ address: '1.2.3.4', family: 4 }, { address: '::1', family: 6 }]));
    },
  };
  return { calls, lookups, timeouts, deps: { https, dns } };
}

test('getJson: url, headers, IPv4-first lookup and the attempt timeout reach https.request; body is parsed', async () => {
  const t = transport({ chunks: ['{"code":', '200}'] });
  const json = await getJson('https://example.invalid/q', { headers: { Authorization: 'k' }, timeoutMs: 15000 }, t.deps);
  assert.deepEqual(json, { code: 200 });
  assert.equal(t.calls.length, 1);
  const { url, opts } = t.calls[0];
  assert.equal(url, 'https://example.invalid/q');
  assert.deepEqual(opts.headers, { Authorization: 'k' });
  assert.equal(opts.autoSelectFamilyAttemptTimeout, DEFAULT_ATTEMPT_TIMEOUT_MS);
  assert.equal(typeof opts.lookup, 'function');
  // The lookup hands net.connect the whole list, IPv4 first.
  const list = await new Promise((resolve, reject) =>
    opts.lookup('example.invalid', { all: true }, (e, a) => (e ? reject(e) : resolve(a))),
  );
  assert.deepEqual(list.map((x) => x.family), [4, 6]);
  assert.equal(t.lookups[0].opts.order, 'ipv4first');
  assert.equal(t.lookups[0].opts.all, true);
});

test('getJson: a custom attempt timeout is honoured', async () => {
  const t = transport();
  await getJson('https://example.invalid/', { attemptTimeoutMs: 5000 }, t.deps);
  assert.equal(t.calls[0].opts.autoSelectFamilyAttemptTimeout, 5000);
});

test('getJson: HTTP errors carry the status, 401 names the key', async () => {
  await assert.rejects(
    getJson('https://example.invalid/', {}, transport({ statusCode: 401, chunks: ['{}'] }).deps),
    /HTTP 401 \(invalid key\)/,
  );
  await assert.rejects(getJson('https://example.invalid/', {}, transport({ statusCode: 500, chunks: ['oops'] }).deps), /HTTP 500$/);
  await assert.rejects(getJson('https://example.invalid/', {}, transport({ statusCode: 302 }).deps), /HTTP 302$/);
});

test('getJson: broken JSON is an error, not a crash', async () => {
  await assert.rejects(getJson('https://example.invalid/', {}, transport({ chunks: ['<html>'] }).deps), /invalid JSON/);
});

test('getJson: socket errors pass through, a stalled request times out', async () => {
  const boom = new Error('ECONNRESET');
  await assert.rejects(getJson('https://example.invalid/', {}, transport({ failWith: boom }).deps), boom);
  const t = transport({ fireTimeout: true });
  await assert.rejects(getJson('https://example.invalid/', { timeoutMs: 4321 }, t.deps), /timeout/);
  assert.equal(t.timeouts[0], 4321);
});

test('lookup wrapper: array shape with all:true, legacy shape otherwise, errors pass through', async () => {
  const dns = {
    lookup: (host, opts, cb) => setImmediate(() => cb(null, [{ address: '1.2.3.4', family: 4 }, { address: '::1', family: 6 }])),
  };
  const lookup = makeIpv4FirstLookup(dns);
  const all = await new Promise((res, rej) => lookup('h', { all: true }, (e, a) => (e ? rej(e) : res(a))));
  assert.deepEqual(all.map((x) => x.address), ['1.2.3.4', '::1']);
  const legacy = await new Promise((res, rej) => lookup('h', {}, (e, a, f) => (e ? rej(e) : res([a, f]))));
  assert.deepEqual(legacy, ['1.2.3.4', 4]);
  const enotfound = new Error('ENOTFOUND');
  const failing = makeIpv4FirstLookup({ lookup: (host, opts, cb) => setImmediate(() => cb(enotfound)) });
  await assert.rejects(
    new Promise((res, rej) => failing('h', { all: true }, (e, a) => (e ? rej(e) : res(a)))),
    enotfound,
  );
});

test('assertApiOk: the verdict is code in the body, not the HTTP status', () => {
  assert.deepEqual(assertApiOk({ code: 200, success: true }), { code: 200, success: true });
  assert.deepEqual(assertApiOk({}), {});
  assert.deepEqual(assertApiOk(null), null);
  assert.throws(() => assertApiOk({ code: 1000, msg: '身份验证失败' }), /z\.ai code 1000 \(invalid key\)/);
  assert.throws(() => assertApiOk({ code: 401 }), /z\.ai code 401 \(invalid key\)/);
  assert.throws(() => assertApiOk({ code: 500 }), /z\.ai code 500$/);
  assert.throws(() => assertApiOk({ code: 200, success: false }), /z\.ai code 200$/);
});
