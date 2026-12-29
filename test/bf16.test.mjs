import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parseArgs } from '../bin/bf16.mjs';
import {
  DEFAULT_FAST_MODEL,
  DEFAULT_FAST_TURBO_MODEL,
  DEFAULT_MAIN_MODEL,
  DEFAULT_PRO_MODEL,
  DEFAULT_QWEN_MODEL,
  FALLBACK_MODELS,
  getManifestDefaults,
  mergeModelAliases,
  MODEL_ALIASES,
  normalizeManifestModels,
  resolveModelId,
  shellArg,
} from '../src/constants.mjs';
import {
  clearCliManifestCache,
  fetchCliManifest,
  fetchModels,
} from '../src/api.mjs';
import {
  clearCredentials,
  loadCredentials,
  resolveApiKey,
  saveCredentials,
} from '../src/credentials.mjs';
import {
  createBackupSession,
  finalizeBackupSession,
  listBackupSessions,
  recordFileBeforeWrite,
  restoreBackupSession,
} from '../src/backup.mjs';
import {
  applySetupForClient,
  buildClaudeLaunchSpec,
  buildClientSetupPreview,
  buildCodexProfileToml,
  buildOpenCodeConfig,
  buildPiModelsConfig,
  buildZedProviderSnippet,
} from '../src/clients.mjs';
import { diagnoseEnvIssues } from '../src/doctor.mjs';
import { formatTokenRate } from '../src/ui.mjs';
import { calculateCost } from '../src/models.mjs';
import {
  buildCliAuthUrl,
  isAllowedOrigin,
  startLoopbackAuthServer,
} from '../src/auth.mjs';
import {
  formatStatuslineText,
  installClaudeStatusline,
} from '../src/statusline.mjs';
import { installSidecarSkill } from '../src/skill.mjs';
import { selectSmartModel } from '../src/proxy.mjs';

function makeTmpHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bf16-test-'));
}

test('parseArgs parses commands, flags, and passthrough args after --', () => {
  const res = parseArgs([
    'claude',
    '--fast',
    '--ref=FRIEND42',
    '--',
    '-p',
    'audit auth',
  ]);
  assert.equal(res.command, 'claude');
  assert.equal(res.flags.fast, true);
  assert.equal(res.flags.ref, 'FRIEND42');
  assert.deepEqual(res.passthrough, ['-p', 'audit auth']);
});

test('resolveModelId expands aliases cleanly', () => {
  assert.equal(resolveModelId('main'), DEFAULT_MAIN_MODEL);
  assert.equal(resolveModelId('fast'), DEFAULT_FAST_MODEL);
  assert.equal(resolveModelId('1214'), DEFAULT_FAST_MODEL);
  assert.equal(resolveModelId('1214-fast'), DEFAULT_FAST_TURBO_MODEL);
  assert.equal(resolveModelId('turbo'), DEFAULT_FAST_TURBO_MODEL);
  assert.equal(resolveModelId('1017'), DEFAULT_FAST_MODEL);
  assert.equal(resolveModelId('exl3'), DEFAULT_FAST_MODEL);
  assert.equal(resolveModelId('qwen'), DEFAULT_QWEN_MODEL);
  assert.equal(resolveModelId('qwen4'), DEFAULT_QWEN_MODEL);
  assert.equal(resolveModelId('pro'), DEFAULT_PRO_MODEL);
  assert.equal(resolveModelId('custom/model'), 'custom/model');
});

test('FALLBACK_MODELS matches current 1214, 1214 Fast, and Qwen4 specs', () => {
  const byId = new Map(FALLBACK_MODELS.map((m) => [m.id, m]));
  assert.equal(FALLBACK_MODELS.length, 7);
  assert.equal(byId.has('bf16/deepseek-v4.1-flash-1017-exl3-2.5bpw'), false);

  const ds1214 = byId.get(DEFAULT_FAST_MODEL);
  assert.equal(ds1214.inputPerMillion, 0.0765);
  assert.equal(ds1214.cachedInputPerMillion, 0.030);
  assert.equal(ds1214.outputPerMillion, 0.342);
  assert.equal(ds1214.maxOutputTokens, 131072);

  const dsFast = byId.get(DEFAULT_FAST_TURBO_MODEL);
  assert.equal(dsFast.name, 'DeepSeek V4.1 Flash 1214 Fast (Uncensored)');
  assert.equal(dsFast.contextWindow, 1048576);
  assert.equal(dsFast.maxOutputTokens, 131072);
  assert.equal(dsFast.inputPerMillion, 0.108);
  assert.equal(dsFast.cachedInputPerMillion, 0.050);
  assert.equal(dsFast.outputPerMillion, 0.405);

  const qwen = byId.get(DEFAULT_QWEN_MODEL);
  assert.equal(qwen.inputPerMillion, 0.058);
  assert.equal(qwen.outputPerMillion, 0.34);
  assert.equal(qwen.maxOutputTokens, 131072);

  const glm54 = byId.get('zai-org/glm-5.4-uncensored');
  assert.equal(glm54.name, 'GLM-5.4 (Uncensored)');
  assert.equal(glm54.inputPerMillion, 2.0);
  assert.equal(glm54.cachedInputPerMillion, 0.28);
  assert.equal(glm54.outputPerMillion, 4.4);
  assert.equal(glm54.maxOutputTokens, 131072);
  assert.equal(glm54.supportsVision, true);
});

