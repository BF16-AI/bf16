import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  ANTHROPIC_CLIENTS,
  API_ORIGIN,
  CLIENT_OUTPUT_LIMIT,
  CREDITS_URL,
  DEFAULT_CLIENT_COUNT,
  DEFAULT_FAST_MODEL,
  DEFAULT_FLASH_VISION_MODEL,
  DEFAULT_MAIN_MODEL,
  DEFAULT_PRO_MODEL,
  DOCS_CLIENTS_URL,
  FALLBACK_MODELS,
  OPENAI_BASE_URL,
  getManifestDefaults,
  mergeModelAliases,
  normalizeManifestModels,
  positiveIntOr,
  resolveModelId,
  shellArg,
} from './constants.mjs';
import { fetchCliManifest, fetchModels } from './api.mjs';
import { ensureApiKey } from './auth.mjs';
import {
  createBackupSession,
  finalizeBackupSession,
  recordFileBeforeWrite,
} from './backup.mjs';
import {
  c,
  printErr,
  printHeader,
  printInfo,
  printOk,
  printWarn,
} from './ui.mjs';

export function commandExists(bin) {
  const checkCmd = process.platform === 'win32' ? 'where' : 'which';
  const res = spawnSync(checkCmd, [bin], { stdio: 'ignore' });
  return res.status === 0;
}

export function buildCodexProfileToml(
  model = DEFAULT_FAST_MODEL,
  { contextWindow = 1048576, baseUrl = OPENAI_BASE_URL } = {}
) {
  const compactLimit = Math.min(900000, Math.floor(contextWindow * 0.86));
  return `# Managed by bf16 CLI — undo anytime with: npx bf16ai undo
model = ${JSON.stringify(model)}
model_provider = "bf16"
model_context_window = ${contextWindow}
model_auto_compact_token_limit = ${compactLimit}

[model_providers.bf16]
name = "bf16.ai"
base_url = ${JSON.stringify(baseUrl)}
wire_api = "responses"
env_key = "BF16_API_KEY"
`;
}

function clientOutputLimit(model) {
  return Math.min(
    model.maxOutputTokens || CLIENT_OUTPUT_LIMIT,
    CLIENT_OUTPUT_LIMIT
  );
}

export function buildOpenCodeConfig(models = FALLBACK_MODELS) {
  const modelsObj = {};
  for (const m of models) {
    if (m.isRouter || String(m.id).startsWith('bf16/auto')) continue;
    modelsObj[m.id] = {
      name: m.name || m.id,
      ...(m.supportsVision ? { attachment: true } : {}),
      reasoning: Boolean(m.supportsReasoning ?? true),
      temperature: true,
      tool_call: Boolean(m.supportsTools ?? true),
      modalities: {
        input: m.supportsVision ? ['text', 'image'] : ['text'],
        output: ['text'],
      },
      limit: {
        context: m.contextWindow || 1048576,
        output: clientOutputLimit(m),
      },
    };
  }
  return {
    $schema: 'https://opencode.ai/config.json',
    provider: {
      bf16: {
        npm: '@ai-sdk/openai-compatible',
        name: 'bf16.ai',
        options: {
          baseURL: OPENAI_BASE_URL,
          apiKey: '{env:BF16_API_KEY}',
        },
        models: modelsObj,
      },
    },
  };
}

export function buildPiModelsConfig(models = FALLBACK_MODELS) {
  const concrete = models.filter(
    (m) => !m.isRouter && !String(m.id).startsWith('bf16/auto')
  );
  const list = concrete.length > 0 ? concrete : models;
  return {
    providers: {
      bf16: {
        baseUrl: API_ORIGIN,
        api: 'anthropic-messages',
        apiKey: '!printenv BF16_API_KEY',
        models: list.map((m) => ({
          id: m.id,
          name: m.name || m.id,
          reasoning: Boolean(m.supportsReasoning ?? true),
          input: m.supportsVision ? ['text', 'image'] : ['text'],
          contextWindow: m.contextWindow || 1048576,
          maxTokens: clientOutputLimit(m),
        })),
      },
    },
  };
}

