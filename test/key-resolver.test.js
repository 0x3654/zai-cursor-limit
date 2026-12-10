'use strict';
// node --test  (zero dependencies, fixtures live in the OS temp dir)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveApiKey, readJsonFile } = require('../key-resolver');

const ZAI = 'https://api.z.ai/api/anthropic';
const ZAI_CN = 'https://open.bigmodel.cn/api/anthropic';
const OTHER = 'https://api.anthropic.com';

// A fake HOME with the given Claude Code user settings, plus fresh env.
function home(json) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-cursor-limit-'));
  if (json !== undefined) {
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), typeof json === 'string' ? json : JSON.stringify(json));
  }
  return dir;
}

function project(root, json) {
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude', 'settings.json'), JSON.stringify(json));
}

function noEnv() {
  return {};
}

test('Claude Code user settings: the key Claude Code uses for z.ai', () => {
  const h = home({ env: { ANTHROPIC_AUTH_TOKEN: 'k-claude', ANTHROPIC_BASE_URL: ZAI } });
  assert.deepEqual(resolveApiKey({ setting: '', env: noEnv(), home: h }), {
    key: 'k-claude',
    source: 'Claude Code settings',
  });
});

test('Claude Code settings win over the legacy setting and over the environment', () => {
  const h = home({ env: { ANTHROPIC_AUTH_TOKEN: 'k-claude', ANTHROPIC_BASE_URL: ZAI } });
  const got = resolveApiKey({ setting: 'k-setting', env: { ZAI_API_KEY: 'k-env' }, home: h });
  assert.equal(got.key, 'k-claude');
});

test('a token for another provider is never taken to z.ai', () => {
  const h = home({ env: { ANTHROPIC_AUTH_TOKEN: 'k-anthropic', ANTHROPIC_BASE_URL: OTHER } });
  assert.equal(resolveApiKey({ setting: '', env: noEnv(), home: h }), null);
  // Without a base URL it is not a z.ai key either.
  const h2 = home({ env: { ANTHROPIC_AUTH_TOKEN: 'k-unknown' } });
  assert.equal(resolveApiKey({ setting: '', env: noEnv(), home: h2 }), null);
});

test('project settings override the user ones; a non-z.ai project falls back to the user ones', () => {
  const h = home({ env: { ANTHROPIC_AUTH_TOKEN: 'k-user', ANTHROPIC_BASE_URL: ZAI } });
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-cursor-limit-ws-'));
  project(ws, { env: { ANTHROPIC_AUTH_TOKEN: 'k-project' } });
  assert.equal(resolveApiKey({ setting: '', env: noEnv(), home: h, workspaceFolders: [ws] }).key, 'k-project');

  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-cursor-limit-ws-'));
  project(other, { env: { ANTHROPIC_AUTH_TOKEN: 'k-other', ANTHROPIC_BASE_URL: OTHER } });
  const two = resolveApiKey({ setting: '', env: noEnv(), home: h, workspaceFolders: [other] });
  assert.equal(two, null, 'the project switched providers: the user token does not follow');
  const three = resolveApiKey({ setting: '', env: noEnv(), home: h, workspaceFolders: [other, ws] });
  assert.equal(three.key, 'k-project');
});

test('project-local settings override the shared project ones', () => {
  const h = home({ env: { ANTHROPIC_AUTH_TOKEN: 'k-user', ANTHROPIC_BASE_URL: ZAI } });
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-cursor-limit-ws-'));
  project(ws, { env: { ANTHROPIC_AUTH_TOKEN: 'k-project' } });
  fs.writeFileSync(path.join(ws, '.claude', 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'k-local' } }));
  assert.equal(resolveApiKey({ setting: '', env: noEnv(), home: h, workspaceFolders: [ws] }).key, 'k-local');
});

test('comments and trailing commas in a settings file are tolerated', () => {
  const h = home(`{\n  // comment\n  "env": {\n    "ANTHROPIC_AUTH_TOKEN": "k-relaxed",\n    "ANTHROPIC_BASE_URL": "${ZAI}", // https://api.z.ai stays intact\n  },\n}\n`);
  assert.equal(resolveApiKey({ setting: '', env: noEnv(), home: h }).key, 'k-relaxed');
});

test('a broken settings file is skipped, not fatal', () => {
  const h = home('{ "env": { "ANTHROPIC_AUTH_TOKEN": "k-unclosed", ');
  assert.equal(readJsonFile(path.join(h, '.claude', 'settings.json')), null);
  assert.deepEqual(resolveApiKey({ setting: 'k-setting', env: noEnv(), home: h }), {
    key: 'k-setting',
    source: 'zaiCursorLimit.apiKey',
  });
});

test('ANTHROPIC_API_KEY works when AUTH_TOKEN is absent', () => {
  const h = home({ env: { ANTHROPIC_API_KEY: 'k-apikey', ANTHROPIC_BASE_URL: ZAI_CN } });
  assert.equal(resolveApiKey({ setting: '', env: noEnv(), home: h }).key, 'k-apikey');
});

test('environment: ZAI_API_KEY first, then ANTHROPIC_AUTH_TOKEN with a z.ai base URL', () => {
  const h = home();
  assert.deepEqual(resolveApiKey({ setting: '', env: { ZAI_API_KEY: 'k-zai' }, home: h }), {
    key: 'k-zai',
    source: 'env ZAI_API_KEY',
  });
  assert.deepEqual(resolveApiKey({ setting: '', env: { ANTHROPIC_AUTH_TOKEN: 'k-pair', ANTHROPIC_BASE_URL: ZAI }, home: h }), {
    key: 'k-pair',
    source: 'env ANTHROPIC_AUTH_TOKEN',
  });
  assert.equal(resolveApiKey({ setting: '', env: { ANTHROPIC_AUTH_TOKEN: 'k-pair', ANTHROPIC_BASE_URL: OTHER }, home: h }), null);
  assert.equal(resolveApiKey({ setting: '', env: { ANTHROPIC_AUTH_TOKEN: 'k-no-url' }, home: h }), null);
});

test('legacy setting is the last fallback; whitespace-only means absent', () => {
  const h = home();
  assert.deepEqual(resolveApiKey({ setting: ' k-setting ', env: noEnv(), home: h }), {
    key: 'k-setting',
    source: 'zaiCursorLimit.apiKey',
  });
  assert.equal(resolveApiKey({ setting: '   ', env: noEnv(), home: h }), null);
  assert.equal(resolveApiKey({ env: noEnv(), home: h }), null);
});
