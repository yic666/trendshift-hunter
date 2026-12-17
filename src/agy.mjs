import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

let quotaCache = { at: 0, data: null };
let modelsCache = { at: 0, data: null };

export function resolveAgyExecutable(config) {
  if (config.agy?.exePath && fs.existsSync(config.agy.exePath)) {
    return config.agy.exePath;
  }
  const localAppData = process.env.LOCALAPPDATA || '';
  const wingetExe = path.join(
    localAppData,
    'Microsoft',
    'WinGet',
    'Packages',
    'Google.AntigravityCLI_Microsoft.Winget.Source_8wekyb3d8bbwe',
    'agy.exe',
  );
  if (fs.existsSync(wingetExe)) {
    return wingetExe;
  }
  return process.platform === 'win32' ? 'agy.cmd' : 'agy';
}

function buildAgyEnv(config) {
  const proxy = config.agy?.proxy || 'http://127.0.0.1:7890';
  return {
    ...process.env,
    HTTP_PROXY: process.env.HTTP_PROXY || proxy,
    HTTPS_PROXY: process.env.HTTPS_PROXY || proxy,
    NO_PROXY: process.env.NO_PROXY || '127.0.0.1,localhost',
  };
}

export function fetchAgyQuotas(config, { cacheTtlMs = 0 } = {}) {
  if (config.agy?.enabled === false) return [];
  const now = Date.now();
  if (cacheTtlMs > 0 && quotaCache.data && now - quotaCache.at < cacheTtlMs) {
    return quotaCache.data;
  }

  const exe = resolveAgyExecutable(config);
  const out = execFileSync(exe, ['usage'], {
    encoding: 'utf8',
    env: buildAgyEnv(config),
    timeout: 25000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const pools = new Map();
  const readAt = new Date().toISOString();

  for (const rawLine of out.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const [poolName, limitLabel, pctStr, resetsAt] = cols;
    const m = pctStr.match(/(\d+(?:\.\d+)?)\s*%/);
    if (!m) continue;
    const remaining = Number(m[1]);
    const used = Math.max(0, Math.min(100, Number((100 - remaining).toFixed(1))));

    const isGemini = /gemini/i.test(poolName);
    const provider = isGemini ? 'agy-gemini' : 'agy-claude';
    const isWeekly = /week/i.test(limitLabel);
    const kind = isWeekly ? 'weekly' : /five\s*hour|5\s*hour/i.test(limitLabel) ? 'short' : 'other';

    if (!pools.has(provider)) {
      pools.set(provider, {
        key: `${provider}/official-cli`,
        provider,
        plan: `Official agy CLI (${poolName})`,
        readAt,
        direct: true,
        windows: [],
      });
    }

    pools.get(provider).windows.push({
      name: isWeekly ? '7 days' : '5 hours',
      pool: poolName,
      kind,
      used,
      remaining,
      resetsAt: resetsAt || null,
    });
  }

  const result = [...pools.values()];
  quotaCache = { at: now, data: result };
  return result;
}

export function listAgyModels(config, { cacheTtlMs = 300000 } = {}) {
  if (config.agy?.enabled === false) return [];
  const now = Date.now();
  if (cacheTtlMs > 0 && modelsCache.data && now - modelsCache.at < cacheTtlMs) {
    return modelsCache.data;
  }

  const exe = resolveAgyExecutable(config);
  const out = execFileSync(exe, ['models'], {
    encoding: 'utf8',
    env: buildAgyEnv(config),
    timeout: 25000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const models = [];
  for (const rawLine of out.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('Fetching')) continue;
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 2) continue;
    const [id, displayName] = cols;
    const ownedBy = /^claude/i.test(id) ? 'agy-claude' : 'agy-gemini';
    models.push({
      id: `agy/${id}`,
      ownedBy,
      displayName: `${displayName} (Official agy)`,
      direct: true,
    });
  }

  modelsCache = { at: now, data: models };
  return models;
}

export async function agyChatCompletion(config, { model, messages, timeoutMs = 240000 }) {
  const exe = resolveAgyExecutable(config);
  const rawModel = String(model).replace(/^agy\//, '');

  const combined = messages
    .map((m) => (m.role === 'system' ? `[System]\n${m.content}` : m.content))
    .join('\n\n');

  // Keep comfortably below Windows CreateProcessW 32,767-char command-line limit
  // Truncate from the middle if needed so system instructions and trailing output-format rules stay intact
  const maxPromptChars = 26000;
  let prompt = combined;
  if (combined.length > maxPromptChars) {
    const headLen = 19000;
    const tailLen = 6500;
    prompt = `${combined.slice(0, headLen)}\n\n[...middle repo context truncated for CLI arg limit...]\n\n${combined.slice(-tailLen)}`;
  }

  const timeoutSec = Math.max(30, Math.round(timeoutMs / 1000));
  const out = execFileSync(
    exe,
    [
      '--model',
      rawModel,
      '--output-format',
      'text',
      '--disable-slash-commands',
      '--print-timeout',
      `${timeoutSec}s`,
      '-p',
      prompt,
    ],
    {
      encoding: 'utf8',
      env: buildAgyEnv(config),
      timeout: timeoutMs + 15000,
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  const content = out.trim();
  if (!content) {
    throw new Error(`Empty response from official agy CLI (${rawModel})`);
  }

  return {
    content,
    usage: null,
    model: `agy/${rawModel}`,
  };
}