export function buildZedProviderSnippet(models = FALLBACK_MODELS) {
  const concrete = models.filter(
    (m) => !m.isRouter && !String(m.id).startsWith('bf16/auto')
  );
  const routers = models.filter(
    (m) => m.isRouter || String(m.id).startsWith('bf16/auto')
  );
  const ordered = [...concrete, ...routers];
  return {
    api_url: OPENAI_BASE_URL,
    available_models: ordered.map((m) => ({
      name: m.id,
      display_name: m.name || m.id,
      max_tokens: m.contextWindow || 1048576,
      max_output_tokens: clientOutputLimit(m),
      capabilities: {
        tools: Boolean(m.supportsTools ?? true),
        images: Boolean(m.supportsVision),
        thinking: Boolean(m.supportsReasoning ?? true),
      },
    })),
  };
}

export function buildWorkBuddyModelsJson({
  manifest = null,
  models = FALLBACK_MODELS,
  apiKey = '$BF16_API_KEY',
} = {}) {
  const defaults = getManifestDefaults(manifest);
  const flagship =
    models.find((m) => m.id === defaults.flagship) ||
    models.find((m) => !m.isRouter) ||
    FALLBACK_MODELS[0];
  return [
    {
      id: flagship.id,
      name: flagship.name || flagship.id,
      vendor: 'Custom',
      url: OPENAI_BASE_URL,
      apiKey: apiKey || '$BF16_API_KEY',
      maxInputTokens: Math.min(262144, flagship.contextWindow || 1048576),
      maxOutputTokens: Math.min(8192, flagship.maxOutputTokens || 131072),
      supportsToolCall: Boolean(flagship.supportsTools ?? true),
      supportsImages: false,
      supportsReasoning: Boolean(flagship.supportsReasoning ?? true),
      reasoning: {
        defaultEffort: 'medium',
        supportedEfforts: ['low', 'medium', 'high'],
      },
      useCustomProtocol: false,
    },
  ];
}

/**
 * What `setup` shows for each client. Only model IDs, names, and numbers come from
 * the manifest; addresses and commands are fixed here. Clients without an entry get
 * the address, the default model, and the guide link.
 */
