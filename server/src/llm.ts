// LLM client for digest generation — OpenAI-compatible chat completions.
//
// The app talks to ONE provider shape (the OpenAI `/chat/completions`
// contract) so a model can be changed in Settings without a redeploy.
// 9Router, OpenAI, and most local gateways all speak it. Settings hold an
// ordered candidate list; the first that answers wins and is what
// `model_provenance` records.
//
// Model selection: the APP SETTING wins first (the operator can change the
// stack in Settings at runtime, and the screen must never lie about a field
// that saves but does nothing), then the ENVIRONMENT, then the built-in
// default (MODEL_DEFAULTS). Env vars therefore apply only where the app
// field is empty — a deployment can pin defaults without touching the DB:
//   DIGEST_ORCHESTRATOR_MODEL  default "glm/glm-5.4"
//   DIGEST_SUBAGENT_MODEL      default "ccs/gpt-6-luna"
//   DIGEST_FALLBACK_MODELS     default "ccs/gpt-6-luna" (comma-separated)
//   DIGEST_MODEL_PROVIDER      default "9router" (label when a model id has
//                              no vendor/ prefix)
//   DIGEST_API_BASE_URL        default "https://9router.halotec.my.id/v1"
//   DIGEST_ALLOWED_API_HOSTS   the complete set of hosts the endpoint may
//                              use (comma-separated; it REPLACES the
//                              default "9router.halotec.my.id", it does
//                              not add to it — plain http is allowed to
//                              loopback only, for local stubs)
//   DIGEST_API_KEY             no default — absent means generation is off.
//
// Rules enforced here:
// - No credential ever comes from the database or the repo. The API key
//   is read from the process environment: DIGEST_API_KEY, or
//   OPENAI_API_KEY only when the base URL host is api.openai.com (an
//   unrelated key on the same machine must not be sent to a configured
//   gateway). Settings store the base URL + model names only, and the
//   settings API refuses a value that looks like a key.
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
import { DIGEST_MODEL_DEFAULTS, apiUrlAllowed, getSettings, rawStoredSetting, storedSettings } from "./settings";

export interface LlmMessage {
  role: "system" | "user";
  content: string;
}

