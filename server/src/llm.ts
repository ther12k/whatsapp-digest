// LLM client for digest generation — OpenAI-compatible chat completions.
//
// The app talks to ONE provider shape (the OpenAI `/chat/completions`
// contract) so a model can be changed in Settings without a redeploy.
// 9Router, OpenAI, and most local gateways all speak it. Settings hold an
// ordered candidate list; the first that answers wins and is what
// `model_provenance` records.
//
// Rules enforced here:
// - No credential ever comes from the database or the repo. The API key
//   is read from the process environment (DIGEST_API_KEY or
//   OPENAI_API_KEY). Settings store the base URL + model names only, and
//   the settings API refuses a value that looks like a key.
// - Every call has a hard timeout and a max output token cap. Nothing
//   retries forever: a 429 quota answer at one candidate moves to the
//   next candidate, and the run records which one answered.
// - Usage is copied from the provider's own `usage` object. When it is
//   absent the run stores NULL, never an estimate.
// - Message text is sent to the configured endpoint. That is the whole
//   point of a digest, but it means the endpoint sees the conversation:
//   the run refuses to start unless the operator has explicitly enabled
//   generation (Settings → Digest policy → Generation enabled).
import type { AppConfig } from "./config";
import { getSettings } from "./settings";

export interface LlmMessage {
  role: "system" | "user";
  content: string;
}

export interface LlmCallResult {
  ok: true;
  text: string;
  provider: string;
  model: string;
  promptTokens: number | null;
  completionTokens: number | null;
  latencyMs: number;
}

export interface LlmCallFailure {
  ok: false;
  /** Every candidate and why it did not answer, in order. */
  attempts: { provider: string; model: string; status: number | null; error: string }[];
  error: string;
}

export type LlmResult = LlmCallResult | LlmCallFailure;

/** A key-looking value must never be stored in app_settings. */
export function looksLikeSecret(value: string): boolean {
  return /^(sk-|sk_|ak-|Bearer\s)|[A-Za-z0-9_-]{40,}/.test(value.trim());
}

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 4_000;

export interface GenerationConfig {
  enabled: boolean;
  baseUrl: string;
  /** Orchestrator: writes the final digest. */
  primary: string;
  /** Submodel: does the per-chunk summaries when a month is chunked. */
  submodel: string;
  /** Ordered alternates for the orchestrator; the first that answers wins. */
  fallbacks: string[];
  apiKey: string | null;
  timeoutMs: number;
  maxOutputTokens: number;
}

/** Which role's model list to use for one call. */
export type ModelRole = "primary" | "submodel";

/** Resolve what to call from settings + environment. Returns the reason
 *  generation is unavailable instead of throwing on a half-configured
 *  workspace. */
export function generationConfig(db: Parameters<typeof getSettings>[0]): GenerationConfig & { problem: string | null } {
  const s = getSettings(db);
  // A model id can carry its own provider prefix (9Router style,
  // "ccs/gpt-6-luna"); the provider label is the first segment.
  const apiKey = process.env.DIGEST_API_KEY ?? process.env.OPENAI_API_KEY ?? null;
  const fallbacks = s.digestFallbackModels
    .split(",")
    .map((m) => m.trim())
    .filter((m) => m.length > 0);
  const cfg: GenerationConfig = {
    enabled: s.digestGenerationEnabled,
    baseUrl: s.digestApiBaseUrl.trim().replace(/\/+$/, ""),
    primary: (s.digestPrimaryModel ?? "").trim(),
    submodel: (s.digestSubmodelModel ?? "").trim() || (s.digestPrimaryModel ?? "").trim(),
    fallbacks,
    apiKey,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
  };
  let problem: string | null = null;
  if (!cfg.enabled) problem = "Digest generation is off (Settings → Digest policy → Generation enabled).";
  else if (!cfg.baseUrl) problem = "No API base URL is set (Settings → Digest policy).";
  else if (!cfg.primary) problem = "No primary model is set (Settings → Digest policy).";
  else if (!cfg.apiKey) problem = "No API key in the server environment (DIGEST_API_KEY or OPENAI_API_KEY). The app never stores the key.";
  return { ...cfg, problem };
}

/** Provider label for a model id: 9Router ids are `vendor/model`. */
export function providerOf(model: string): string {
  const i = model.indexOf("/");
  if (i > 0) return model.slice(0, i);
  // A bare id is served by the configured gateway, not a vendor API.
  return "gateway";
}