export function buildClientSnippets({
  manifest = null,
  models = FALLBACK_MODELS,
} = {}) {
  const { flagship, fast, coding, reasoning, budget } =
    getManifestDefaults(manifest);
  const concrete = models.filter(
    (m) => !m.isRouter && !String(m.id).startsWith('bf16/auto')
  );
  const spec = (id) => concrete.find((m) => m.id === id) || {};
  const contextWindow = (id) => spec(id).contextWindow || 1048576;
  const claudeId = (id) => (contextWindow(id) >= 1_000_000 ? `${id}[1m]` : id);
  const compactLimit = Math.min(
    900000,
    Math.floor(contextWindow(flagship) * 0.86)
  );
  const openai = { protocol: 'openai-completions', base_url: OPENAI_BASE_URL };
  const anthropic = { protocol: 'anthropic', base_url: API_ORIGIN };

  return {
    'claude-code': {
      ...anthropic,
      default_model: coding,
      subagent_model: fast,
      opus_model: reasoning,
      env: {
        ANTHROPIC_BASE_URL: API_ORIGIN,
        ANTHROPIC_AUTH_TOKEN: '$BF16_API_KEY',
        ANTHROPIC_MODEL: coding,
        ANTHROPIC_DEFAULT_OPUS_MODEL: reasoning,
        ANTHROPIC_DEFAULT_SONNET_MODEL: coding,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: claudeId(fast),
        CLAUDE_CODE_SUBAGENT_MODEL: claudeId(fast),
        ENABLE_TOOL_SEARCH: 'false',
      },
      command: `(unset ANTHROPIC_API_KEY && ANTHROPIC_BASE_URL="${API_ORIGIN}" ANTHROPIC_AUTH_TOKEN="$BF16_API_KEY" ANTHROPIC_DEFAULT_HAIKU_MODEL=${shellArg(claudeId(fast), "'")} CLAUDE_CODE_SUBAGENT_MODEL=${shellArg(claudeId(fast), "'")} ENABLE_TOOL_SEARCH=false claude --model ${shellArg(claudeId(coding), "'")})`,
    },
    codex: {
      protocol: 'openai-responses',
      base_url: OPENAI_BASE_URL,
      wire_api: 'responses',
      env_key: 'BF16_API_KEY',
      config_path: '~/.codex/bf16.config.toml',
      default_model: flagship,
      model_context_window: contextWindow(flagship),
      model_auto_compact_token_limit: compactLimit,
      config_toml: `# ~/.codex/bf16.config.toml  (Codex 0.134+ profile file)
model = ${JSON.stringify(flagship)}
model_provider = "bf16"
model_context_window = ${contextWindow(flagship)}
model_auto_compact_token_limit = ${compactLimit}

[model_providers.bf16]
name = "bf16.ai"
base_url = ${JSON.stringify(OPENAI_BASE_URL)}
wire_api = "responses"
env_key = "BF16_API_KEY"`,
      command: 'codex --profile bf16',
    },
    opencode: {
      ...openai,
      config_path: '~/.config/opencode/bf16.json',
      default_model: flagship,
      small_model: `bf16/${fast}`,
      config_json: {
        $schema: 'https://opencode.ai/config.json',
        small_model: `bf16/${fast}`,
        provider: buildOpenCodeConfig(concrete).provider,
      },
    },
    zed: {
      ...openai,
      config_path: '~/.config/zed/settings.json',
      default_model: flagship,
      settings_json: {
        language_models: {
          openai_compatible: { bf16: buildZedProviderSnippet(concrete) },
        },
      },
    },
    workbuddy: {
      ...openai,
      config_path_macos: '~/.workbuddy/models.json',
      use_custom_protocol: false,
      default_model: flagship,
      models_json: buildWorkBuddyModelsJson({ manifest, models }),
    },
    'deepseek-harness': {
      ...openai,
      anthropic_base_url: API_ORIGIN,
      start_command: 'npx @deepseek-ai/dsh web',
      provider_id: 'bf16',
      default_model: flagship,
      context_window: contextWindow(flagship),
      max_output_tokens: clientOutputLimit(spec(flagship)),
      notes:
        'Settings -> Models -> Add model provider -> Custom model API. Use a provider ID that DSH does not already know; a built-in ID shows its bundled model list. DSH Desktop has the same page.',
    },
    cursor: {
      ...openai,
      default_model: coding,
      recommended_models: [...new Set([coding, flagship, reasoning, budget])],
      override_openai_base_url: OPENAI_BASE_URL,
      notes:
        'Add bf16 model IDs under Cursor Settings -> Models, uncheck stock OpenAI entries before clicking Verify, and enable Override OpenAI Base URL.',
    },
    cline: {
      ...openai,
      api_provider: 'OpenAI Compatible',
      default_model: flagship,
      plan_model: coding,
      act_model: flagship,
      context_window: contextWindow(flagship),
      max_output_tokens: clientOutputLimit(spec(flagship)),
      supports_images: Boolean(spec(flagship).supportsVision),
    },
    openclaw: {
      ...openai,
      provider_id: 'bf16',
      default_model: flagship,
      command: `openclaw onboard --non-interactive --accept-risk --auth-choice custom-api-key --custom-provider-id bf16 --custom-compatibility openai --custom-base-url ${OPENAI_BASE_URL} --custom-api-key "$BF16_API_KEY" --custom-model-id ${shellArg(flagship)} --skip-health`,
    },
    pi: {
      protocol: 'anthropic',
      api: 'anthropic-messages',
      base_url: API_ORIGIN,
      config_path: '~/.pi/agent/models.json',
      default_model: coding,
      config_json: {
        providers: {
          bf16: {
            name: 'bf16.ai',
            ...buildPiModelsConfig(concrete).providers.bf16,
          },
        },
      },
    },
    goose: {
      ...openai,
      openai_host: API_ORIGIN,
      default_model: flagship,
      env: {
        GOOSE_PROVIDER: 'openai',
        OPENAI_HOST: API_ORIGIN,
        OPENAI_API_KEY: '$BF16_API_KEY',
        GOOSE_MODEL: flagship,
      },
      command: `GOOSE_PROVIDER=openai OPENAI_HOST="${API_ORIGIN}" OPENAI_API_KEY="$BF16_API_KEY" GOOSE_MODEL=${shellArg(flagship, '"')} goose session`,
    },
    hermes: {
      ...openai,
      plugin: 'bf16-provider',
      default_model: coding,
      command: `hermes plugins install bf16-provider --enable && hermes config set model.provider bf16 && hermes config set model.default ${shellArg(coding)}`,
    },
    'cherry-studio': {
      ...openai,
      api_host: API_ORIGIN,
      provider_type: 'OpenAI',
      default_model: flagship,
      recommended_models: [...new Set([flagship, coding, reasoning, budget])],
      auto_discover_models_url: `${OPENAI_BASE_URL}/models`,
    },
  };
}

