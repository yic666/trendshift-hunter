import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { agyChatCompletion, fetchAgyQuotas, listAgyModels, resolveAgyExecutable } from '../agy.mjs';

function commandExists(cmd) {
  try {
    const checker = process.platform === 'win32' ? 'where.exe' : 'which';
    execFileSync(checker, [cmd], { stdio: 'ignore', timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

function hasAgyBinary(config) {
  if (config.cli?.agy?.enabled === false || config.agy?.enabled === false) return false;
  const exe = resolveAgyExecutable(config);
  if (fs.existsSync(exe)) return true;
  return commandExists(exe);
}

function hasCodexBinary(config) {
  if (config.cli?.codex?.enabled === false) return false;
  return commandExists('codex');
}

function hasClaudeBinary(config) {
  if (config.cli?.claude?.enabled === false) return false;
  return commandExists('claude');
}

export function fetchCliAccounts(config, { agyCacheTtlMs = 0 } = {}) {
  const accounts = [];
  let agyError = null;

  // 1. Official Antigravity CLI (has native `agy usage` quota API!)
  if (hasAgyBinary(config)) {
    try {
      const agyAccs = fetchAgyQuotas(config, { cacheTtlMs: agyCacheTtlMs });
      for (const a of agyAccs) {
        accounts.push({ ...a, backend: 'cli' });
      }
    } catch (err) {
      agyError = err.message;
    }
  }

  // 2. Official Codex CLI (on-demand / manual trigger, no native quota CLI)
  if (hasCodexBinary(config)) {
    accounts.push({
      key: 'codex-cli/official',
      provider: 'codex-cli',
      plan: 'Official codex CLI (manual/scheduled)',
      readAt: new Date().toISOString(),
      backend: 'cli',
      direct: true,
      windows: [],
    });
  }

  // 3. Official Claude Code CLI (on-demand / manual trigger)
  if (hasClaudeBinary(config)) {
    accounts.push({
      key: 'claude-cli/official',
      provider: 'claude-cli',
      plan: 'Official claude CLI (manual/scheduled)',
      readAt: new Date().toISOString(),
      backend: 'cli',
      direct: true,
      windows: [],
    });
  }

  return { accounts, agyError };
}

export function listCliModels(config) {
  const models = [];

  if (hasAgyBinary(config)) {
    try {
      for (const m of listAgyModels(config, { cacheTtlMs: 300000 })) {
        models.push({ ...m, backend: 'cli' });
      }
    } catch {
      // ignore
    }
  }

  if (hasCodexBinary(config)) {
    const def = config.providerModels?.['codex-cli'] || 'cli/codex/default';
    models.push({
      id: def,
      ownedBy: 'codex-cli',
      displayName: 'Official Codex CLI (codex exec)',
      backend: 'cli',
      direct: true,
    });
  }

  if (hasClaudeBinary(config)) {
    const def = config.providerModels?.['claude-cli'] || 'cli/claude/default';
    models.push({
      id: def,
      ownedBy: 'claude-cli',
      displayName: 'Official Claude Code CLI (claude -p)',
      backend: 'cli',
      direct: true,
    });
  }

  return models;
}

function combineMessages(messages, maxChars = 28000) {
  const combined = messages
    .map((m) => (m.role === 'system' ? `[System]\n${m.content}` : m.content))
    .join('\n\n');
  if (combined.length <= maxChars) return combined;
  const head = Math.floor(maxChars * 0.72);
  const tail = maxChars - head;
  return `${combined.slice(0, head)}\n\n[...middle context truncated...]\n\n${combined.slice(-tail)}`;
}

export async function cliChatCompletion(config, { model, messages, timeoutMs = 240000 }) {
  const id = String(model);

  if (id.startsWith('agy/')) {
    return agyChatCompletion(config, { model: id, messages, timeoutMs });
  }

  if (id.startsWith('cli/codex/')) {
    const subModel = id.slice('cli/codex/'.length);
    const prompt = combineMessages(messages, 60000);
    const args = ['exec', '--skip-git-repo-check'];
    if (subModel && subModel !== 'default') {
      args.push('-m', subModel);
    }
    args.push('-');
    const cmd = process.platform === 'win32' ? 'codex.cmd' : 'codex';
    const out = execFileSync(cmd, args, {
      input: prompt,
      encoding: 'utf8',
      timeout: timeoutMs + 15000,
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    if (!out) throw new Error('Empty output from codex CLI');
    return { content: out, usage: null, model: id };
  }

  if (id.startsWith('cli/claude/')) {
    const subModel = id.slice('cli/claude/'.length);
    const prompt = combineMessages(messages, 60000);
    const args = ['-p', '--output-format', 'text'];
    if (subModel && subModel !== 'default') {
      args.push('--model', subModel);
    }
    const cmd = process.platform === 'win32' ? 'claude.cmd' : 'claude';
    const out = execFileSync(cmd, args, {
      input: prompt,
      encoding: 'utf8',
      timeout: timeoutMs + 15000,
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    if (!out) throw new Error('Empty output from claude CLI');
    return { content: out, usage: null, model: id };
  }

  throw new Error(`Unsupported CLI model identifier: ${model}`);
}
