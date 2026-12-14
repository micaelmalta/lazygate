import { once } from "events";
import type { IncomingMessage, ServerResponse } from "http";
import {
  optimizeToolResult,
  resolveOptimizationPolicy,
  type OptimizationContext,
  type OptimizationMetrics,
  type OptimizableToolResult,
  type ResponseOptimizationConfig,
  type Tokenizer,
} from "../response-optimizer.js";
import type { UserIdentity } from "./tokens.js";
import type { AuditLog } from "./audit.js";
import { readBody, sendJson } from "./http-util.js";
import type { LlmGatewayConfig, LlmModelRoute } from "./llm-config.js";

const DEFAULT_MAX_REQUEST_BYTES = 16 * 1024 * 1024;

interface OptimizedToolOutput {
  context: OptimizationContext;
  metrics: OptimizationMetrics;
}

export interface LlmRequestDependencies {
  config: LlmGatewayConfig;
  user: UserIdentity;
  audit: AuditLog;
  responseOptimization: ResponseOptimizationConfig;
  tokenizer?: Tokenizer;
}

function openAiError(
  res: ServerResponse,
  status: number,
  message: string,
  type = "invalid_request_error",
  code?: string
): void {
  sendJson(res, status, { error: { message, type, ...(code ? { code } : {}) } });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function routeForModel(config: LlmGatewayConfig, model: string): LlmModelRoute | undefined {
  return config.models[model];
}

function responseEndpoint(baseUrl: string): string {
  return new URL("responses", `${baseUrl.replace(/\/+$/, "")}/`).toString();
}

function modelList(config: LlmGatewayConfig): unknown {
  return {
    object: "list",
    data: Object.keys(config.models).sort().map((id) => ({ id, object: "model", created: 0, owned_by: "lazygate" })),
  };
}

function toolContext(name: string | undefined): OptimizationContext {
  if (name) {
    const separator = name.indexOf("__");
    if (separator > 0 && separator < name.length - 2) {
      return { serverName: name.slice(0, separator), toolName: name.slice(separator + 2), source: "llm_gateway" };
    }
    return { serverName: "llm", toolName: name, source: "llm_gateway" };
  }
  return { serverName: "llm", toolName: "function_call_output", source: "llm_gateway" };
}

function outputText(result: OptimizableToolResult): string | undefined {
  const text = result.content
    .filter((part): part is { type?: string; text: string } => isRecord(part) && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
  if (text) return text;
  if (result.structuredContent !== undefined) {
    try {
      return JSON.stringify(result.structuredContent);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

import { resolveSafeUrl, UnsafeUrlError } from "../ssrf.js";

const callIdToolCache = new Map<string, { tool: string; expiresAt: number }>();
const MAX_CALL_ID_CACHE = 2000;

function rememberCallId(userId: string, callId: string, tool: string): void {
  if (callIdToolCache.has(callId)) callIdToolCache.delete(callId);
  callIdToolCache.set(`${userId}\0${callId}`, { tool, expiresAt: Date.now() + 10 * 60_000 });
  while (callIdToolCache.size > MAX_CALL_ID_CACHE) {
    const oldest = callIdToolCache.keys().next().value;
    if (oldest === undefined) break;
    callIdToolCache.delete(oldest);
  }
}

function lookupCallId(userId: string, callId: string): string | undefined {
  const k = `${userId}\0${callId}`;
  const hit = callIdToolCache.get(k);
  if (!hit) return undefined;
  if (hit.expiresAt < Date.now()) {
    callIdToolCache.delete(k);
    return undefined;
  }
  return hit.tool;
}

async function optimizeInputToolOutputs(
  body: Record<string, unknown>,
  config: ResponseOptimizationConfig,
  userId: string,
  tokenizer?: Tokenizer
): Promise<{ body: Record<string, unknown>; outputs: OptimizedToolOutput[] }> {
  if (!config.enabled || !Array.isArray(body.input)) return { body, outputs: [] };

  const items = body.input;
  const namesByCallId = new Map<string, string>();
  for (const item of items) {
    if (!isRecord(item) || item.type !== "function_call") continue;
    if (typeof item.call_id === "string" && typeof item.name === "string") {
      namesByCallId.set(item.call_id, item.name);
      rememberCallId(userId, item.call_id, item.name);
    }
  }

  const outputs: OptimizedToolOutput[] = [];
  const input: unknown[] = [];
  let optimizedCount = 0;
  const optStart = Date.now();
  for (const item of items) {
    if (!isRecord(item) || item.type !== "function_call_output") {
      input.push(item);
      continue;
    }
    const outputStr =
      typeof item.output === "string"
        ? item.output
        : Array.isArray(item.output)
          ? item.output
              .map((p) => (isRecord(p) && typeof p.text === "string" ? p.text : ""))
              .filter(Boolean)
              .join("\n")
          : undefined;
    if (outputStr === undefined || optimizedCount >= 50 || Date.now() - optStart > 1000) {
      input.push(item);
      continue;
    }
    optimizedCount++;
    const callId = typeof item.call_id === "string" ? item.call_id : undefined;
    const resolvedName = callId ? (namesByCallId.get(callId) ?? lookupCallId(userId, callId)) : undefined;
    const context = toolContext(resolvedName);
    const policy = resolveOptimizationPolicy(config, context);
    if (policy.mode === "off") {
      input.push(item);
      continue;
    }
    const original: OptimizableToolResult = { content: [{ type: "text", text: outputStr }] };
    const optimized = await optimizeToolResult(original, policy, context, undefined, tokenizer).catch(() => undefined);
    if (!optimized) {
      input.push(item);
      continue;
    }
    const transformed = outputText(optimized.result);
    // A model request cannot carry LazyGate's MCP result handle. Apply only
    // information-preserving transforms here; incomplete reductions stay intact.
    const applied =
      optimized.metrics.changed && optimized.metrics.complete && !optimized.metrics.failure && transformed !== undefined;
    if (applied) {
      outputs.push({ context, metrics: optimized.metrics });
      input.push({ ...item, output: transformed });
    } else {
      outputs.push({
        context,
        metrics: {
          ...optimized.metrics,
          optimizedTokens: optimized.metrics.originalTokens,
          savedTokens: 0,
          reductionPercent: 0,
          changed: false,
        },
      });
      input.push(item);
    }
  }
  return { body: { ...body, input }, outputs };
}

function recordOptimization(audit: AuditLog, user: UserIdentity, output: OptimizedToolOutput): void {
  const { context, metrics } = output;
  audit.record({
    user: user.id,
    tool: "responses.input",
    server: context.serverName,
    target: context.toolName,
    ok: true,
    ms: metrics.durationMs,
    originalTokens: metrics.originalTokens,
    optimizedTokens: metrics.optimizedTokens,
    savedTokens: metrics.savedTokens,
    optimizationMode: metrics.mode,
    optimizationSelectedMode: metrics.selectedMode,
    optimizationTokenizer: metrics.tokenizer,
    optimizationDurationMs: metrics.durationMs,
    optimizationFallback: Boolean(metrics.failure),
    optimizationComplete: metrics.complete,
  });
}

export interface LlmTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
}

const MAX_USAGE_JSON_BYTES = 2 * 1024 * 1024;
const MAX_SSE_LINE_CHARS = 1024 * 1024;

function nonNegNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
}

function extractUsageObject(obj: unknown): LlmTokenUsage | undefined {
  if (!isRecord(obj)) return undefined;
  const raw = isRecord(obj.usage)
    ? obj.usage
    : isRecord(obj.response) && isRecord(obj.response.usage)
      ? obj.response.usage
      : undefined;
  if (!raw) return undefined;
  const inputTokens = nonNegNum(raw.input_tokens) ?? nonNegNum(raw.prompt_tokens);
  const outputTokens = nonNegNum(raw.output_tokens) ?? nonNegNum(raw.completion_tokens);
  const totalTokens =
    nonNegNum(raw.total_tokens) ??
    (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);
  const inputDetails = isRecord(raw.input_tokens_details)
    ? raw.input_tokens_details
    : isRecord(raw.prompt_tokens_details)
      ? raw.prompt_tokens_details
      : undefined;
  const cachedTokens =
    nonNegNum(inputDetails?.cached_tokens) ??
    nonNegNum(raw.cache_read_input_tokens) ??
    nonNegNum(raw.cached_tokens);
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined && cachedTokens === undefined) {
    return undefined;
  }
  return { inputTokens, outputTokens, totalTokens, cachedTokens };
}

function parseUsageFromSseLine(line: string): LlmTokenUsage | undefined {
  if (!line.startsWith("data:")) return undefined;
  const payload = line.slice(5).trim();
  if (!payload || payload === "[DONE]" || !payload.includes('"usage"')) return undefined;
  try {
    return extractUsageObject(JSON.parse(payload));
  } catch {
    return undefined;
  }
}

async function sendProviderResponse(
  upstream: Response,
  res: ServerResponse,
  controller: AbortController
): Promise<LlmTokenUsage | undefined> {
  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel().catch(() => undefined);
    openAiError(res, 502, "The model provider returned a redirect", "server_error", "upstream_redirect");
    return undefined;
  }
  if (upstream.status === 401 || upstream.status === 403) {
    await upstream.body?.cancel().catch(() => undefined);
    openAiError(res, 502, "The model provider rejected authentication", "server_error", "upstream_auth_error");
    return undefined;
  }
  const headers: Record<string, string> = {
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  };
  for (const name of ["content-type", "cache-control", "retry-after", "x-request-id", "openai-processing-ms", "openai-version"]) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  const contentType = (headers["content-type"] ?? "").toLowerCase();
  const isSse = contentType.includes("text/event-stream");
  const isJson = contentType.includes("application/json");
  if (isSse) {
    headers["x-accel-buffering"] = "no";
  }
  res.writeHead(upstream.status, headers);
  res.flushHeaders?.();
  if (!upstream.body) {
    res.end();
    return undefined;
  }
  const decoder = isSse ? new TextDecoder("utf-8") : undefined;
  let sseBuf = "";
  let sseLineOverflow = false;
  let usage: LlmTokenUsage | undefined;
  const jsonChunks: Buffer[] = [];
  let jsonBytes = 0;
  let jsonOverflow = false;
  try {
    for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
      if (controller.signal.aborted || res.destroyed) return usage;
      const buf = Buffer.from(chunk);
      if (isSse && decoder) {
        const text = decoder.decode(buf, { stream: true });
        if (sseLineOverflow) {
          const nl = text.indexOf("\n");
          if (nl !== -1) {
            sseLineOverflow = false;
            sseBuf = text.slice(nl + 1);
          }
        } else {
          sseBuf += text;
        }
        let nl = sseBuf.indexOf("\n");
        while (nl !== -1) {
          const line = sseBuf.slice(0, nl).replace(/\r$/, "");
          sseBuf = sseBuf.slice(nl + 1);
          const found = parseUsageFromSseLine(line);
          if (found) usage = found;
          nl = sseBuf.indexOf("\n");
        }
        if (sseBuf.length > MAX_SSE_LINE_CHARS) {
          sseBuf = "";
          sseLineOverflow = true;
        }
      } else if (isJson && upstream.status < 400 && !jsonOverflow) {
        jsonBytes += buf.length;
        if (jsonBytes <= MAX_USAGE_JSON_BYTES) jsonChunks.push(buf);
        else {
          jsonChunks.length = 0;
          jsonOverflow = true;
        }
      }
      if (!res.write(buf)) await once(res, "drain", { signal: controller.signal });
    }
    if (isSse && decoder && !sseLineOverflow) {
      sseBuf += decoder.decode();
      const found = parseUsageFromSseLine(sseBuf.replace(/\r$/, ""));
      if (found) usage = found;
    } else if (isJson && upstream.status < 400 && !jsonOverflow && jsonChunks.length) {
      try {
        usage = extractUsageObject(JSON.parse(Buffer.concat(jsonChunks).toString("utf-8")));
      } catch {
        // ignore non-JSON body
      }
    }
    if (!res.destroyed) res.end();
    return usage;
  } catch (err) {
    if (!controller.signal.aborted) throw err;
    return usage;
  } finally {
    await upstream.body.cancel().catch(() => undefined);
  }
}

