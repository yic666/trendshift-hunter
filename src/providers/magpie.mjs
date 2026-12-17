import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export function resolveMagpieConfigDir(config) {
  const raw = config.magpie?.configDir || config.magpieConfigDir || '~/.config/magpie';
  return expandHome(raw);
}

export function isMagpieEnabled(config) {
  if (config.magpie?.enabled === false) return false;
  const dir = resolveMagpieConfigDir(config);
  return Boolean(dir && fs.existsSync(dir));
}

export function readMagpieGatewayUrl(config) {
  const dir = resolveMagpieConfigDir(config);
  const gwPath = path.join(dir, 'gateway.json');
  try {
    if (fs.existsSync(gwPath)) {
      const gw = JSON.parse(fs.readFileSync(gwPath, 'utf8'));
      if (gw.addr) {
        return gw.addr.startsWith('http') ? gw.addr : `http://${gw.addr}`;
      }
    }
  } catch {
    // ignore
  }
  return config.magpie?.gatewayFallbackUrl || config.gatewayFallbackUrl || 'http://127.0.0.1:3425';
}

export function fetchMagpieAccounts(config) {
  if (!isMagpieEnabled(config)) return [];
  const dir = resolveMagpieConfigDir(config);
  const quotasPath = path.join(dir, 'quotas.json');
  if (!fs.existsSync(quotasPath)) return [];

  const raw = JSON.parse(fs.readFileSync(quotasPath, 'utf8'));
  const accounts = [];
  for (const [key, entry] of Object.entries(raw)) {
    accounts.push({
      key,
      provider: (entry.quota?.provider || key.split('/')[0] || '').toLowerCase(),
      plan: entry.quota?.plan || '',
      readAt: entry.quota?.readAt || entry.at || null,
      backend: 'magpie',
      windows: Array.isArray(entry.quota?.windows) ? entry.quota.windows : [],
    });
  }
  return accounts;
}

export async function listMagpieModels(config) {
  if (!isMagpieEnabled(config)) return [];
  const gatewayUrl = readMagpieGatewayUrl(config);
  const excluded = new Set((config.excludedProviders || []).map((s) => s.toLowerCase()));
  try {
    const res = await fetch(`${gatewayUrl}/v1/models`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return [];
    const data = await res.json();
    const list = Array.isArray(data.data) ? data.data : [];
    return list
      .filter((m) => !excluded.has((m.owned_by || '').toLowerCase()))
      .map((m) => ({
        id: m.id,
        ownedBy: (m.owned_by || '').toLowerCase(),
        displayName: m.display_name || m.id,
        backend: 'magpie',
      }));
  } catch {
    return [];
  }
}

export async function magpieChatCompletion(config, { model, messages, temperature = 0.4, timeoutMs = 180000 }) {
  const gatewayUrl = readMagpieGatewayUrl(config);
  const res = await fetch(`${gatewayUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, temperature }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Magpie gateway HTTP ${res.status}: ${text.slice(0, 400)}`);
  }
  const parsed = JSON.parse(text);
  const content = parsed.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error(`Empty response from Magpie model ${model}: ${text.slice(0, 300)}`);
  }
  return {
    content,
    usage: parsed.usage || null,
    model: parsed.model || model,
  };
}