export function buildClaudeLaunchSpec({
  apiKey,
  model = DEFAULT_MAIN_MODEL,
  haikuModel = DEFAULT_FAST_MODEL,
  extraArgs = [],
  baseEnv = process.env,
  aliases = null,
}) {
  const resolvedMain = resolveModelId(model, aliases, DEFAULT_MAIN_MODEL);
  const resolvedHaiku = resolveModelId(haikuModel, aliases, DEFAULT_FAST_MODEL);
  const with1m = (id) => (id.endsWith('[1m]') ? id : `${id}[1m]`);

  const env = { ...baseEnv };
  delete env.ANTHROPIC_API_KEY;
  env.BF16_API_KEY = apiKey;
  env.ANTHROPIC_BASE_URL = API_ORIGIN;
  env.ANTHROPIC_AUTH_TOKEN = apiKey;
  env.ANTHROPIC_DEFAULT_HAIKU_MODEL = with1m(resolvedHaiku);
  env.CLAUDE_CODE_SUBAGENT_MODEL = with1m(resolvedHaiku);
  env.ENABLE_TOOL_SEARCH = 'false';

  const hasExplicitModelArg = extraArgs.some(
    (a) => a === '--model' || a.startsWith('--model=')
  );
  const args = hasExplicitModelArg
    ? [...extraArgs]
    : ['--model', with1m(resolvedMain), ...extraArgs];

  return { bin: 'claude', args, env, model: resolvedMain };
}

function runInteractiveChild(bin, args, env) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      stdio: 'inherit',
      env,
    });
    child.on('error', (err) => {
      if (err.code === 'ENOENT') {
        printErr(`Binary \`${bin}\` was not found in your PATH.`);
        printInfo(
          `Install \`${bin}\` first, or check guides at ${c.cyan(DOCS_CLIENTS_URL)}`
        );
        resolve(127);
        return;
      }
      printErr(`Failed to start \`${bin}\`: ${err.message}`);
      resolve(1);
    });
    child.on('exit', (code, signal) => {
      if (signal) {
        resolve(1);
        return;
      }
      resolve(code ?? 0);
    });
  });
}

