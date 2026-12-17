import {
  fetchMagpieAccounts,
  isMagpieEnabled,
  listMagpieModels,
  magpieChatCompletion,
  readMagpieGatewayUrl,
} from './magpie.mjs';
import { cliChatCompletion, fetchCliAccounts, listCliModels } from './cli.mjs';
import {
  fetchOpenAiApiAccounts,
  listOpenAiApiModels,
  openAiApiChatCompletion,
} from './openai.mjs';

export function getActiveBackends(config) {
  const backends = [];
  if (isMagpieEnabled(config)) backends.push('magpie');
  const { accounts: cliAccs } = fetchCliAccounts(config, { agyCacheTtlMs: 60000 });
  if (cliAccs.length > 0) backends.push('cli');
  if (fetchOpenAiApiAccounts(config).length > 0) backends.push('openai-api');
  return backends;
}

export function collectAllRawAccounts(config, { agyCacheTtlMs = 0 } = {}) {
  const magpieAccounts = fetchMagpieAccounts(config);
  const { accounts: cliAccounts, agyError } = fetchCliAccounts(config, { agyCacheTtlMs });
  const apiAccounts = fetchOpenAiApiAccounts(config);
  return {
    accounts: [...magpieAccounts, ...cliAccounts, ...apiAccounts],
    agyError,
    magpieActive: isMagpieEnabled(config),
    gatewayUrl: isMagpieEnabled(config) ? readMagpieGatewayUrl(config) : null,
  };
}

export async function listAllModels(config) {
  const [magpieModels, cliModels, apiModels] = await Promise.all([
    listMagpieModels(config),
    Promise.resolve(listCliModels(config)),
    Promise.resolve(listOpenAiApiModels(config)),
  ]);
  return [...magpieModels, ...cliModels, ...apiModels];
}

export async function resolveModel(provider, config, explicitModel) {
  if (explicitModel) return explicitModel;
  const p = provider.toLowerCase();
  const preferred = config.providerModels?.[p];

  // OpenAI-compatible API provider
  const apiEntry = (config.openaiApis || []).find((x) => x.id?.toLowerCase() === p);
  if (apiEntry) {
    return `api/${apiEntry.id}/${apiEntry.model}`;
  }

  // Official CLI providers
  if (p === 'agy-gemini') return preferred || 'agy/gemini-4-neon-medium';
  if (p === 'agy-claude') return preferred || 'agy/claude-sonnet-5-5-medium';
  if (p === 'codex-cli') return preferred || 'cli/codex/default';
  if (p === 'claude-cli') return preferred || 'cli/claude/default';

  // Magpie gateway models
  const models = await listMagpieModels(config);
  const ids = new Set(models.map((m) => m.id));
  if (preferred && ids.has(preferred)) return preferred;
  const byOwner = models.find((m) => m.ownedBy === p);
  if (byOwner) return byOwner.id;
  if (preferred) return preferred;

  throw new Error(`No available model found for provider "${provider}"`);
}

export async function runChatCompletion(config, { model, messages, temperature = 0.4, timeoutMs = 180000 }) {
  const id = String(model);
  if (id.startsWith('api/')) {
    return openAiApiChatCompletion(config, { model: id, messages, temperature, timeoutMs });
  }
  if (id.startsWith('agy/') || id.startsWith('cli/')) {
    return cliChatCompletion(config, { model: id, messages, timeoutMs });
  }
  return magpieChatCompletion(config, { model: id, messages, temperature, timeoutMs });
}

export { readMagpieGatewayUrl, isMagpieEnabled };
