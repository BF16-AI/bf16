export const CLI_VERSION = '1.2.7';

// Output limit written into client configs. Models accept more (see
// maxOutputTokens), but clients send this value with every request and the
// full amount is reserved from the balance until the reply ends.
export const CLIENT_OUTPUT_LIMIT = 32768;

export const API_ORIGIN = (
  process.env.BF16_API_ORIGIN || 'https://api.bf16.ai'
).replace(/\/+$/, '');

export const APP_ORIGIN = (
  process.env.BF16_APP_ORIGIN || 'https://bf16.ai'
).replace(/\/+$/, '');

export const OPENAI_BASE_URL = `${API_ORIGIN}/v1`;
export const CLI_MANIFEST_URL = `${OPENAI_BASE_URL}/cli-manifest.json`;
export const CREDITS_URL = `${APP_ORIGIN}/dashboard/credits`;
export const KEYS_URL = `${APP_ORIGIN}/dashboard/keys`;
export const REFERRALS_URL = `${APP_ORIGIN}/dashboard/referrals`;
export const CLI_AUTH_URL = `${APP_ORIGIN}/cli-auth`;
export const DOCS_CLIENTS_URL = `${APP_ORIGIN}/docs/clients`;
export const DEFAULT_CLIENT_COUNT = 48;
/** Clients without a template that use the Anthropic address, not the OpenAI one. */
export const ANTHROPIC_CLIENTS = ['t3-code'];

export const DEFAULT_MAIN_MODEL = 'zai-org/glm-5.3-uncensored';
export const DEFAULT_FLASH_VISION_MODEL = 'zai-org/glm-5.3-flash-uncensored';
export const DEFAULT_FAST_MODEL = 'deepseek/deepseek-v4.1-flash-uncensored';
export const DEFAULT_FAST_TURBO_MODEL =
  'deepseek/deepseek-v4.1-flash-uncensored-fast';
export const DEFAULT_PRO_MODEL = 'moonshotai/kimi-k3.1-pro-uncensored';
/** @deprecated Retired SKU; seamlessly routed to DeepSeek V4.1 Flash 1214. */
export const DEFAULT_EXL3_MODEL = 'deepseek/deepseek-v4.1-flash-uncensored';
export const DEFAULT_QWEN_MODEL = 'qwen/qwen4-35b-a3b-uncensored';

export const MODEL_ALIASES = {
  main: DEFAULT_MAIN_MODEL,
  glm: DEFAULT_MAIN_MODEL,
  flagship: DEFAULT_FAST_MODEL,
  flash: DEFAULT_FAST_MODEL,
  'glm-flash': DEFAULT_FLASH_VISION_MODEL,
  vision: DEFAULT_FLASH_VISION_MODEL,
  fast: DEFAULT_FAST_MODEL,
  turbo: DEFAULT_FAST_TURBO_MODEL,
  '1214-fast': DEFAULT_FAST_TURBO_MODEL,
  '1214-turbo': DEFAULT_FAST_TURBO_MODEL,
  deepseek: DEFAULT_FAST_MODEL,
  '1214': DEFAULT_FAST_MODEL,
  '1017': DEFAULT_FAST_MODEL,
  pro: DEFAULT_PRO_MODEL,
  kimi: DEFAULT_PRO_MODEL,
  exl3: DEFAULT_FAST_MODEL,
  qwen: DEFAULT_QWEN_MODEL,
  qwen4: DEFAULT_QWEN_MODEL,
  auto: 'bf16/auto',
  'auto:fast': 'bf16/auto:fast',
  'auto:coding': 'bf16/auto:coding',
  'auto:reasoning': 'bf16/auto:reasoning',
};

/**
 * Fallback catalog metadata used when offline or before `/v1/cli-manifest.json`
 * or `/v1/models` is fetched. Pricing is USD per 1M tokens (input / cached / output).
 */
export const FALLBACK_MODELS = [
  {
    id: DEFAULT_FAST_MODEL,
    name: 'DeepSeek V4.1 Flash 1214 (Uncensored)',
    contextWindow: 1048576,
    maxOutputTokens: 131072,
    inputPerMillion: 0.0765,
    cachedInputPerMillion: 0.030,
    outputPerMillion: 0.342,
    supportsVision: true,
    supportsReasoning: true,
    supportsTools: true,
    tier: 'fast',
  },
  {
    id: DEFAULT_FAST_TURBO_MODEL,
    name: 'DeepSeek V4.1 Flash 1214 Fast (Uncensored)',
    contextWindow: 1048576,
    maxOutputTokens: 131072,
    inputPerMillion: 0.108,
    cachedInputPerMillion: 0.050,
    outputPerMillion: 0.405,
    supportsVision: true,
    supportsReasoning: true,
    supportsTools: true,
    tier: 'fast',
  },
  {
    id: DEFAULT_QWEN_MODEL,
    name: 'Qwen4 35B-A3B (Uncensored)',
    contextWindow: 1048576,
    maxOutputTokens: 131072,
    inputPerMillion: 0.058,
    cachedInputPerMillion: 0.02,
    outputPerMillion: 0.34,
    supportsVision: true,
    supportsReasoning: true,
    supportsTools: true,
    tier: 'budget',
  },
  {
    id: DEFAULT_FLASH_VISION_MODEL,
    name: 'GLM-5.3 Flash Vision (Uncensored)',
    contextWindow: 1048576,
    maxOutputTokens: 131072,
    inputPerMillion: 0.3,
    cachedInputPerMillion: 0.065,
    outputPerMillion: 1.12,
    supportsVision: true,
    supportsReasoning: true,
    supportsTools: true,
    tier: 'flash',
  },
  {
    id: DEFAULT_MAIN_MODEL,
    name: 'GLM-5.3 Flagship (Uncensored)',
    contextWindow: 1048576,
    maxOutputTokens: 131072,
    inputPerMillion: 1.35,
    cachedInputPerMillion: 0.25,
    outputPerMillion: 4.2,
    supportsVision: false,
    supportsReasoning: true,
    supportsTools: true,
    tier: 'flagship',
  },
  {
    id: 'zai-org/glm-5.4-uncensored',
    name: 'GLM-5.4 (Uncensored)',
    contextWindow: 1048576,
    maxOutputTokens: 131072,
    inputPerMillion: 2.0,
    cachedInputPerMillion: 0.28,
    outputPerMillion: 4.4,
    supportsVision: true,
    supportsReasoning: true,
    supportsTools: true,
    tier: 'flagship',
  },
  {
    id: DEFAULT_PRO_MODEL,
    name: 'Kimi K3.1 Pro (Uncensored)',
    contextWindow: 1048576,
    maxOutputTokens: 131072,
    inputPerMillion: 1.95,
    cachedInputPerMillion: 0.28,
    outputPerMillion: 6.9,
    supportsVision: true,
    supportsReasoning: true,
    supportsTools: true,
    tier: 'pro',
  },
];