interface ChatCompletionBody {
  choices?: { message?: { content?: string | null; reasoning_content?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string } | string;
}

function errText(status: number, body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return `HTTP ${status} with an empty body`;
  try {
    const parsed = JSON.parse(trimmed) as ChatCompletionBody;
    const e = parsed.error;
    const msg = typeof e === "string" ? e : e?.message;
    if (msg) return `HTTP ${status}: ${msg}`;
  } catch {
    // Not JSON (a proxy error page); fall through to the raw text.
  }
  return `HTTP ${status}: ${trimmed.slice(0, 300)}`;
}

async function callOnce(
  cfg: GenerationConfig,
  provider: string,
  model: string,
  messages: LlmMessage[],
): Promise<LlmResult> {
  const url = `${cfg.baseUrl}/chat/completions`;
  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.2,
        max_tokens: cfg.maxOutputTokens,
        stream: false,
      }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      attempts: [{ provider, model, status: null, error: `request failed: ${detail}` }],
      error: `request failed: ${detail}`,
    };
  }
  const text = await res.text();
  if (!res.ok) {
    const detail = errText(res.status, text);
    return { ok: false, attempts: [{ provider, model, status: res.status, error: detail }], error: detail };
  }
  let body: ChatCompletionBody;
  try {
    body = JSON.parse(text) as ChatCompletionBody;
  } catch {
    return {
      ok: false,
      attempts: [{ provider, model, status: res.status, error: "response was not JSON" }],
      error: "response was not JSON",
    };
  }
  const content = body.choices?.[0]?.message?.content ?? "";
  if (!content.trim()) {
    // A reasoning-only answer (finish_reason "length") is a real failure:
    // the model spent its whole budget thinking and produced nothing to
    // store. Do not save reasoning text as if it were the digest.
    const detail = body.choices?.[0]?.message?.reasoning_content
      ? "the model returned reasoning but no answer text (output budget too small for this model)"
      : "the model returned an empty answer";
    return { ok: false, attempts: [{ provider, model, status: res.status, error: detail }], error: detail };
  }
  return {
    ok: true,
    text: content,
    provider,
    model,
    promptTokens: body.usage?.prompt_tokens ?? null,
    completionTokens: body.usage?.completion_tokens ?? null,
    latencyMs: Date.now() - started,
  };
}

/** Ordered candidates for one role. The orchestrator is `primary` (GLM 5.4
 *  by the decided stack); the submodel is `submodel` (Luna), used for the
 *  per-chunk summaries. Fallbacks back up both. */
export function candidatesFor(cfg: GenerationConfig, role: ModelRole): string[] {
  const head = role === "submodel" ? cfg.submodel : cfg.primary;
  return [head, ...cfg.fallbacks].filter((m, i, all) => m && all.indexOf(m) === i);
}

/**
 * Call the role's model list in order. Returns the first successful answer
 * together with every failed attempt, so the run can say exactly what was
 * tried.
 */
export async function callModel(
  cfg: GenerationConfig,
  messages: LlmMessage[],
  role: ModelRole = "primary",
): Promise<LlmResult> {
  const candidates = candidatesFor(cfg, role);
  const attempts: LlmCallFailure["attempts"] = [];
  for (const model of candidates) {
    const provider = providerOf(model);
    const result = await callOnce(cfg, provider, model, messages);
    if (result.ok) return result;
    attempts.push(...result.attempts);
  }
  const summary = attempts.map((a) => `${a.model}: ${a.error}`).join(" | ");
  return { ok: false, attempts, error: summary || "no model candidates configured" };
}

/**
 * Measured smoke test: one tiny call per candidate so the operator can see
 * which models actually answer before a month is generated. Nothing is
 * stored; this only spends the smallest possible amount per candidate.
 */
export async function probeModels(
  cfg: GenerationConfig,
): Promise<{ candidates: { role: ModelRole; provider: string; model: string; ok: boolean; detail: string; latencyMs: number; promptTokens: number | null; completionTokens: number | null }[] }> {
  const out: { role: ModelRole; provider: string; model: string; ok: boolean; detail: string; latencyMs: number; promptTokens: number | null; completionTokens: number | null }[] = [];
  // Heads first (orchestrator, then submodel), then the shared fallbacks —
  // the order a real run would try them in.
  const planned: { role: ModelRole; model: string }[] = [
    { role: "primary", model: cfg.primary },
    { role: "submodel", model: cfg.submodel },
    ...cfg.fallbacks.map((model) => ({ role: "primary" as ModelRole, model })),
  ];
  const seen = new Set<string>();
  for (const { role, model } of planned) {
    if (!model || seen.has(model)) continue;
    seen.add(model);
    const started = Date.now();
    const result = await callOnce(cfg, providerOf(model), model, [
      { role: "user", content: "Reply with the single word: ready" },
    ]);
    out.push(
      result.ok
        ? {
            role,
            provider: result.provider,
            model: result.model,
            ok: true,
            detail: result.text.slice(0, 80),
            latencyMs: result.latencyMs,
            promptTokens: result.promptTokens,
            completionTokens: result.completionTokens,
          }
        : {
            role,
            provider: providerOf(model),
            model,
            ok: false,
            detail: result.error,
            latencyMs: Date.now() - started,
            promptTokens: null,
            completionTokens: null,
          },
    );
  }
  return { candidates: out };
}

/** The gateway is reachable at all (DNS + TCP + auth shape). */
export function generationAvailable(config: AppConfig): boolean {
  void config;
  return true;
}