export async function launchClient(
  clientName,
  {
    flagKey = null,
    model = null,
    ref = null,
    extraArgs = [],
    homeDir = os.homedir(),
  } = {}
) {
  const apiKey = await ensureApiKey({ flagKey, ref });
  const target = clientName.toLowerCase();
  const manifestRes = await fetchCliManifest({ timeoutMs: 3000 });
  const manifest = manifestRes.manifest;
  const defaults = getManifestDefaults(manifest);
  const aliases = mergeModelAliases(manifest);
  const manifestModels = normalizeManifestModels(manifest);

  if (target === 'claude' || target === 'claude-code') {
    const spec = buildClaudeLaunchSpec({
      apiKey,
      model: model || defaults.coding,
      haikuModel: defaults.fast,
      extraArgs,
      aliases,
    });
    console.log(
      c.dim(
        `[bf16] Launching Claude Code → ${spec.model} [1M] · subagents on ${defaults.fast} · ZDR`
      )
    );
    const code = await runInteractiveChild(spec.bin, spec.args, spec.env);
    if (code !== 0) {
      printInfo(
        `Need more credits or hit 402? Top up at ${c.cyan(CREDITS_URL)}`
      );
    }
    process.exitCode = code;
    return;
  }

  if (target === 'codex') {
    const resolvedModel = resolveModelId(
      model || defaults.flagship,
      aliases,
      defaults.flagship
    );
    const matched = manifestModels.find((m) => m.id === resolvedModel);
    const codexDir = path.join(homeDir, '.codex');
    const profilePath = path.join(codexDir, 'bf16.config.toml');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      profilePath,
      buildCodexProfileToml(resolvedModel, {
        contextWindow: matched?.contextWindow || 1048576,
      }),
      'utf8'
    );

    const env = { ...process.env, BF16_API_KEY: apiKey };
    console.log(
      c.dim(
        `[bf16] Launching Codex (--profile bf16) → ${resolvedModel} [1M] · /v1/responses`
      )
    );
    const code = await runInteractiveChild(
      'codex',
      ['--profile', 'bf16', ...extraArgs],
      env
    );
    process.exitCode = code;
    return;
  }

  if (target === 'opencode') {
    const resolvedModel = resolveModelId(
      model || defaults.flagship,
      aliases,
      defaults.flagship
    );
    const modelsRes =
      manifestModels.length > 0
        ? { models: manifestModels }
        : await fetchModels(apiKey, { timeoutMs: 4000 });
    const ocDir = path.join(homeDir, '.config', 'opencode');
    const ocConfigPath = path.join(ocDir, 'bf16.json');
    fs.mkdirSync(ocDir, { recursive: true });
    fs.writeFileSync(
      ocConfigPath,
      `${JSON.stringify(buildOpenCodeConfig(modelsRes.models), null, 2)}\n`,
      'utf8'
    );
    const env = {
      ...process.env,
      BF16_API_KEY: apiKey,
      OPENCODE_CONFIG: ocConfigPath,
    };
    const hasModelArg = extraArgs.some(
      (a) => a === '--model' || a.startsWith('--model=')
    );
    const args = hasModelArg
      ? extraArgs
      : ['--model', `bf16/${resolvedModel}`, ...extraArgs];
    console.log(
      c.dim(
        `[bf16] Launching OpenCode (isolated bf16.json) → bf16/${resolvedModel} [1M]`
      )
    );
    const code = await runInteractiveChild('opencode', args, env);
    process.exitCode = code;
    return;
  }

  if (target === 'goose') {
    const resolvedModel = resolveModelId(
      model || defaults.flagship,
      aliases,
      defaults.flagship
    );
    const env = {
      ...process.env,
      BF16_API_KEY: apiKey,
      GOOSE_PROVIDER: 'openai',
      OPENAI_HOST: API_ORIGIN,
      OPENAI_API_KEY: apiKey,
      GOOSE_MODEL: resolvedModel,
    };
    const args = extraArgs.length > 0 ? extraArgs : ['session'];
    console.log(c.dim(`[bf16] Launching Goose → ${resolvedModel} [1M]`));
    const code = await runInteractiveChild('goose', args, env);
    process.exitCode = code;
    return;
  }

  if (target === 'pi') {
    const resolvedModel = resolveModelId(
      model || defaults.coding,
      aliases,
      defaults.coding
    );
    const modelsRes =
      manifestModels.length > 0
        ? { models: manifestModels }
        : await fetchModels(apiKey, { timeoutMs: 4000 });
    const piDir = path.join(homeDir, '.pi', 'agent');
    const piFile = path.join(piDir, 'models.json');
    fs.mkdirSync(piDir, { recursive: true });
    let existing = {};
    if (fs.existsSync(piFile)) {
      try {
        existing = JSON.parse(fs.readFileSync(piFile, 'utf8'));
      } catch {
        existing = {};
      }
    }
    const generated = buildPiModelsConfig(modelsRes.models);
    const merged = {
      ...existing,
      providers: {
        ...(existing.providers || {}),
        bf16: generated.providers.bf16,
      },
    };
    fs.writeFileSync(piFile, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    const env = { ...process.env, BF16_API_KEY: apiKey };
    const args =
      extraArgs.length > 0
        ? extraArgs
        : ['--provider', 'bf16', '--model', resolvedModel];
    console.log(c.dim(`[bf16] Launching Pi → bf16/${resolvedModel} [1M]`));
    const code = await runInteractiveChild('pi', args, env);
    process.exitCode = code;
    return;
  }

  if (target === 'qwen' || target === 'qwen-code') {
    const resolvedModel = resolveModelId(
      model || defaults.flagship,
      aliases,
      defaults.flagship
    );
    const env = {
      ...process.env,
      BF16_API_KEY: apiKey,
      OPENAI_BASE_URL: OPENAI_BASE_URL,
      OPENAI_API_KEY: apiKey,
      OPENAI_MODEL: resolvedModel,
    };
    console.log(c.dim(`[bf16] Launching Qwen Code → ${resolvedModel} [1M]`));
    const code = await runInteractiveChild('qwen', extraArgs, env);
    process.exitCode = code;
    return;
  }

  printErr(`Unknown launcher "${clientName}".`);
  printInfo('Supported launchers: claude, codex, opencode, goose, pi, qwen');
  process.exitCode = 1;
}

