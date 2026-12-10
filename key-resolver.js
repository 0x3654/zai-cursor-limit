'use strict';
// Where the API key comes from. First hit wins:
//
//   1. Claude Code settings — the key Claude Code itself talks to z.ai with
//      (~/.claude/settings.json → env.ANTHROPIC_AUTH_TOKEN), so rotating it
//      there is enough: no second copy in the editor settings.
//   2. environment variables.
//   3. the zaiCursorLimit.apiKey setting (legacy fallback).
//
// A token taken from Claude Code settings or from ANTHROPIC_* variables is
// only used when its ANTHROPIC_BASE_URL points to z.ai: a key meant for
// another provider must never be sent to z.ai.

const fs = require('fs');
const os = require('os');
const path = require('path');

const ZAI_HOST_RE = /^https?:\/\/(?:api\.z\.ai|open\.bigmodel\.cn)(?:[/:?#]|$)/i;
const BOM_RE = new RegExp(`^[${String.fromCharCode(0xfeff)}]`);

// Claude Code settings, lowest → highest precedence: user, then the
// project's shared and local files of each workspace folder.
function claudeSettingsFiles(home, workspaceFolders) {
  const user = [
    path.join(home, '.claude', 'settings.json'),
    path.join(home, '.claude', 'settings.local.json'),
  ];
  const project = [];
  for (const root of workspaceFolders || []) {
    project.push([path.join(root, '.claude', 'settings.json'), path.join(root, '.claude', 'settings.local.json')]);
  }
  return { user, project };
}

// Parses a settings file; null when missing or unreadable. Strict JSON first,
// then one retry as JSONC: comments and trailing commas are dropped, string
// bodies (URLs with `//`, commas) stay intact.
function readJsonFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8').replace(BOM_RE, '');
  } catch {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    // fall through: the file may carry comments or trailing commas
  }
  try {
    return JSON.parse(stripTrailingCommas(stripComments(text)));
  } catch {
    return null;
  }
}

// Walks the text once. String bodies are copied verbatim; every position
// outside strings goes through onCode(i), which answers [replacement, next]
// with `next` = the index the walk continues from (exclusive).
function mapOutsideStrings(text, onCode) {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === '\\') {
        out += text[++i] || '';
      } else if (c === '"') {
        inString = false;
      }
    } else if (c === '"') {
      inString = true;
      out += c;
    } else {
      const [replacement, next] = onCode(i);
      out += replacement;
      i = next;
    }
  }
  return out;
}

// Drops // and /* */ comments outside strings.
function stripComments(text) {
  return mapOutsideStrings(text, (i) => {
    if (text[i] === '/' && text[i + 1] === '/') {
      let j = i;
      while (j < text.length && text[j] !== '\n') {
        j++;
      }
      return ['', j - 1]; // the walk's own step lands on the newline, kept
    }
    if (text[i] === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      return [' ', end < 0 ? text.length : end + 1];
    }
    return [text[i], i];
  });
}

// Drops commas followed by nothing but whitespace and a closing bracket.
function stripTrailingCommas(text) {
  return mapOutsideStrings(text, (i) => [
    text[i] === ',' && /^\s*[}\]]/.test(text.slice(i + 1)) ? '' : text[i],
    i,
  ]);
}

function envBlock(file) {
  const json = readJsonFile(file);
  return json && json.env && typeof json.env === 'object' ? json.env : null;
}

// The token of an env block, but only for a z.ai base URL.
function tokenForZai(env) {
  if (!env) {
    return null;
  }
  const token = String(env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '').trim();
  if (!token || !ZAI_HOST_RE.test(String(env.ANTHROPIC_BASE_URL || '').trim())) {
    return null;
  }
  return token;
}

// Merges the `env` blocks like Claude Code does: each workspace folder is
// evaluated on top of the user settings, so the base URL and the token always
// travel together — never a token of one file with the base URL of another.
function fromClaudeSettings(home, workspaceFolders) {
  const { user, project } = claudeSettingsFiles(home, workspaceFolders);
  const chains = project.length ? project.map((files) => user.concat(files)) : [user];
  for (const chain of chains) {
    const merged = {};
    for (const file of chain) {
      Object.assign(merged, envBlock(file) || {});
    }
    const token = tokenForZai(merged);
    if (token) {
      return { key: token, source: 'Claude Code settings' };
    }
  }
  return null;
}

function fromEnv(env) {
  const e = env || process.env;
  const own = String(e.ZAI_API_KEY || '').trim();
  if (own) {
    return { key: own, source: 'env ZAI_API_KEY' };
  }
  const token = tokenForZai(e);
  return token ? { key: token, source: 'env ANTHROPIC_AUTH_TOKEN' } : null;
}

function resolveApiKey({ setting, env, home, workspaceFolders } = {}) {
  const byClaude = fromClaudeSettings(home || os.homedir(), workspaceFolders);
  if (byClaude) {
    return byClaude;
  }
  const byEnv = fromEnv(env);
  if (byEnv) {
    return byEnv;
  }
  const legacy = typeof setting === 'string' ? setting.trim() : '';
  return legacy ? { key: legacy, source: 'zaiCursorLimit.apiKey' } : null;
}

module.exports = { resolveApiKey, readJsonFile, ZAI_HOST_RE };