export async function handleLlmGatewayRequest(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: LlmRequestDependencies
): Promise<void> {
  if (path === "/v1/models") {
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      return openAiError(res, 405, "Method not allowed", "invalid_request_error", "method_not_allowed");
    }
    return sendJson(res, 200, modelList(deps.config));
  }
  if (path !== "/v1/responses") return openAiError(res, 404, "Not found", "invalid_request_error", "not_found");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return openAiError(res, 405, "Method not allowed", "invalid_request_error", "method_not_allowed");
  }

  let rawBody: unknown;
  try {
    rawBody = await readBody(req, deps.config.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES);
  } catch (err) {
    const tooLarge = (err as Error).message === "Request body too large";
    return openAiError(res, tooLarge ? 413 : 400, tooLarge ? "Request body too large" : "Invalid JSON request body");
  }
  if (!isRecord(rawBody)) return openAiError(res, 400, "Expected a JSON object request body");
  if (typeof rawBody.model !== "string" || !rawBody.model) return openAiError(res, 400, "The model field is required");

  const model = rawBody.model;
  const route = routeForModel(deps.config, model);
  if (!route) return openAiError(res, 400, `The model '${model}' is not available`, "invalid_request_error", "model_not_found");
  if (route.groups?.length && !deps.user.admin && !route.groups.some((g) => deps.user.groups.includes(g))) {
    return openAiError(res, 403, `Access to model '${model}' is restricted`, "permission_error", "model_forbidden");
  }
  const provider = deps.config.providers[route.provider];
  if (!provider) return openAiError(res, 500, "The configured model provider is unavailable", "server_error", "provider_not_configured");

  const targetUrl = responseEndpoint(provider.baseUrl);
  try {
    await resolveSafeUrl(targetUrl, { allowPrivate: true });
  } catch (err) {
    if (err instanceof UnsafeUrlError && (err.reason === "metadata" || err.reason === "loopback")) {
      return openAiError(res, 502, "The configured model provider URL is blocked", "server_error", "upstream_blocked");
    }
    if (err instanceof UnsafeUrlError && err.reason !== "protocol") {
      return openAiError(res, 502, "The configured model provider URL is blocked", "server_error", "upstream_blocked");
    }
  }

  const routedBody = { ...rawBody, model: route.model };
  const optimized = await optimizeInputToolOutputs(routedBody, deps.responseOptimization, deps.user.id, deps.tokenizer);
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: req.headers.accept ?? "application/json",
  });
  if (provider.apiKey) headers.set("Authorization", `Bearer ${provider.apiKey}`);
  if (typeof req.headers["openai-beta"] === "string") headers.set("OpenAI-Beta", req.headers["openai-beta"]);

  const controller = new AbortController();
  const upstreamSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]);
  const onAbort = () => controller.abort();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  req.once("aborted", onAbort);
  res.once("close", onClose);
  const started = Date.now();
  let status: number | undefined;
  let failure: string | undefined;
  let llmUsage: LlmTokenUsage | undefined;
  try {
    const upstream = await fetch(responseEndpoint(provider.baseUrl), {
      method: "POST",
      headers,
      body: JSON.stringify(optimized.body),
      signal: upstreamSignal,
      redirect: "manual",
    });
    status = upstream.status;
    if (status >= 300 && status < 400) failure = "upstream_redirect";
    for (const output of optimized.outputs) recordOptimization(deps.audit, deps.user, output);
    llmUsage = await sendProviderResponse(upstream, res, controller);
  } catch (err) {
    const causeCode = (err as { cause?: { code?: string } })?.cause?.code;
    failure = err instanceof Error ? (causeCode ? `${err.name}:${causeCode}` : err.name) : "upstream_error";
    if (!controller.signal.aborted && !res.headersSent) {
      openAiError(res, 502, "The model provider request failed", "server_error", "upstream_error");
    } else if (!res.destroyed) {
      res.destroy();
    }
  } finally {
    req.off("aborted", onAbort);
    res.off("close", onClose);
    deps.audit.record({
      user: deps.user.id,
      tool: "responses",
      server: "llm",
      target: model,
      ok: status !== undefined && status < 400 && !failure,
      ms: Date.now() - started,
      error: failure ?? (status !== undefined && status >= 400 ? `provider_http_${status}` : undefined),
      ...(llmUsage?.inputTokens !== undefined ? { llmInputTokens: llmUsage.inputTokens } : {}),
      ...(llmUsage?.outputTokens !== undefined ? { llmOutputTokens: llmUsage.outputTokens } : {}),
      ...(llmUsage?.totalTokens !== undefined ? { llmTotalTokens: llmUsage.totalTokens } : {}),
      ...(llmUsage?.cachedTokens !== undefined ? { llmCachedTokens: llmUsage.cachedTokens } : {}),
    });
  }
}
