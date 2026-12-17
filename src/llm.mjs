import { listAllModels, resolveModel, runChatCompletion } from './providers/index.mjs';

let activeConfig = null;

export function setLlmConfig(config) {
  activeConfig = config;
}

export async function listGatewayModels(configOrUrl) {
  const cfg = typeof configOrUrl === 'object' && configOrUrl ? configOrUrl : activeConfig || {};
  return listAllModels(cfg);
}

export async function resolveModelForProvider(_gatewayUrl, provider, config, explicitModel) {
  return resolveModel(provider, config, explicitModel);
}

export async function chatCompletion(_gatewayUrl, { model, messages, temperature = 0.4, timeoutMs = 180000 }) {
  return runChatCompletion(activeConfig || {}, { model, messages, temperature, timeoutMs });
}