export function detectInstalledClients(homeDir = os.homedir()) {
  const candidates = [
    {
      id: 'claude',
      name: 'Claude Code',
      detected:
        commandExists('claude') || fs.existsSync(path.join(homeDir, '.claude')),
      mode: 'launcher',
    },
    {
      id: 'codex',
      name: 'OpenAI Codex CLI',
      detected:
        commandExists('codex') || fs.existsSync(path.join(homeDir, '.codex')),
      mode: 'profile-file',
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      detected:
        commandExists('opencode') ||
        fs.existsSync(path.join(homeDir, '.config', 'opencode')),
      mode: 'isolated-config',
    },
    {
      id: 'pi',
      name: 'Pi Coding Agent',
      detected: commandExists('pi') || fs.existsSync(path.join(homeDir, '.pi')),
      mode: 'merge-json',
    },
    {
      id: 'goose',
      name: 'Goose CLI',
      detected:
        commandExists('goose') ||
        fs.existsSync(path.join(homeDir, '.config', 'goose')),
      mode: 'launcher',
    },
    {
      id: 'zed',
      name: 'Zed IDE',
      detected:
        commandExists('zed') ||
        fs.existsSync(path.join(homeDir, '.config', 'zed')),
      mode: 'merge-json',
    },
    {
      id: 'workbuddy',
      name: 'WorkBuddy',
      detected: fs.existsSync(path.join(homeDir, '.workbuddy')),
      mode: 'merge-json',
    },
    {
      id: 'qwen-code',
      name: 'Qwen Code',
      detected: commandExists('qwen'),
      mode: 'launcher',
    },
    {
      id: 'openclaw',
      name: 'OpenClaw',
      detected:
        commandExists('openclaw') ||
        fs.existsSync(path.join(homeDir, '.openclaw')),
      mode: 'guide',
    },
    {
      id: 'hermes',
      name: 'Hermes Agent',
      detected:
        commandExists('hermes') || fs.existsSync(path.join(homeDir, '.hermes')),
      mode: 'guide',
    },
  ];
  return candidates;
}