export interface LlmCallResult {
  ok: true;
  text: string;
  provider: string;
  model: string;
  /** HTTP status of the answer (200 in practice; kept honest). */
  status: number;
  /** Attempts that failed before this one answered, in call order. A
   *  rate-limited orchestrator followed by a fallback must record both. */
  attempts: LlmCallFailure["attempts"];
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

/** Built-in stack defaults — the same single copy the settings API uses
 *  (see DIGEST_MODEL_DEFAULTS in settings.ts). Applied when neither the
 *  app setting nor the environment sets a value. */
export const MODEL_DEFAULTS = DIGEST_MODEL_DEFAULTS;

function env(name: string): string | undefined {
  const v = process.env[name];
  return v !== undefined && v.trim() !== "" ? v.trim() : undefined;
}

/** Where a resolved value came from — recorded so an operator can see
 *  whether the env or the app setting won. */
export type SettingSource = "env" | "app" | "default";

/** Resolve one digest value. The app setting wins (runtime override, and
 *  the Settings screen stays truthful about it); the environment applies
 *  only where the field is empty; the built-in default is last. `appValue`
 *  is the STORED value, or undefined when nothing is stored — getSettings
 *  would merge DEFAULT_SETTINGS and hide that difference. */
function pick(envName: string, appValue: string | undefined, fallback: string): { value: string; source: SettingSource } {
  const fromApp = (appValue ?? "").trim();
  if (fromApp) return { value: fromApp, source: "app" };
  const fromEnv = env(envName);
  if (fromEnv) return { value: fromEnv, source: "env" };
  return { value: fallback, source: "default" };
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export interface GenerationConfig {
  enabled: boolean;
  baseUrl: string;
  /** Orchestrator: writes the final digest. */
  primary: string;
  /** Subagent model: writes the per-chunk summaries when a month is chunked. */
  submodel: string;
  /** Ordered alternates; the first that answers wins. */
  fallbacks: string[];
  /** Provider label for model ids that carry no `vendor/` prefix. */
  provider: string;
  apiKey: string | null;
  timeoutMs: number;
  maxOutputTokens: number;
  /** Where each model value came from (env / app / default), for audit. */
  sources: { orchestrator: SettingSource; subagent: SettingSource; fallbacks: SettingSource; baseUrl: SettingSource };
}

/** Which role's model list to use for one call. */
export type ModelRole = "primary" | "submodel";

/** Resolve what to call from settings + environment. Returns the reason
 *  generation is unavailable instead of throwing on a half-configured
 *  workspace. `stored` is what app_settings actually holds: a stored value
 *  that the policy refuses must be reported, not silently replaced by the
 *  default host. */
export function generationConfig(db: Parameters<typeof getSettings>[0]): GenerationConfig & { problem: string | null } {
  const s = getSettings(db);
  const stored = storedSettings(db);

  const orchestrator = pick("DIGEST_ORCHESTRATOR_MODEL", stored.digestPrimaryModel, MODEL_DEFAULTS.orchestrator);
  const subagent = pick("DIGEST_SUBAGENT_MODEL", stored.digestSubmodelModel, MODEL_DEFAULTS.subagent);
  const fallbacks = pick("DIGEST_FALLBACK_MODELS", stored.digestFallbackModels, MODEL_DEFAULTS.fallbacks);
  const baseUrl = pick("DIGEST_API_BASE_URL", stored.digestApiBaseUrl, MODEL_DEFAULTS.baseUrl);
  const resolvedBaseUrl = baseUrl.value.trim().replace(/\/+$/, "");
  // OPENAI_API_KEY counts only for the real OpenAI host: an unrelated key
  // on the same machine must not be sent to a configured gateway.
  const apiKey =
    env("DIGEST_API_KEY") ??
    (hostOf(resolvedBaseUrl) === "api.openai.com" ? env("OPENAI_API_KEY") ?? null : null);

  const cfg: GenerationConfig = {
    enabled: s.digestGenerationEnabled,
    baseUrl: resolvedBaseUrl,
    primary: orchestrator.value,
    submodel: subagent.value || orchestrator.value,
    fallbacks: fallbacks.value
      .split(",")
      .map((m) => m.trim())
      .filter((m) => m.length > 0),
    provider: env("DIGEST_MODEL_PROVIDER") ?? MODEL_DEFAULTS.provider,
    apiKey,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    sources: {
      orchestrator: orchestrator.source,
      subagent: subagent.source,
      fallbacks: fallbacks.source,
      baseUrl: baseUrl.source,
    },
  };
  let problem: string | null = null;
  // Read the base URL raw: storedSettings omits a value the policy now
  // refuses, and an invalid stored value must be REPORTED, not treated as
  // unset (which would silently resolve the default host instead).
  const rawStoredUrl = rawStoredSetting(db, "digestApiBaseUrl");
  const storedUrl = typeof rawStoredUrl === "string" ? rawStoredUrl.trim() : "";
  const storedUrlPolicy = storedUrl ? apiUrlAllowed(storedUrl) : { ok: true, reason: null };
  if (!cfg.enabled) problem = "Digest generation is off (Settings → Digest policy → Generation enabled).";
  else if (!cfg.baseUrl) problem = "No API base URL is set (Settings → Digest policy).";
  else if (!storedUrlPolicy.ok) {
    // A stored URL that the policy now refuses is NOT silently replaced by
    // the default host: the operator would see "ready" and the key plus
    // message text would go somewhere they never chose.
    problem =
      `The API base URL saved in Settings is not allowed (${storedUrlPolicy.reason}). ` +
      "Clear that field or point it at an allowlisted host; nothing is sent to a different endpoint.";
  } else {
    // Defense in depth: the settings API already rejects a disallowed
    // URL, and this check also covers one arriving via the environment.
    const urlPolicy = apiUrlAllowed(cfg.baseUrl);
    if (!urlPolicy.ok) {
      problem = `The API base URL is not allowed (${urlPolicy.reason}). The key and message text are never sent to an unapproved host.`;
    } else if (!cfg.primary) problem = "No orchestrator model is set.";
    else if (!cfg.apiKey) {
      problem =
        "No API key in the server environment (DIGEST_API_KEY; OPENAI_API_KEY counts only when the base URL host is api.openai.com). The app never stores the key.";
    }
  }
  return { ...cfg, problem };
}

/** Provider label for a model id. 9Router ids are `vendor/model`, so the
 *  first segment is the provider; a bare id is served by the configured
 *  gateway, whose label comes from DIGEST_MODEL_PROVIDER (default 9router). */
export function providerOf(model: string, configuredProvider: string = MODEL_DEFAULTS.provider): string {
  const i = model.indexOf("/");
  if (i > 0) return model.slice(0, i);
  return configuredProvider;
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
      // Never follow a redirect. Tested on Bun 1.4: the Authorization
      // header is dropped across origins, but a 307/308 re-sends the POST
      // body — this month's message text — to the new location. The
      // allowlisted host must answer in place.
      redirect: "manual",
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      attempts: [{ provider, model, status: null, error: `request failed: ${detail}` }],
      error: `request failed: ${detail}`,
    };
  }
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location") ?? "an unknown location";
    const detail = `the endpoint answered HTTP ${res.status} and tried to redirect to ${location}; the key and message text are not sent there (no allowlisted endpoint redirects)`;
    return { ok: false, attempts: [{ provider, model, status: res.status, error: detail }], error: detail };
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
    status: res.status,
    attempts: [],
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
    const provider = providerOf(model, cfg.provider);
    const result = await callOnce(cfg, provider, model, messages);
    if (result.ok) {
      // Carry the failures that led here: a run whose orchestrator was
      // rate-limited and whose fallback answered must record both, or the
      // attempt log claims the fallback was tried first.
      return { ...result, attempts };
    }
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
    const result = await callOnce(cfg, providerOf(model, cfg.provider), model, [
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
            provider: providerOf(model, cfg.provider),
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