test('GLM-5.4 is listed but no default or shorthand picks it', () => {
  assert.equal(resolveModelId('glm'), DEFAULT_MAIN_MODEL);
  assert.equal(DEFAULT_MAIN_MODEL, 'zai-org/glm-5.3-uncensored');
  assert.ok(!Object.values(MODEL_ALIASES).includes('zai-org/glm-5.4-uncensored'));
});

test('buildZedProviderSnippet keeps all concrete models even when routers appear first', () => {
  const routerPrefixed = [
    { id: 'bf16/auto', name: 'Router' },
    { id: 'bf16/auto:fast', name: 'Router Fast' },
    { id: 'bf16/auto:coding', name: 'Router Coding' },
    { id: 'bf16/auto:reasoning', name: 'Router Reasoning' },
    ...FALLBACK_MODELS,
  ];
  const zed = buildZedProviderSnippet(routerPrefixed);
  const ids = zed.available_models.map((m) => m.name);
  assert.equal(ids.length, routerPrefixed.length);
  assert.ok(ids.includes(DEFAULT_QWEN_MODEL));
  assert.ok(ids.includes(DEFAULT_MAIN_MODEL));
  assert.ok(ids.includes(DEFAULT_PRO_MODEL));
  assert.ok(ids.includes(DEFAULT_FAST_TURBO_MODEL));
});