function readJsonOrEmpty(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

/** Returns a non-destructive setup preview for any supported client slug. */
export function buildClientSetupPreview(
  clientId,
  { manifest = null, models = FALLBACK_MODELS } = {}
) {
  const id = String(clientId || '').toLowerCase();
  const defaults = getManifestDefaults(manifest);
  const totalClients = positiveIntOr(
    manifest?.clients?.total_count,
    DEFAULT_CLIENT_COUNT
  );
  const snippets = buildClientSnippets({ manifest, models });
  const knownSlugs = Array.isArray(manifest?.clients?.slugs)
    ? manifest.clients.slugs
    : [];

  const canonicalSlug = id === 'claude' ? 'claude-code' : id;
  if (snippets[canonicalSlug]) {
    const sn = snippets[canonicalSlug];
    return {
      clientId: canonicalSlug,
      supported: true,
      configPath: sn.config_path_macos || sn.config_path || null,
      protocol: sn.protocol,
      baseUrl: sn.base_url,
      defaultModel: sn.default_model,
      snippet: sn,
      docsUrl: `${DOCS_CLIENTS_URL}/${canonicalSlug}`,
    };
  }

  if (knownSlugs.includes(canonicalSlug)) {
    const isAnthropic = ANTHROPIC_CLIENTS.includes(canonicalSlug);
    return {
      clientId: canonicalSlug,
      supported: true,
      configPath: null,
      protocol: isAnthropic ? 'anthropic' : 'openai-completions',
      baseUrl: isAnthropic ? API_ORIGIN : OPENAI_BASE_URL,
      defaultModel: defaults.flagship,
      snippet: null,
      docsUrl: `${DOCS_CLIENTS_URL}/${canonicalSlug}`,
    };
  }

  return {
    clientId: id,
    supported: false,
    docsUrl: DOCS_CLIENTS_URL,
    reason: `See full illustrated guides for ${totalClients} clients at ${DOCS_CLIENTS_URL}`,
  };
}

/**
 * Safely writes isolated or merged client configs with automatic backup
 * (codex, opencode, pi, zed, workbuddy). Other clients get a hint to run or copy.
 */
export function applySetupForClient({
  clientId,
  session,
  models = FALLBACK_MODELS,
  manifest = null,
  apiKey = null,
  homeDir = os.homedir(),
}) {
  const id = clientId.toLowerCase();
  const defaults = getManifestDefaults(manifest);
  const totalClients = positiveIntOr(
    manifest?.clients?.total_count,
    DEFAULT_CLIENT_COUNT
  );
  const snippets = buildClientSnippets({ manifest, models });

  if (id === 'codex') {
    const matched = models.find((m) => m.id === defaults.flagship);
    const target = path.join(homeDir, '.codex', 'bf16.config.toml');
    recordFileBeforeWrite(session, target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      buildCodexProfileToml(defaults.flagship, {
        contextWindow: matched?.contextWindow || 1048576,
      }),
      'utf8'
    );
    return {
      clientId: 'codex',
      file: target,
      runHint: 'codex --profile bf16  (or: npx bf16ai codex)',
    };
  }

  if (id === 'opencode') {
    const target = path.join(homeDir, '.config', 'opencode', 'bf16.json');
    recordFileBeforeWrite(session, target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      `${JSON.stringify(buildOpenCodeConfig(models), null, 2)}\n`,
      'utf8'
    );
    return {
      clientId: 'opencode',
      file: target,
      runHint: 'npx bf16ai opencode',
    };
  }

  if (id === 'pi') {
    const target = path.join(homeDir, '.pi', 'agent', 'models.json');
    recordFileBeforeWrite(session, target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let existing = {};
    try {
      existing = readJsonOrEmpty(target);
    } catch {
      existing = {};
    }
    const generated = buildPiModelsConfig(models);
    const merged = {
      ...existing,
      providers: {
        ...(existing.providers || {}),
        bf16: generated.providers.bf16,
      },
    };
    fs.writeFileSync(target, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    return {
      clientId: 'pi',
      file: target,
      runHint: `pi --provider bf16 --model ${shellArg(defaults.coding)}`,
    };
  }

  if (id === 'zed') {
    const target = path.join(homeDir, '.config', 'zed', 'settings.json');
    recordFileBeforeWrite(session, target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let existing = {};
    try {
      existing = readJsonOrEmpty(target);
    } catch {
      return {
        clientId: 'zed',
        file: target,
        skipped: true,
        reason: `settings.json has comments/JSONC — configure bf16 via Zed UI or ${DOCS_CLIENTS_URL}/zed`,
      };
    }
    const merged = {
      ...existing,
      language_models: {
        ...(existing.language_models || {}),
        openai_compatible: {
          ...(existing.language_models?.openai_compatible || {}),
          bf16: buildZedProviderSnippet(models),
        },
      },
    };
    fs.writeFileSync(target, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    return {
      clientId: 'zed',
      file: target,
      runHint: 'Open Zed → Assistant Settings → select bf16.ai',
    };
  }

  if (id === 'workbuddy') {
    const target = path.join(homeDir, '.workbuddy', 'models.json');
    recordFileBeforeWrite(session, target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let existing = [];
    if (fs.existsSync(target)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
        if (Array.isArray(parsed)) existing = parsed;
      } catch {
        existing = [];
      }
    }
    const entries = buildWorkBuddyModelsJson({
      manifest,
      models,
      apiKey: apiKey || '$BF16_API_KEY',
    });
    const entryIds = new Set(entries.map((e) => e.id));
    const merged = [...existing.filter((e) => !entryIds.has(e?.id)), ...entries];
    fs.writeFileSync(target, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
    return {
      clientId: 'workbuddy',
      file: target,
      runHint: `Open WorkBuddy → Settings → Models → select ${entries[0]?.id || defaults.flagship}`,
    };
  }

  if (id === 'claude' || id === 'claude-code') {
    return {
      clientId: 'claude',
      file: null,
      runHint:
        'npx bf16ai claude  (zero-touch — never overwrites ~/.claude/settings.json)',
    };
  }

  if (id === 'goose') {
    return {
      clientId: 'goose',
      file: null,
      runHint: 'npx bf16ai goose',
    };
  }

  if (id === 'qwen' || id === 'qwen-code') {
    return {
      clientId: 'qwen-code',
      file: null,
      runHint: 'npx bf16ai qwen',
    };
  }

  if (id === 'openclaw') {
    return {
      clientId: 'openclaw',
      file: null,
      runHint: snippets.openclaw.command,
    };
  }

  if (id === 'hermes') {
    return {
      clientId: 'hermes',
      file: null,
      runHint: snippets.hermes.command,
    };
  }

  if (snippets[id]) {
    const sn = snippets[id];
    const hint =
      sn.command ||
      `Base URL: ${sn.base_url} · Default model: ${sn.default_model} · Guide: ${DOCS_CLIENTS_URL}/${id}`;
    return {
      clientId: id,
      file: null,
      snippet: sn,
      runHint: hint,
    };
  }

  const knownSlugs = Array.isArray(manifest?.clients?.slugs)
    ? manifest.clients.slugs
    : [];
  if (knownSlugs.includes(id)) {
    const baseUrl = ANTHROPIC_CLIENTS.includes(id) ? API_ORIGIN : OPENAI_BASE_URL;
    return {
      clientId: id,
      file: null,
      runHint: `Base URL: ${baseUrl} · Default model: ${defaults.flagship} · Guide: ${DOCS_CLIENTS_URL}/${id}`,
    };
  }

  return {
    clientId: id,
    file: null,
    skipped: true,
    reason: `See full illustrated guides for ${totalClients} clients at ${DOCS_CLIENTS_URL}`,
  };
}

export async function runSetup({
  targetClient = null,
  flagKey = null,
  ref = null,
  dryRun = false,
  homeDir = os.homedir(),
} = {}) {
  printHeader(
    'setup',
    'Auto-detect coding agents and configure bf16.ai safely with backups'
  );

  const apiKey = dryRun
    ? flagKey || process.env.BF16_API_KEY || null
    : await ensureApiKey({ flagKey, ref });
  const manifestRes = await fetchCliManifest({ timeoutMs: 3000 });
  const manifest = manifestRes.manifest;
  const manifestModels = normalizeManifestModels(manifest);
  const modelsRes =
    manifestModels.length > 0
      ? { models: manifestModels }
      : await fetchModels(apiKey, { timeoutMs: 5000 });
  const detected = detectInstalledClients(homeDir);

  let targets = [];
  if (targetClient && targetClient !== 'all') {
    targets = [targetClient.toLowerCase()];
  } else {
    targets = detected.filter((d) => d.detected).map((d) => d.id);
    if (targets.length === 0) {
      targets = ['claude', 'codex', 'opencode'];
    }
  }

  printInfo(`Detected/selected tools: ${c.bold(targets.join(', '))}`);
  if (dryRun) {
    printWarn('Dry run mode — no files will be written.');
    for (const id of targets) {
      const preview = buildClientSetupPreview(id, {
        manifest,
        models: modelsRes.models,
      });
      if (!preview.supported) {
        printWarn(`${c.bold(id)}: ${preview.reason}`);
        continue;
      }
      printOk(
        `${c.bold(preview.clientId)} (${preview.protocol}) → ${preview.baseUrl} · model: ${preview.defaultModel}`
      );
      if (preview.configPath) {
        printInfo(`Target config file: ${c.dim(preview.configPath)}`);
      }
      if (preview.snippet) {
        console.log(
          typeof preview.snippet === 'string'
            ? preview.snippet
            : JSON.stringify(preview.snippet, null, 2)
        );
      }
      printInfo(`Guide: ${c.cyan(preview.docsUrl)}`);
    }
    return;
  }

  const session = createBackupSession('setup', homeDir);
  const results = [];
  for (const id of targets) {
    const res = applySetupForClient({
      clientId: id,
      session,
      models: modelsRes.models,
      manifest,
      apiKey,
      homeDir,
    });
    results.push(res);
  }
  const backupManifest = finalizeBackupSession(session);

  console.log('');
  for (const r of results) {
    if (r.skipped) {
      printWarn(`${c.bold(r.clientId)}: ${r.reason}`);
    } else if (r.file) {
      printOk(`${c.bold(r.clientId)}: wrote ${c.dim(r.file)}`);
      console.log(`      Run: ${c.cyan(r.runHint)}`);
    } else {
      printOk(`${c.bold(r.clientId)}: ready`);
      console.log(`      Run: ${c.cyan(r.runHint)}`);
    }
  }

  console.log('');
  if (backupManifest) {
    printInfo(
      `Backup saved (${backupManifest.entries.length} file${backupManifest.entries.length === 1 ? '' : 's'}). ` +
        `Rollback anytime: ${c.cyan('npx bf16ai undo')}`
    );
  }
  printInfo(
    `Optional: run ${c.cyan('npx bf16ai statusline --install')} or ${c.cyan('npx bf16ai install-skill')} for Claude Code.`
  );
}

export {
  DEFAULT_FAST_MODEL,
  DEFAULT_FLASH_VISION_MODEL,
  DEFAULT_MAIN_MODEL,
  DEFAULT_PRO_MODEL,
};
