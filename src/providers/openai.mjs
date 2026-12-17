/**
 * Generic OpenAI-compatible API backend (DeepSeek, OpenRouter, OpenAI, local Ollama/vLLM, etc.)
 * Configured under config.openaiApis:
 * [
 *   {
 *     "id": "openai-custom",
 *     "name": "DeepSeek API",
 *     "baseUrl": "https://api.deepseek.com/v1",
 *     "apiKeyEnv": "DEEPSEEK_API_KEY",
 *     "model": "deepseek-chat",
 *     "enabled": true
 *   }
 * ]
 */

export function getEnabledOpenAiApis(config) {
  const list = Array.isArray(config.openaiApis) ? config.openaiApis : [];
  return list.filter((item) => {
    if (!item || item.enabled === false || !item.id || !item.baseUrl || !item.model) return false;
    if (item.apiKeyEnv && !process.env[item.apiKeyEnv] && !item.apiKey) return false;
    return true;
  });
}

export function fetchOpenAiApiAccounts(config) {
  return getEnabledOpenAiApis(config).map((item) => ({
    key: `${item.id}/openai-api`,
    provider: item.id.toLowerCase(),
    plan: `${item.name || item.id} (OpenAI API)`,
    readAt: new Date().toISOString(),
    backend: 'openai-api',
    direct: true,
    windows: [],
  }));
}

export function listOpenAiApiModels(config) {
  return getEnabledOpenAiApis(config).map((item) => ({
    id: `api/${item.id}/${item.model}`,
    ownedBy: item.id.toLowerCase(),
    displayName: `${item.name || item.id}: ${item.model} (API)`,
    backend: 'openai-api',
    direct: true,
  }));
}

export async function openAiApiChatCompletion(config, { model, messages, temperature = 0.4, timeoutMs = 180000 }) {
  const m = String(model).match(/^api\/([^/]+)\/(.+)$/);
  if (!m) {
    throw new Error(`Invalid OpenAI API model identifier: ${model}`);
  }
  const [, apiId, remoteModel] = m;
  const entry = (config.openaiApis || []).find((x) => x.id.toLowerCase() === apiId.toLowerCase());
  if (!entry) {
    throw new Error(`OpenAI API provider "${apiId}" not found in config.openaiApis`);
  }

  const apiKey = (entry.apiKeyEnv ? process.env[entry.apiKeyEnv] : null) || entry.apiKey || '';
  const baseUrl = entry.baseUrl.replace(/\/+$/, '');
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: remoteModel,
      messages,
      temperature,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`OpenAI API (${entry.id}) HTTP ${res.status}: ${text.slice(0, 400)}`);
  }

  const parsed = JSON.parse(text);
  const content = parsed.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error(`Empty response from ${entry.id}/${remoteModel}: ${text.slice(0, 300)}`);
  }

  return {
    content,
    usage: parsed.usage || null,
    model: parsed.model || model,
  };
}