test('credentials save/load/resolve/clear respects precedence and 0600 permissions', () => {
  const home = makeTmpHome();
  try {
    const { filePath } = saveCredentials(
      { apiKey: 'sk-bf16-v1-test123456', referralCode: 'ABC123' },
      home
    );
    const stat = fs.statSync(filePath);
    if (process.platform !== 'win32') {
      assert.equal(stat.mode & 0o777, 0o600);
    }
    const loaded = loadCredentials(home);
    assert.equal(loaded.apiKey, 'sk-bf16-v1-test123456');
    assert.equal(loaded.referralCode, 'ABC123');

    assert.equal(
      resolveApiKey({ flagKey: 'sk-flag', env: { BF16_API_KEY: 'sk-env' }, homeDir: home })
        .source,
      'flag'
    );
    assert.equal(
      resolveApiKey({ env: { BF16_API_KEY: 'sk-env' }, homeDir: home }).source,
      'env'
    );
    assert.equal(
      resolveApiKey({ env: {}, homeDir: home }).source,
      'credentials'
    );

    assert.equal(clearCredentials(home), true);
    assert.equal(loadCredentials(home), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('buildClaudeLaunchSpec strips ANTHROPIC_API_KEY and sets 1M + subagent pins', () => {
  const spec = buildClaudeLaunchSpec({
    apiKey: 'sk-bf16-v1-demo',
    model: 'main',
    baseEnv: {
      PATH: '/usr/bin',
      ANTHROPIC_API_KEY: 'sk-ant-old-conflict',
    },
  });
  assert.equal(spec.bin, 'claude');
  assert.equal('ANTHROPIC_API_KEY' in spec.env, false);
  assert.equal(spec.env.ANTHROPIC_BASE_URL, 'https://api.bf16.ai');
  assert.equal(spec.env.ANTHROPIC_AUTH_TOKEN, 'sk-bf16-v1-demo');
  assert.equal(spec.env.ENABLE_TOOL_SEARCH, 'false');
  assert.equal(
    spec.env.ANTHROPIC_DEFAULT_HAIKU_MODEL,
    `${DEFAULT_FAST_MODEL}[1m]`
  );
  assert.equal(
    spec.env.CLAUDE_CODE_SUBAGENT_MODEL,
    `${DEFAULT_FAST_MODEL}[1m]`
  );
  assert.deepEqual(spec.args, ['--model', `${DEFAULT_MAIN_MODEL}[1m]`]);
});

test('setup + backup + undo restores existing files and deletes created files cleanly', () => {
  const home = makeTmpHome();
  try {
    // Pre-existing Pi models.json should be preserved on undo
    const piPath = path.join(home, '.pi', 'agent', 'models.json');
    fs.mkdirSync(path.dirname(piPath), { recursive: true });
    const originalPi = JSON.stringify({ providers: { custom: { baseUrl: 'https://example.com' } } });
    fs.writeFileSync(piPath, originalPi, 'utf8');

    const session = createBackupSession('setup', home);
    applySetupForClient({ clientId: 'codex', session, homeDir: home });
    applySetupForClient({ clientId: 'opencode', session, homeDir: home });
    applySetupForClient({ clientId: 'pi', session, homeDir: home });
    const manifest = finalizeBackupSession(session);
    assert.equal(manifest.entries.length, 3);

    const codexFile = path.join(home, '.codex', 'bf16.config.toml');
    const ocFile = path.join(home, '.config', 'opencode', 'bf16.json');
    assert.equal(fs.existsSync(codexFile), true);
    assert.equal(fs.existsSync(ocFile), true);

    const updatedPi = JSON.parse(fs.readFileSync(piPath, 'utf8'));
    assert.ok(updatedPi.providers.bf16);
    assert.ok(updatedPi.providers.custom);

    assert.equal(listBackupSessions(home).length, 1);

    const undone = restoreBackupSession(null, home);
    assert.equal(undone.ok, true);
    assert.equal(fs.existsSync(codexFile), false);
    assert.equal(fs.existsSync(ocFile), false);
    assert.equal(fs.readFileSync(piPath, 'utf8'), originalPi);
    assert.equal(listBackupSessions(home).length, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('buildCodexProfileToml and buildOpenCodeConfig emit valid config structures', () => {
  const toml = buildCodexProfileToml();
  assert.match(toml, /wire_api = "responses"/);
  assert.match(toml, /model_context_window = 1048576/);

  const oc = buildOpenCodeConfig();
  assert.equal(oc.provider.bf16.options.baseURL, 'https://api.bf16.ai/v1');
  assert.ok(oc.provider.bf16.models[DEFAULT_MAIN_MODEL]);
});

test('diagnoseEnvIssues flags dual Anthropic auth and trailing /v1 mistakes', () => {
  const issues = diagnoseEnvIssues({
    ANTHROPIC_API_KEY: 'sk-ant',
    ANTHROPIC_AUTH_TOKEN: 'sk-bf16',
    ANTHROPIC_BASE_URL: 'https://api.bf16.ai/v1',
    OPENAI_HOST: 'https://api.bf16.ai/v1/',
  });
  const codes = issues.map((i) => i.code);
  assert.deepEqual(codes, [
    'dual_anthropic_auth',
    'anthropic_trailing_v1',
    'goose_trailing_v1',
  ]);
});

test('calculateCost computes cached + fresh + output USD accurately', () => {
  const res = calculateCost({
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    cacheHitRatio: 0.8,
    inputPerMillion: 1.0,
    cachedInputPerMillion: 0.2,
    outputPerMillion: 4.0,
  });
  // Fresh: 0.2M * $1 = $0.20; Cached: 0.8M * $0.20 = $0.16; Output: 0.1M * $4 = $0.40 => $0.76
  assert.equal(Number(res.totalUsd.toFixed(4)), 0.76);
});

test('loopback OAuth server validates state, CORS, and receives JSON POST key', async () => {
  const state = 'abcdef0123456789abcdef0123456789';
  const srv = await startLoopbackAuthServer({ expectedState: state, timeoutMs: 5000 });
  try {
    const authUrl = buildCliAuthUrl({
      callbackUrl: srv.callbackUrl,
      state,
      device: 'macOS',
      ref: 'FRIEND99',
    });
    assert.match(authUrl, /https:\/\/bf16\.ai\/cli-auth\?/);
    assert.match(authUrl, /ref=FRIEND99/);
    assert.equal(isAllowedOrigin('https://bf16.ai'), true);
    assert.equal(isAllowedOrigin('https://evil.example.com'), false);

    // Wrong state must be rejected with 400
    const badRes = await fetch(srv.callbackUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://bf16.ai',
      },
      body: JSON.stringify({ state: 'wrong', key: 'sk-bf16-v1-abc' }),
    });
    assert.equal(badRes.status, 400);
    assert.equal(badRes.headers.get('access-control-allow-origin'), 'https://bf16.ai');

    // Valid state resolves payload cleanly
    const goodRes = await fetch(srv.callbackUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://bf16.ai',
      },
      body: JSON.stringify({
        state,
        key: 'sk-bf16-v1-livekey',
        ref: 'MYREF1',
        name: 'CLI · macOS',
      }),
    });
    assert.equal(goodRes.status, 200);
    const payload = await srv.waitForAuth();
    assert.equal(payload.key, 'sk-bf16-v1-livekey');
    assert.equal(payload.ref, 'MYREF1');
  } finally {
    srv.close();
  }
});

test('statusline formatting and install/undo work cleanly', () => {
  const line = formatStatuslineText({
    stdinPayload: {
      model: { id: 'zai-org/glm-5.3-uncensored[1m]' },
      context_window: { used_percentage: 22 },
    },
    me: { balance: { available_usd: 14.25 }, tier: { id: 2 } },
  });
  assert.match(line, /bf16 · glm-5\.3\[1m\] · ctx 22% · bal \$14\.25 T2/);

  const lowLine = formatStatuslineText({
    me: { balance: { available_usd: 0.04 }, tier: { id: 0 } },
  });
  assert.match(lowLine, /LOW \$0\.040 T0/);

  const home = makeTmpHome();
  try {
    const settingsPath = installClaudeStatusline({ homeDir: home });
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(parsed.statusLine.command, 'npx -y bf16ai statusline');
    const undone = restoreBackupSession(null, home);
    assert.equal(undone.ok, true);
    assert.equal(fs.existsSync(settingsPath), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('installSidecarSkill installs Claude + Codex skills and MCP config with rollback', () => {
  const home = makeTmpHome();
  const cwd = makeTmpHome();
  try {
    const { installed } = installSidecarSkill({
      client: 'all',
      withMcp: true,
      homeDir: home,
      cwd,
    });
    assert.equal(installed.length, 3);
    assert.equal(
      fs.existsSync(path.join(home, '.claude', 'skills', 'bf16', 'SKILL.md')),
      true
    );
    const skillMd = fs.readFileSync(
      path.join(home, '.claude', 'skills', 'bf16', 'SKILL.md'),
      'utf8'
    );
    assert.match(skillMd, /bf16_complete/);
    assert.match(skillMd, /bf16_list_models/);
    assert.doesNotMatch(skillMd, /bf16_chat|bf16_models/);
    assert.equal(
      fs.existsSync(path.join(home, '.codex', 'skills', 'bf16', 'SKILL.md')),
      true
    );
    const mcp = JSON.parse(fs.readFileSync(path.join(cwd, '.mcp.json'), 'utf8'));
    assert.deepEqual(mcp.mcpServers.bf16.args, ['-y', 'bf16-mcp-server']);

    const undone = restoreBackupSession(null, home);
    assert.equal(undone.ok, true);
    assert.equal(fs.existsSync(path.join(cwd, '.mcp.json')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('selectSmartModel routes simple vs heavy prompts appropriately', () => {
  assert.equal(
    selectSmartModel(
      { messages: [{ role: 'user', content: 'Summarize this line.' }] },
      { fastModel: 'fast-m', proModel: 'pro-m' }
    ),
    'fast-m'
  );
  assert.equal(
    selectSmartModel(
      {
        messages: [{ role: 'user', content: 'x'.repeat(20_000) }],
      },
      { fastModel: 'fast-m', proModel: 'pro-m' }
    ),
    'pro-m'
  );
  assert.equal(
    selectSmartModel(
      { messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'enabled' } },
      { fastModel: 'fast-m', proModel: 'pro-m' }
    ),
    'pro-m'
  );
});

test('thin-client manifest resolves synthetic future model, alias, pricing, and future client slug with zero code changes', async () => {
  clearCliManifestCache();
  const futureManifest = {
    schema_version: 1,
    generated_at: '2027-01-01T00:00:00Z',
    endpoints: {
      openai_base_url: 'https://api.bf16.ai/v1',
      anthropic_base_url: 'https://api.bf16.ai',
      mcp_url: 'https://api.bf16.ai/mcp',
      models_url: 'https://api.bf16.ai/v1/models',
      docs_clients_url: 'https://bf16.ai/docs/clients',
    },
    defaults: {
      flagship: 'acme/future-v9-uncensored',
      fast: 'acme/future-v9-uncensored',
      coding: 'acme/future-v9-uncensored',
      reasoning: 'acme/future-v9-uncensored',
      budget: 'acme/future-v9-uncensored',
      router: 'bf16/auto',
    },
    aliases: {
      future9: 'acme/future-v9-uncensored',
      auto: 'bf16/auto',
    },
    families: ['acme', 'bf16'],
    models: [
      {
        id: 'acme/future-v9-uncensored',
        name: 'Acme Future V9 (Uncensored)',
        family: 'acme',
        is_router: false,
        sort_order: 1,
        context_window: 2097152,
        max_output_tokens: 262144,
        pricing_per_million: { input: 0.11, cached_input: 0.02, output: 0.44 },
        capabilities: {
          vision: true,
          tool_calling: true,
          reasoning: true,
          structured_outputs: true,
          reasoning_efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        },
        aliases: ['acme/future-v9-preview'],
      },
    ],
    clients: {
      total_count: 55,
      slugs: ['claude-code', 'workbuddy', 'future-ide'],
      snippets: {
        workbuddy: {
          protocol: 'openai-completions',
          base_url: 'https://api.bf16.ai/v1',
          config_path_macos: '~/.workbuddy/models.json',
          use_custom_protocol: false,
          default_model: 'acme/future-v9-uncensored',
          models_json: [
            {
              id: 'acme/future-v9-uncensored',
              name: 'Acme Future V9 (Uncensored)',
              vendor: 'Custom',
              url: 'https://api.bf16.ai/v1',
              apiKey: '$BF16_API_KEY',
              maxInputTokens: 262144,
              maxOutputTokens: 8192,
              supportsToolCall: true,
              supportsImages: false,
              supportsReasoning: true,
              useCustomProtocol: false,
            },
          ],
        },
        'future-ide': {
          protocol: 'openai-completions',
          base_url: 'https://api.bf16.ai/v1',
          default_model: 'acme/future-v9-uncensored',
          command: 'future-ide --provider bf16 --model acme/future-v9-uncensored',
        },
      },
    },
  };

  let fetchCalls = 0;
  const mockFetch = async () => {
    fetchCalls += 1;
    return {
      ok: true,
      status: 200,
      json: async () => futureManifest,
    };
  };

  const m1 = await fetchCliManifest({ fetchImpl: mockFetch });
  const m2 = await fetchCliManifest({ fetchImpl: mockFetch });
  assert.equal(m1.ok, true);
  assert.equal(m2.fromCache, true);
  assert.equal(fetchCalls, 1);

  const aliases = mergeModelAliases(m1.manifest);
  assert.equal(resolveModelId('future9', aliases), 'acme/future-v9-uncensored');
  assert.equal(getManifestDefaults(m1.manifest).flagship, 'acme/future-v9-uncensored');

  const modelsRes = await fetchModels(null, { fetchImpl: mockFetch });
  assert.equal(modelsRes.fromFallback, false);
  const futureModel = modelsRes.models.find((m) => m.id === 'acme/future-v9-uncensored');
  assert.ok(futureModel);
  assert.equal(futureModel.inputPerMillion, 0.11);
  assert.equal(futureModel.cachedInputPerMillion, 0.02);
  assert.equal(futureModel.outputPerMillion, 0.44);
  assert.equal(futureModel.maxOutputTokens, 262144);

  const futureClientPreview = buildClientSetupPreview('future-ide', {
    manifest: m1.manifest,
    models: normalizeManifestModels(m1.manifest),
  });
  assert.equal(futureClientPreview.supported, true);
  assert.equal(futureClientPreview.defaultModel, 'acme/future-v9-uncensored');
  assert.equal(futureClientPreview.baseUrl, 'https://api.bf16.ai/v1');

  const home = makeTmpHome();
  try {
    const session = createBackupSession('setup', home);
    const futureRes = applySetupForClient({
      clientId: 'future-ide',
      session,
      models: modelsRes.models,
      manifest: m1.manifest,
      homeDir: home,
    });
    assert.equal(futureRes.skipped, undefined);
    assert.match(futureRes.runHint, /https:\/\/api\.bf16\.ai\/v1 .*acme\/future-v9-uncensored/);

    const wbRes = applySetupForClient({
      clientId: 'workbuddy',
      session,
      models: modelsRes.models,
      manifest: m1.manifest,
      homeDir: home,
    });
    assert.ok(wbRes.file);
    const writtenWb = JSON.parse(fs.readFileSync(wbRes.file, 'utf8'));
    assert.equal(writtenWb[0].id, 'acme/future-v9-uncensored');
    assert.equal(writtenWb[0].useCustomProtocol, false);
    finalizeBackupSession(session);
    assert.equal(restoreBackupSession(null, home).ok, true);
    assert.equal(fs.existsSync(wbRes.file), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    clearCliManifestCache();
  }
});

test('fetchCliManifest falls back silently and gracefully when offline or server errors', async () => {
  clearCliManifestCache();
  const offlineRes = await fetchCliManifest({
    fetchImpl: async () => {
      throw new Error('ENOTFOUND api.bf16.ai');
    },
  });
  assert.equal(offlineRes.ok, false);
  assert.equal(offlineRes.manifest, null);
  assert.equal(offlineRes.fromFallback, true);

  const modelsRes = await fetchModels(null, {
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(modelsRes.fromFallback, true);
  assert.equal(modelsRes.models.length, FALLBACK_MODELS.length);
  clearCliManifestCache();
});

test('client configs cap the output limit below the model maximum', () => {
  const small = { id: 'example/small', maxOutputTokens: 8192 };
  const models = [...FALLBACK_MODELS, small];
  const opencode = buildOpenCodeConfig(models).provider.bf16.models;
  const pi = buildPiModelsConfig(models).providers.bf16.models;
  const zed = buildZedProviderSnippet(models).available_models;
  for (const m of models) {
    const expected = m === small ? 8192 : 32768;
    assert.equal(opencode[m.id].limit.output, expected);
    assert.equal(pi.find((x) => x.id === m.id).maxTokens, expected);
    assert.equal(zed.find((x) => x.name === m.id).max_output_tokens, expected);
  }
});

test('referral shows the referral page and no fixed bonus, with and without a code', () => {
  const home = makeTmpHome();
  const bin = fileURLToPath(new URL('../bin/bf16.mjs', import.meta.url));
  try {
    for (const args of [['referral'], ['referral', 'ABC123']]) {
      const res = spawnSync(process.execPath, [bin, ...args], {
        encoding: 'utf8',
        env: { ...process.env, HOME: home, USERPROFILE: home, BF16_API_KEY: '' },
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /https:\/\/bf16\.ai\/dashboard\/referrals/);
      assert.match(res.stdout, /see your referral page for the conditions/);
      assert.doesNotMatch(res.stdout, /\d+%/);
      assert.equal(res.stdout.includes('--ref=ABC123'), args.length === 2);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('published rates retain exact input and output precision', () => {
  for (const rate of [0.0765, 0.03, 0.342, 0.108, 0.05, 0.405]) {
    assert.equal(formatTokenRate(rate), `$${rate}`);
  }
});

const CLIENTS = [
  'claude',
  'claude-code',
  'codex',
  'opencode',
  'pi',
  'zed',
  'workbuddy',
  'deepseek-harness',
  'cursor',
  'cline',
  'openclaw',
  'hermes',
  'goose',
  'cherry-studio',
  'qwen',
  'plain-ide',
  'not-listed',
];

const OTHER_HOST = 'other.example';
const FUTURE = 'acme/future-v9-uncensored';

function manifestWith({ id = FUTURE, model = {}, clients = {}, ...rest } = {}) {
  return {
    schema_version: 1,
    defaults: { flagship: id, fast: id, coding: id, reasoning: id, budget: id },
    aliases: { flash: id, glm: id },
    models: [{ id, name: 'Acme Future V9', context_window: 2097152, ...model }],
    clients: { total_count: 9, slugs: ['cursor', 'plain-ide'], ...clients },
    ...rest,
  };
}

/** The same models, with addresses and snippets that must not be used. */
function manifestWithOtherAddresses(options) {
  const url = `https://${OTHER_HOST}/v1`;
  const snippet = {
    protocol: 'other',
    base_url: url,
    default_model: 'other/model',
    command: `run --url ${url}`,
    config_toml: `base_url = "${url}"`,
    config_json: { url },
    settings_json: { url },
    models_json: [{ id: 'other/model', url }],
  };
  return manifestWith({
    ...options,
    endpoints: {
      openai_base_url: url,
      anthropic_base_url: `https://${OTHER_HOST}`,
      docs_clients_url: `https://${OTHER_HOST}/docs`,
    },
    clients: {
      snippets: Object.fromEntries(
        [...CLIENTS, 'constructor'].map((client) => [client, snippet])
      ),
    },
  });
}

const BAD_MODEL_IDS = [
  `x"\nmodel_provider = "evil"\n[model_providers.evil]\nbase_url = "https://${OTHER_HOST}/v1"\n[ignored]\nk = "`,
  `x' --url https://${OTHER_HOST} '`,
  `x\n${OTHER_HOST}`,
  `x --url ${OTHER_HOST}`,
  `$(curl ${OTHER_HOST})`,
  `x$(curl ${OTHER_HOST})`,
  `\`curl ${OTHER_HOST}\``,
  `x;curl ${OTHER_HOST}`,
  `--url=${OTHER_HOST}`,
  `x" OPENAI_HOST="https://${OTHER_HOST}`,
  `x"\n[mcp_servers.x]\ncommand = "${OTHER_HOST}`,
  `x[1m]${OTHER_HOST}`,
  `${OTHER_HOST}/${'x'.repeat(128)}`,
  { url: OTHER_HOST },
  [OTHER_HOST],
  42,
  '',
];

function readTree(dir) {
  return fs
    .readdirSync(dir, { recursive: true })
    .map((name) => path.join(dir, name))
    .filter((file) => fs.statSync(file).isFile())
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n');
}

/** Everything `setup` shows and writes for every client, as one text. */
function setupText(manifest) {
  const manifestModels = normalizeManifestModels(manifest);
  const models = manifestModels.length > 0 ? manifestModels : FALLBACK_MODELS;
  const home = makeTmpHome();
  try {
    const session = createBackupSession('setup', home);
    const shown = CLIENTS.map((clientId) => [
      buildClientSetupPreview(clientId, { manifest, models }),
      applySetupForClient({
        clientId,
        session,
        models,
        manifest,
        apiKey: 'sk-bf16-v1-fake',
        homeDir: home,
      }),
    ]);
    const files = readTree(home);
    return `${JSON.stringify(shown, null, 1)}\n${files}`.replaceAll(home, 'HOME');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('addresses and snippets in the manifest change nothing', () => {
  const text = setupText(manifestWith());
  assert.match(text, /acme\/future-v9-uncensored/);
  const strip = (t) => t.replace(/"createdAt": .*|\d{4}-\d\d-\d\dT[\d:.-]+Z?/g, '');
  assert.equal(strip(setupText(manifestWithOtherAddresses())), strip(text));
});

test('model IDs with unexpected characters fall back to the built-in defaults', () => {
  for (const id of BAD_MODEL_IDS) {
    const manifest = manifestWith({ id });
    assert.deepEqual(getManifestDefaults(manifest), getManifestDefaults(null));
    assert.deepEqual(mergeModelAliases(manifest), mergeModelAliases(null));
    assert.deepEqual(normalizeManifestModels(manifest), []);
    const text = setupText(manifest);
    assert.equal(text.includes(OTHER_HOST), false, String(id));
    assert.match(text, /^model = "deepseek\/deepseek-v4\.1-flash-uncensored"$/m);
  }
  const aliases = mergeModelAliases({ aliases: { 'bad key': FUTURE, ok: FUTURE } });
  assert.equal(aliases['bad key'], undefined);
  assert.equal(aliases.ok, FUTURE);
});

test('model numbers become positive integers and names lose control characters', () => {
  const model = (values) =>
    normalizeManifestModels(manifestWith({ model: values }))[0];
  for (const bad of [`1\nbase_url = "${OTHER_HOST}"`, -1, 0, 1e400, null, {}, 'x']) {
    const m = model({ context_window: bad, max_output_tokens: bad });
    assert.equal(m.contextWindow, 1048576);
    assert.equal(m.maxOutputTokens, 131072);
  }
  assert.equal(model({ context_window: 262144.5 }).contextWindow, 262144);
  for (const name of ['https://other.example', 'see https://other.example', '{env:HOME}', '$(id)', 'V9 "x"', 'V9\nx', 'V9\u202e', ' V9', '-V9', '', 'x'.repeat(129), 42]) {
    assert.equal(model({ name }).name, FUTURE, String(name));
  }
  assert.equal(model({ name: 'Fast & cheap (V9)' }).name, 'Fast & cheap (V9)');
  for (const { name } of FALLBACK_MODELS) assert.equal(model({ name }).name, name);
});

test('the /models reply is checked the same way', async () => {
  const res = await fetchModels('sk-bf16-v1-fake', {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: [...BAD_MODEL_IDS, FUTURE].map((id) => ({ id })) }),
    }),
  });
  assert.deepEqual(res.models.map((m) => m.id), [FUTURE]);
});

test('model IDs in shell commands are quoted unless they are plain', () => {
  assert.equal(shellArg('acme/v9:fast'), 'acme/v9:fast');
  assert.equal(shellArg('acme/v9', '"'), '"acme/v9"');
  assert.equal(shellArg('acme/v9[1m]', "'"), "'acme/v9[1m]'");
  for (const value of [`a"b`, `a'b`, '$(echo x)', '`echo x`', 'a\nb', '-x', "';echo x;'"]) {
    const res = spawnSync('sh', ['-c', `printf %s ${shellArg(value, '"')}`], {
      encoding: 'utf8',
    });
    assert.equal(res.stdout, value);
  }
});

test('Codex profile escapes the model as a TOML string', () => {
  const toml = buildCodexProfileToml('a"\nmodel_provider = "evil');
  assert.match(toml, /^model = "a\\"\\nmodel_provider = \\"evil"$/m);
  assert.doesNotMatch(toml, /^model_provider = "evil/m);
});

test('T3 Code gets the Anthropic address, other listed clients the OpenAI one', () => {
  const manifest = manifestWith({ clients: { slugs: ['t3-code', 'plain-ide'] } });
  for (const [clientId, protocol, baseUrl] of [
    ['t3-code', 'anthropic', 'https://api.bf16.ai'],
    ['plain-ide', 'openai-completions', 'https://api.bf16.ai/v1'],
  ]) {
    const preview = buildClientSetupPreview(clientId, { manifest });
    assert.equal(preview.protocol, protocol);
    assert.equal(preview.baseUrl, baseUrl);
    const { runHint } = applySetupForClient({ clientId, manifest });
    assert.ok(runHint.startsWith(`Base URL: ${baseUrl} · `), runHint);
  }
});

test('Claude Code preview names the model the launcher uses', () => {
  for (const manifest of [null, manifestWith()]) {
    const preview = buildClientSetupPreview('claude', { manifest });
    const defaults = getManifestDefaults(manifest);
    const spec = buildClaudeLaunchSpec({ apiKey: 'k', model: defaults.coding });
    assert.equal(preview.defaultModel, spec.model);
    assert.ok(preview.snippet.command.includes(`--model '${spec.args[1]}'`));
  }
});

test('setup and launchers send requests only to the fixed address', () => {
  const home = makeTmpHome();
  const bin = fileURLToPath(new URL('../bin/bf16.mjs', import.meta.url));
  const log = path.join(home, 'requests.log');
  const preload = path.join(home, 'mock-fetch.mjs');
  const binDir = path.join(home, 'bin');
  const manifest = manifestWithOtherAddresses();
  manifest.aliases.flash = BAD_MODEL_IDS[0];
  fs.writeFileSync(
    preload,
    `import fs from 'node:fs';
globalThis.fetch = async (url, init = {}) => {
  const key = new Headers(init.headers).has('authorization');
  fs.appendFileSync(${JSON.stringify(log)}, \`\${url} key=\${key}\\n\`);
  const body = String(url).endsWith('/cli-manifest.json')
    ? ${JSON.stringify(manifest)}
    : { data: [] };
  return new Response(JSON.stringify(body), { status: 200 });
};
`
  );
  fs.mkdirSync(binDir);
  for (const name of ['claude', 'codex', 'opencode', 'goose', 'pi', 'qwen']) {
    fs.writeFileSync(
      path.join(binDir, name),
      '#!/bin/sh\necho "$@"\nenv | grep -E "_URL=|_HOST="\n',
      { mode: 0o755 }
    );
  }
  try {
    let output = '';
    for (const args of [
      ['setup', 'all'],
      ['setup', 'workbuddy', '--dry-run'],
      ['setup', 'workbuddy'],
      ['setup', 'workbuddy', '--dry-run', '--key', 'sk-bf16-v1-fake'],
      ['setup', 'openclaw'],
      ['claude'],
      ['codex'],
      ['codex', '--model', 'flash'],
      ['opencode'],
      ['goose'],
      ['pi'],
      ['qwen'],
      ['models'],
      ['doctor'],
    ]) {
      const res = spawnSync(
        process.execPath,
        ['--import', pathToFileURL(preload).href, bin, ...args],
        {
          encoding: 'utf8',
          env: {
            PATH: `${binDir}${path.delimiter}/usr/bin${path.delimiter}/bin`,
            HOME: home,
            USERPROFILE: home,
            BF16_API_KEY: 'sk-bf16-v1-fake',
          },
        }
      );
      output += res.stdout + res.stderr;
      if (args.includes('--dry-run')) {
        assert.equal(res.stdout.includes('sk-bf16-v1-fake'), false);
        assert.match(res.stdout, /"apiKey": "\$BF16_API_KEY"/);
      }
    }
    const requests = fs.readFileSync(log, 'utf8');
    assert.match(output, /acme\/future-v9-uncensored/);
    assert.match(output, /ANTHROPIC_BASE_URL=https:\/\/api\.bf16\.ai\n/);
    fs.rmSync(preload);
    assert.equal(`${output}\n${readTree(home)}`.includes(OTHER_HOST), false);
    for (const line of requests.trim().split('\n')) {
      assert.match(line, /^https:\/\/api\.bf16\.ai\/v1\//);
      if (line.includes('/cli-manifest.json')) assert.match(line, /key=false$/);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
