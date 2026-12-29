import {
  API_ORIGIN,
  CLI_MANIFEST_URL,
  CLI_VERSION,
  CREDITS_URL,
  FALLBACK_MODELS,
  OPENAI_BASE_URL,
  isModelId,
  modelNameOr,
  normalizeManifestModels,
  positiveIntOr,
} from './constants.mjs';

const USER_AGENT = `bf16-cli/${CLI_VERSION}`;
const MANIFEST_CACHE_TTL_MS = 5 * 60 * 1000;

let cachedManifest = null;
let cachedManifestAt = 0;
let cachedManifestUrl = null;

export function clearCliManifestCache() {
  cachedManifest = null;
  cachedManifestAt = 0;
  cachedManifestUrl = null;
}

/**
 * Fetches `GET /v1/cli-manifest.json` with a strict short timeout (default 3s),
 * in-process TTL cache, and silent graceful fallback when offline or unreachable.
 */
export async function fetchCliManifest({
  timeoutMs = 3000,
  forceRefresh = false,
  url = CLI_MANIFEST_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  const now = Date.now();
  if (
    !forceRefresh &&
    cachedManifest &&
    cachedManifestUrl === url &&
    now - cachedManifestAt < MANIFEST_CACHE_TTL_MS
  ) {
    return {
      ok: true,
      status: 200,
      latencyMs: 0,
      manifest: cachedManifest,
      fromCache: true,
      fromFallback: false,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, 3000));
  const started = Date.now();
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
      },
      signal: controller.signal,
    });
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        manifest: null,
        fromCache: false,
        fromFallback: true,
      };
    }
    const json = await res.json();
    if (
      !json ||
      typeof json !== 'object' ||
      typeof json.schema_version !== 'number' ||
      !Array.isArray(json.models) ||
      json.models.length === 0
    ) {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        manifest: null,
        fromCache: false,
        fromFallback: true,
      };
    }
    cachedManifest = json;
    cachedManifestAt = Date.now();
    cachedManifestUrl = url;
    return {
      ok: true,
      status: res.status,
      latencyMs,
      manifest: json,
      fromCache: false,
      fromFallback: false,
    };
  } catch {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - started,
      manifest: null,
      fromCache: false,
      fromFallback: true,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchMe(apiKey, { timeoutMs = 8000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(`${OPENAI_BASE_URL}/me`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'User-Agent': USER_AGENT,
      },
      signal: controller.signal,
    });
    const latencyMs = Date.now() - started;
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Non-JSON response
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        error: json?.error?.message || json?.error || `HTTP ${res.status}`,
      };
    }
    return {
      ok: true,
      status: res.status,
      latencyMs,
      data: json,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - started,
      error:
        err?.name === 'AbortError'
          ? 'Request timed out'
          : String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchModels(
  apiKey = null,
  {
    timeoutMs = 8000,
    fetchImpl = globalThis.fetch,
    manifestUrl = CLI_MANIFEST_URL,
  } = {}
) {
  // For unauthenticated discovery, prefer the edge-cached CLI manifest first
  // so newly launched models, aliases, and exact pricing arrive in one hop.
  if (!apiKey) {
    const mRes = await fetchCliManifest({
      timeoutMs: Math.min(timeoutMs, 3000),
      url: manifestUrl,
      fetchImpl,
    });
    if (mRes.ok && mRes.manifest) {
      const normalized = normalizeManifestModels(mRes.manifest);
      if (normalized.length > 0) {
        return {
          ok: true,
          status: mRes.status,
          latencyMs: mRes.latencyMs,
          models: normalized,
          manifest: mRes.manifest,
          fromFallback: false,
        };
      }
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  const headers = { 'User-Agent': USER_AGENT };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  try {
    const res = await fetchImpl(`${OPENAI_BASE_URL}/models`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      const mRes = await fetchCliManifest({
        timeoutMs: Math.min(timeoutMs, 3000),
        url: manifestUrl,
        fetchImpl,
      });
      if (mRes.ok && mRes.manifest) {
        const fromManifest = normalizeManifestModels(mRes.manifest);
        if (fromManifest.length > 0) {
          return {
            ok: true,
            status: mRes.status,
            latencyMs: mRes.latencyMs,
            models: fromManifest,
            manifest: mRes.manifest,
            fromFallback: false,
          };
        }
      }
      return {
        ok: false,
        status: res.status,
        latencyMs,
        models: FALLBACK_MODELS,
        fromFallback: true,
      };
    }
    const json = await res.json();
    const rawItems = (Array.isArray(json?.data) ? json.data : []).filter(
      (item) => isModelId(item?.id)
    );
    const fallbackById = new Map(FALLBACK_MODELS.map((m) => [m.id, m]));

    const normalized = rawItems.map((item) => {
      const fb = fallbackById.get(item.id);
      const pricing = item.pricing || {};
      const parsePerMillion = (val, fallbackVal) => {
        if (typeof val === 'number' && Number.isFinite(val)) {
          return val < 0.01 && val > 0 ? val * 1_000_000 : val;
        }
        if (typeof val === 'string' && val.trim() !== '') {
          const parsed = Number(val);
          if (Number.isFinite(parsed)) {
            return parsed < 0.01 && parsed > 0 ? parsed * 1_000_000 : parsed;
          }
        }
        return fallbackVal ?? null;
      };

      return {
        id: item.id,
        name: modelNameOr(item.name, fb?.name || item.id),
        contextWindow: positiveIntOr(
          item.context_length || item.context_window,
          fb?.contextWindow || 1048576
        ),
        maxOutputTokens: positiveIntOr(
          item.max_output_tokens || item.top_provider?.max_completion_tokens,
          fb?.maxOutputTokens || 131072
        ),
        inputPerMillion: parsePerMillion(
          pricing.prompt ?? item.input_price_per_million,
          fb?.inputPerMillion
        ),
        cachedInputPerMillion: parsePerMillion(
          pricing.input_cache_read ?? item.cached_input_price_per_million,
          fb?.cachedInputPerMillion
        ),
        outputPerMillion: parsePerMillion(
          pricing.completion ?? item.output_price_per_million,
          fb?.outputPerMillion
        ),
        supportsVision: Boolean(
          item.supports_vision ??
            item.architecture?.input_modalities?.includes('image') ??
            fb?.supportsVision
        ),
        supportsReasoning: Boolean(
          item.supports_reasoning ?? fb?.supportsReasoning ?? true
        ),
        supportsTools: Boolean(
          item.supports_tools ?? fb?.supportsTools ?? true
        ),
      };
    });

    return {
      ok: true,
      status: res.status,
      latencyMs,
      models: normalized.length > 0 ? normalized : FALLBACK_MODELS,
      fromFallback: normalized.length === 0,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - started,
      error:
        err?.name === 'AbortError'
          ? 'Request timed out'
          : String(err?.message || err),
      models: FALLBACK_MODELS,
      fromFallback: true,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function measureStreamingCompletion({
  apiKey,
  baseUrl = OPENAI_BASE_URL,
  model,
  prompt,
  maxTokens = 160,
  extraHeaders = {},
  timeoutMs = 45000,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = performance.now();
  let ttftMs = null;
  let content = '';
  let reasoning = '';
  let usage = null;
  let chunks = 0;

  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'User-Agent': USER_AGENT,
        ...extraHeaders,
      },
      body: JSON.stringify({
        model,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: maxTokens,
        temperature: 0.2,
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return {
        ok: false,
        status: res.status,
        error: errText.slice(0, 200) || `HTTP ${res.status}`,
      };
    }

    const reader = res.body?.getReader();
    if (!reader) {
      return { ok: false, status: res.status, error: 'Empty response stream' };
    }

    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        let evt;
        try {
          evt = JSON.parse(payload);
        } catch {
          continue;
        }
        if (evt.usage) {
          usage = evt.usage;
        }
        const delta = evt.choices?.[0]?.delta;
        if (delta) {
          const piece = delta.content || '';
          const rPiece = delta.reasoning_content || delta.reasoning || '';
          if ((piece || rPiece) && ttftMs === null) {
            ttftMs = performance.now() - started;
          }
          if (piece) {
            content += piece;
            chunks += 1;
          }
          if (rPiece) {
            reasoning += rPiece;
            chunks += 1;
          }
        }
      }
    }

    const totalMs = performance.now() - started;
    const outputTokens =
      usage?.completion_tokens ||
      Math.max(1, Math.round((content.length + reasoning.length) / 4));
    const genSeconds = Math.max(
      0.05,
      (totalMs - (ttftMs ?? totalMs * 0.2)) / 1000
    );
    const tokPerSec = outputTokens / genSeconds;

    return {
      ok: true,
      status: res.status,
      ttftMs: Math.round(ttftMs ?? totalMs),
      totalMs: Math.round(totalMs),
      outputTokens,
      tokPerSec: Math.round(tokPerSec * 10) / 10,
      chunks,
      usage,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error:
        err?.name === 'AbortError' ? 'Timed out' : String(err?.message || err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export function getTopUpHint(statusOrBalance) {
  if (
    statusOrBalance === 402 ||
    (typeof statusOrBalance === 'number' && statusOrBalance < 0.1)
  ) {
    return `Top up credits in seconds (pay-as-you-go, never expires): ${CREDITS_URL}`;
  }
  return null;
}

export { API_ORIGIN, CLI_MANIFEST_URL, OPENAI_BASE_URL };