export const REFERENCE_PRICING = {
  claudeSonnet: {
    name: 'Claude Sonnet 4.6',
    inputPerMillion: 3.0,
    cachedInputPerMillion: 0.3,
    outputPerMillion: 15.0,
  },
  claudeOpus: {
    name: 'Claude Opus 4.6',
    inputPerMillion: 5.0,
    cachedInputPerMillion: 0.5,
    outputPerMillion: 25.0,
  },
  gpt5: {
    name: 'GPT-5.4',
    inputPerMillion: 2.5,
    cachedInputPerMillion: 0.25,
    outputPerMillion: 15.0,
  },
};

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._()+/&-]{0,127}$/;

/** Model IDs end up in config files and shell commands, so odd ones are dropped. */
export function isModelId(value) {
  return typeof value === 'string' && MODEL_ID.test(value);
}

export function modelNameOr(value, fallback) {
  return typeof value === 'string' && MODEL_NAME.test(value) ? value : fallback;
}

/** A model ID for a shell command: as is if it is plain, else in single quotes. */
export function shellArg(value, quote = '') {
  return MODEL_ID.test(value)
    ? `${quote}${value}${quote}`
    : `'${value.replace(/'/g, `'\\''`)}'`;
}

export function positiveIntOr(value, fallback) {
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function getManifestDefaults(manifest = null) {
  const d = manifest?.defaults || {};
  const pick = (id, fallback) => (isModelId(id) ? id : fallback);
  return {
    flagship: pick(d.flagship, DEFAULT_FAST_MODEL),
    fast: pick(d.fast, DEFAULT_FAST_MODEL),
    coding: pick(d.coding, DEFAULT_MAIN_MODEL),
    reasoning: pick(d.reasoning, DEFAULT_PRO_MODEL),
    budget: pick(d.budget, DEFAULT_QWEN_MODEL),
    router: pick(d.router, 'bf16/auto'),
  };
}

export function mergeModelAliases(manifest = null) {
  const merged = { ...MODEL_ALIASES };
  const defaults = getManifestDefaults(manifest);
  merged.flagship = defaults.flagship;
  merged.main = defaults.coding;
  merged.pro = defaults.reasoning;
  merged.budget = defaults.budget;
  if (manifest?.aliases && typeof manifest.aliases === 'object') {
    for (const [k, v] of Object.entries(manifest.aliases)) {
      if (isModelId(k) && isModelId(v)) merged[k.toLowerCase()] = v;
    }
  }
  return merged;
}

export function normalizeManifestModels(manifest) {
  if (!manifest || !Array.isArray(manifest.models)) return [];
  return manifest.models
    .filter((m) => isModelId(m?.id))
    .map((m) => {
      const pricing = m.pricing_per_million || null;
      const caps = m.capabilities || {};
      return {
        id: m.id,
        name: modelNameOr(m.name, m.id),
        family: isModelId(m.family) ? m.family : m.id.split('/')[0],
        isRouter: Boolean(m.is_router),
        sortOrder: typeof m.sort_order === 'number' ? m.sort_order : 100,
        contextWindow: positiveIntOr(m.context_window, 1048576),
        maxOutputTokens: positiveIntOr(m.max_output_tokens, 131072),
        inputPerMillion:
          typeof pricing?.input === 'number' ? pricing.input : null,
        cachedInputPerMillion:
          typeof pricing?.cached_input === 'number'
            ? pricing.cached_input
            : null,
        outputPerMillion:
          typeof pricing?.output === 'number' ? pricing.output : null,
        supportsVision: Boolean(caps.vision),
        supportsReasoning: Boolean(caps.reasoning ?? true),
        supportsTools: Boolean(caps.tool_calling ?? true),
        aliases: Array.isArray(m.aliases) ? m.aliases.filter(isModelId) : [],
      };
    });
}

export function resolveModelId(
  input,
  extraAliases = null,
  defaultModel = DEFAULT_MAIN_MODEL
) {
  if (!input) return defaultModel;
  const trimmed = String(input).trim();
  const lower = trimmed.toLowerCase();
  if (extraAliases && typeof extraAliases === 'object') {
    if (extraAliases[lower]) return extraAliases[lower];
    if (extraAliases[trimmed]) return extraAliases[trimmed];
  }
  return MODEL_ALIASES[lower] || trimmed;
}
