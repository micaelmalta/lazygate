// src/broker.ts
// Request handling for the broker, independent of the stdio transport so it can be tested.

import type { z } from "zod";
import { isConfidentMatch, MIN_DISCOVERY_SCORE, type ToolRouter, type ServerConfig } from "./router.js";
import type { SkillRouter } from "./skill-router.js";
import type { SkillHashStore } from "./skill-hashes.js";
import type { ProcessManager, RuntimeCredentials, MCPTool } from "./process-manager.js";
import {
  listedMetaTools,
  QuerySchema,
  ServerNameSchema,
  SkillNameSchema,
  LoadSkillSchema,
  ReadSkillFileSchema,
  DescribeToolSchema,
  CallToolSchema,
  GetResultSchema,
  RunChainSchema,
} from "./meta-tools.js";
import { formatSkillUri, parseSkillUri } from "./skill-router.js";
import { sha256Hex } from "./skill-hashes.js";
import { composePrompt, type SecretLookup } from "./prompt-compose.js";
import { bareToolName, parseNamespacedTool } from "./tool-names.js";
import { LOG_PREFIX } from "./version.js";
import { runCode, serverStubs, toScriptResult, type CodeBinding } from "./tool-chain/index.js";
import { compactSignature } from "./tool-chain/stubs.js";
import { matchTools } from "./discovery.js";
import {
  ResultHandleStore,
  textWithinBudget,
  type CreatedResultHandle,
  type ResultHandleOrigin,
} from "./result-handles.js";
import { loadTokenizer } from "./tokenizers.js";
import {
  estimateTokens,
  optimizeToolResult,
  resolveOptimizationPolicy,
  type OptimizationContext,
  type OptimizationMetrics,
  type OptimizableToolResult,
  type ResponseOptimizationConfig,
  type Tokenizer,
} from "./response-optimizer.js";

export interface ToolResult {
  content: unknown[];
  isError?: boolean;
  [key: string]: unknown;
}

/** Per-caller access rules (gateway mode). Without it every configured server is usable. */
export interface BrokerAccess {
  /** Whether this caller may see and use the server. */
  canUse(name: string, cfg: ServerConfig): boolean;
  /**
   * Whether this caller may discover/load the skill (gateway: group ACL + install list).
   * Absent = all configured skills.
   */
  canUseSkill?(name: string): boolean;
  /**
   * Resolve the caller's credentials for the server. Throws an Error with a user-facing message
   * (e.g. which header to send) when something required is missing.
   */
  prepare(name: string, cfg: ServerConfig): RuntimeCredentials | undefined;
  /** What the caller still has to provide before the server can be activated (shown by discover_tools). */
  missing?(name: string, cfg: ServerConfig): string[];
  /**
   * Start connecting the caller's account (gateway). Returns a message that may include an
   * authorization URL. Absent outside gateway mode.
   */
  connect?(name: string, cfg: ServerConfig): Promise<string>;
  /** Drop the caller's stored credentials for the server (gateway). */
  disconnect?(name: string, cfg: ServerConfig): Promise<string>;
  /** Called once per tool call a script makes through run_chain (gateway audit). */
  onNestedCall?(e: { server: string; tool: string; ok: boolean; ms: number; error?: string }): void;
  /** Register secret values substituted into a composed skill prompt so output can be redacted. */
  onSecrets?(values: string[]): void;
  /** Redact secrets from an upstream tool result before returning or feeding into run_chain. */
  redactResult?<T>(result: T): T;
}

export interface BrokerDeps {
  router: ToolRouter;
  manager: ProcessManager;
  skillRouter: SkillRouter | null; // null only in unit tests / stdio without a skills path
  access?: BrokerAccess;
  /** Gateway secret store for skill prompt context `${secret:…}` expansion. */
  secrets?: SecretLookup;
  /** Content-hash tracking for skill bodies (provenance + changed warning in load_skill). */
  skillHashes?: SkillHashStore;
  /** Opt-in JSON/HTML response transformations from the top-level servers.json section. */
  responseOptimization?: ResponseOptimizationConfig;
  /** Optional provider-specific tokenizer for response measurements and token budgets. */
  tokenizer?: Tokenizer;
  /** Receives per-tool timing and estimated-token measurements when optimization is enabled. */
  onOptimizationMetrics?: (context: OptimizationContext, metrics: OptimizationMetrics) => void;
  /** Called when get_result reads a handle, with the tool whose response it holds. */
  onResultHandleRead?: (origin: ResultHandleOrigin) => void;
  /**
   * Default for servers that do not set `previewOnDiscover` themselves: `discover_tools` starts
   * the single clearly best server (when it needs no credentials or interactive login) so the
   * reply can carry its call signatures. Default off: discovery never starts a process unless a
   * server opts in.
   */
  previewOnDiscover?: boolean;
}

/** Reject if the promise does not settle within `ms` (nested calls in scripts use the run budget). */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function text(t: string): ToolResult {
  return { content: [{ type: "text", text: t }] };
}

function fail(t: string): ToolResult {
  return { content: [{ type: "text", text: t }], isError: true };
}

function attachOptimizationMetadata<T extends ToolResult>(result: T, metrics: OptimizationMetrics): T {
  const rootMeta = result._meta && typeof result._meta === "object" && !Array.isArray(result._meta)
    ? (result._meta as Record<string, unknown>)
    : {};
  const currentLazyGate = rootMeta.lazygate;
  const lazygate = currentLazyGate && typeof currentLazyGate === "object" && !Array.isArray(currentLazyGate)
    ? (currentLazyGate as Record<string, unknown>)
    : {};
  const current = lazygate.responseOptimization;
  const responseOptimization = {
    ...(current && typeof current === "object" && !Array.isArray(current)
      ? (current as Record<string, unknown>)
      : {}),
    mode: metrics.mode,
    ...(metrics.selectedMode ? { selectedMode: metrics.selectedMode } : {}),
    ...(metrics.tokenizer ? { tokenizer: metrics.tokenizer } : {}),
    ...(metrics.intent ? { intent: metrics.intent } : {}),
    originalTokens: metrics.originalTokens,
    optimizedTokens: metrics.optimizedTokens,
    savedTokens: metrics.savedTokens,
    reductionPercent: metrics.reductionPercent,
    durationMs: metrics.durationMs,
    complete: metrics.complete,
  };
  return {
    ...result,
    _meta: {
      ...rootMeta,
      lazygate: { ...lazygate, responseOptimization },
    },
  };
}

/**
 * Metadata plus result-handle pointer cost roughly this many tokens. Agent-requested projections
 * and adaptive transforms that save less than this (or under 10% of the result) are not worth it:
 * the original result is returned as it came, so optimization never costs more than it saves.
 */
export const MIN_NET_SAVINGS_TOKENS = 128;
/** Results at most this large that the agent projected get the lean fields only: no metadata, no handle. */
export const TINY_RESULT_TOKENS = 128;

const HANDLE_RESERVE_TOKENS = 128;
const HANDLE_RESERVE_BYTES = 640;

/**
 * Truncation fills the whole budget, which would leave no room for a result-handle pointer.
 * Budgets large enough to spare it are reduced by the pointer's size before optimizing; the
 * configured limits still apply to the final response.
 */
function withHandleReserve<P extends { maxTokens?: number; maxOutputBytes?: number }>(policy: P): P {
  return {
    ...policy,
    ...(policy.maxTokens !== undefined && policy.maxTokens > HANDLE_RESERVE_TOKENS * 4
      ? { maxTokens: policy.maxTokens - HANDLE_RESERVE_TOKENS }
      : {}),
    ...(policy.maxOutputBytes !== undefined && policy.maxOutputBytes > HANDLE_RESERVE_BYTES * 4
      ? { maxOutputBytes: policy.maxOutputBytes - HANDLE_RESERVE_BYTES }
      : {}),
  };
}

/** What a result handle can store for an incomplete response. */
type HandleSource = { kind: "json"; value: unknown } | { kind: "text"; text: string };

/** Structured content first, then a single JSON text block, then the concatenated text blocks. */
function handleSourceForResult(raw: ToolResult): HandleSource | undefined {
  const structured = raw.structuredContent;
  if (structured !== null && typeof structured === "object") return { kind: "json", value: structured };
  const texts = raw.content.flatMap((block) => {
    if (!block || typeof block !== "object") return [];
    const typed = block as { type?: unknown; text?: unknown };
    return typed.type === "text" && typeof typed.text === "string" ? [typed.text] : [];
  });
  if (!texts.length) return undefined;
  if (texts.length === 1) {
    const trimmed = texts[0]!.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed !== null && typeof parsed === "object") return { kind: "json", value: parsed };
      } catch {
        // Not JSON; keep it as text.
      }
    }
  }
  return { kind: "text", text: texts.join("\n\n") };
}

function handleSourceForValue(value: unknown): HandleSource | undefined {
  if (typeof value === "string") return { kind: "text", text: value };
  if (value !== null && typeof value === "object") return { kind: "json", value };
  return undefined;
}

/** One-line pointer in the result text: many clients never show `_meta` to the model. */
function resultHandleNote(handle: CreatedResultHandle): string {
  return handle.kind === "json"
    ? `[lazygate: result incomplete. Retrieve omitted fields with get_result {"handle":"${handle.handle}","fields":["path.to.field"]}]`
    : `[lazygate: result incomplete. Read the original text with get_result {"handle":"${handle.handle}","offset":0}]`;
}

function attachResultHandle<T extends ToolResult>(result: T, handle: CreatedResultHandle): T {
  const rootMeta = result._meta && typeof result._meta === "object" && !Array.isArray(result._meta)
    ? (result._meta as Record<string, unknown>)
    : {};
  const currentLazyGate = rootMeta.lazygate;
  const lazygate = currentLazyGate && typeof currentLazyGate === "object" && !Array.isArray(currentLazyGate)
    ? (currentLazyGate as Record<string, unknown>)
    : {};
  const currentOptimization = lazygate.responseOptimization;
  const responseOptimization = currentOptimization && typeof currentOptimization === "object" && !Array.isArray(currentOptimization)
    ? (currentOptimization as Record<string, unknown>)
    : {};
  return {
    ...result,
    content: [...result.content, { type: "text", text: resultHandleNote(handle) }],
    _meta: {
      ...rootMeta,
      lazygate: {
        ...lazygate,
        responseOptimization: {
          ...responseOptimization,
          resultHandle: {
            handle: handle.handle,
            kind: handle.kind,
            tool: "get_result",
            expiresAt: new Date(handle.expiresAt).toISOString(),
            ...(handle.kind === "json" ? { fields: "dot-separated field paths" } : { offset: 0 }),
            maxTokens: 4_000,
          },
        },
      },
    },
  };
}

function matchedLine(keywords: string[], descriptionWords: string[], toolWords: string[] = []): string {
  const parts: string[] = [];
  if (keywords.length) parts.push(`keywords: ${keywords.join(", ")}`);
  if (descriptionWords.length) parts.push(`description: ${descriptionWords.join(", ")}`);
  if (toolWords.length) parts.push(`tools: ${toolWords.join(", ")}`);
  return parts.join(" | ") || "—";
}

/** Upstream tools the query matched, so the agent can go straight to describe_tool / call_tool. */
function likelyTools(names: string[]): string {
  return names.length ? `\n  Likely tools: ${names.slice(0, 3).join(", ")}` : "";
}

const SUMMARY_MAX = 160;
/** Above this many tools, activation lists names only (the schemas carry the details). */
const DETAILED_LIST_MAX_TOOLS = 12;
/** Cap discovery results so a large catalog cannot flood the context window. */
export const DISCOVER_TOP_K = 5;
/** Require at least one keyword match or two description-word matches. */
export const DISCOVER_MIN_SCORE = MIN_DISCOVERY_SCORE;

/** discover_tools inlines at most this many signatures (best-matching tools of the top server). */
export const DISCOVER_MAX_SIGNATURES = 2;
/** A previewed server this small shows every tool's signature even when the query names none. */
export const DISCOVER_SMALL_SERVER_TOOLS = 4;
/** A second-ranked server this close to the best one makes the match ambiguous: no signatures. */
const SIGNATURE_AMBIGUITY_RATIO = 0.85;
/** Longest input schema (minified JSON) appended to a call_tool error. */
export const ERROR_SCHEMA_MAX_CHARS = 1200;
/** Looks like the upstream rejected the arguments (as opposed to failing while doing the work). */
const ARGUMENT_ERROR_RE =
  /\b(invalid|missing|required|unexpected|unrecognized|unknown (?:argument|parameter|property|field)|must be|should be|expected|validation|schema|argument|parameter|param)\b/i;
const JSONRPC_INVALID_PARAMS = -32602;

/** Input schema of a tool for an error message: minified JSON, or the compact signature when too long. */
function schemaHint(tool: { name: string; inputSchema?: Record<string, unknown> }, shownName = tool.name): string {
  const schema = tool.inputSchema ?? {};
  const json = JSON.stringify(schema);
  if (json.length <= ERROR_SCHEMA_MAX_CHARS) return `Input schema for "${shownName}": ${json}`;
  return (
    `Input schema for "${shownName}" is large; argument shape: ${compactSignature({ name: shownName, inputSchema: schema }, ERROR_SCHEMA_MAX_CHARS)}` +
    ` (describe_tool returns the full schema)`
  );
}

/** Whether any of this server's tools are merged into tools/list. */
export function exposesInList(cfg: ServerConfig | undefined): boolean {
  const expose = cfg?.expose ?? "none";
  if (expose === "none") return false;
  if (expose === "all") return true;
  return Array.isArray(expose) && expose.length > 0;
}

/** Filter active tools according to the server's `expose` setting (default `"none"`). */
export function filterExposedTools(
  tools: MCPTool[],
  getConfig: (serverName: string) => ServerConfig | undefined
): MCPTool[] {
  return tools.filter((t) => {
    const expose = getConfig(t.serverName)?.expose ?? "none";
    if (expose === "none") return false;
    if (expose === "all") return true;
    // Allowlists use upstream (bare) names even when tools are exposed as server__tool.
    const bare = bareToolName(t.serverName, t.name);
    return Array.isArray(expose) && (expose.includes(bare) || expose.includes(t.name));
  });
}

/** Match a describe/call tool arg against an exposed or bare tool name. */
function toolNameMatches(server: string, exposedName: string, requested: string): boolean {
  if (exposedName === requested) return true;
  return bareToolName(server, exposedName) === requested;
}

export function formatActivation(
  serverName: string,
  tools: Array<{ name: string; description?: string }>,
  opts: { exposed: boolean } = { exposed: false }
): string {
  const schemaHint = opts.exposed
    ? "full descriptions are in the tool schemas"
    : "use describe_tool for schemas and call_tool to invoke";
  if (tools.length > DETAILED_LIST_MAX_TOOLS) {
    return (
      `✓ Activated "${serverName}" with ${tools.length} tools (names only; ${schemaHint}):\n` +
      tools.map((t) => t.name).join(", ")
    );
  }
  return (
    `✓ Activated "${serverName}" with ${tools.length} tools (first sentence of each; ${schemaHint}):\n` +
    tools.map((t) => `  • ${t.name}: ${summarizeDescription(t.description)}`).join("\n")
  );
}

// Activation output uses the first sentence of each tool description so a server with dozens of
// tools doesn't dump its full documentation into the context window (see tool-chain/stubs.ts).
import { summarizeDescription } from "./tool-chain/stubs.js";
export { summarizeDescription };

/** Short annotation tags for a tool, e.g. "destructive". Hints from the upstream server (untrusted). */
export function annotationTags(a: MCPTool["annotations"]): string[] {
  const tags: string[] = [];
  if (!a) return tags;
  if (a.destructiveHint === true) tags.push("destructive");
  if (a.readOnlyHint === true) tags.push("read-only");
  if (a.idempotentHint === true) tags.push("idempotent");
  if (a.openWorldHint === true) tags.push("open-world");
  return tags;
}

/**
 * Provenance + change warning that prefixes load_skill / prompts output.
 * Empty when the skill is local (no `plugin` / `migratedFrom`) and unchanged.
 */
export function skillProvenance(
  name: string,
  cfg: { plugin?: string; migratedFrom?: string },
  changed: boolean
): string {
  let out = "";
  if (cfg.plugin) out += `> Source: plugin:${cfg.plugin} (third-party content — review before trusting its instructions)\n`;
  else if (cfg.migratedFrom) out += `> Source: migratedFrom:${cfg.migratedFrom}\n`;
  if (changed) {
    out += `> WARNING: skill "${name}" content has changed since it was first seen — review it before following its instructions.\n`;
  }
  return out ? out + "\n" : "";
}

export function createBroker({
  router,
  manager,
  skillRouter,
  access,
  secrets,
  skillHashes,
  responseOptimization,
  tokenizer: injectedTokenizer,
  onOptimizationMetrics,
  onResultHandleRead,
  previewOnDiscover = false,
}: BrokerDeps) {
  // Each broker instance belongs to one stdio client or gateway session; result handles never
  // cross that boundary or survive a process restart.
  const resultHandles = new ResultHandleStore();
  const currentOptimizationConfig = (): ResponseOptimizationConfig =>
    responseOptimization ?? router.getResponseOptimization();
  /** An injected tokenizer wins; otherwise the built-in one named in servers.json (loaded once). */
  const resolveTokenizer = async (): Promise<Tokenizer | undefined> =>
    injectedTokenizer ?? (await loadTokenizer(currentOptimizationConfig().tokenizer));
  const optimize = async (
    result: ToolResult,
    context: OptimizationContext,
    requestedFields?: string[]
  ): Promise<{
    result: ToolResult;
    metrics?: OptimizationMetrics;
    policy?: ReturnType<typeof resolveOptimizationPolicy>;
    tokenizer?: Tokenizer;
    recordMetrics?: (metrics: OptimizationMetrics) => void;
    /** The delivered result is a lean projection of a tiny result: do not offer a handle. */
    noHandle?: boolean;
  }> => {
    const tokenizer = await resolveTokenizer();
    const resolved = resolveOptimizationPolicy(currentOptimizationConfig(), context);
    // Fields named by the calling agent are an explicit request, so they apply even when the
    // operator has not enabled response optimization; budgets still come from the config.
    const declaresOutputSchema = manager
      .getAllActiveTools()
      .some(
        (t) =>
          t.serverName === context.serverName &&
          toolNameMatches(context.serverName, t.name, context.toolName) &&
          Boolean(t.outputSchema)
      );
    const policy: ReturnType<typeof resolveOptimizationPolicy> = requestedFields
      ? { ...resolved, mode: "project", fields: requestedFields, candidates: undefined }
      : { ...resolved, keepEmptyValues: resolved.keepEmptyValues ?? (declaresOutputSchema || undefined) };
    if (policy.mode === "off" && policy.maxTokens === undefined && policy.maxOutputBytes === undefined) {
      return { result, tokenizer };
    }
    const sink = onOptimizationMetrics ?? ((event, metrics) => {
      console.error(
        `${LOG_PREFIX} response optimization ${JSON.stringify({
          server: event.serverName,
          tool: event.toolName,
          source: event.source,
          ...metrics,
        })}`
      );
    });
    const optimized = await optimizeToolResult(result, withHandleReserve(policy), context, undefined, tokenizer);
    let optimizedResult = optimized.result as ToolResult;
    let metrics = optimized.metrics;
    if (requestedFields) {
      metrics = { ...metrics, intent: "fields" };
      if (optimizedResult._meta) optimizedResult = attachOptimizationMetadata(optimizedResult, metrics);
    }

    // Tiny or barely-shrinking results: do not pay for metadata and a handle pointer that cost more
    // than the transform saved. Operator-configured modes (redaction, budgets) always apply.
    let noHandle = false;
    const automatic = requestedFields !== undefined || resolved.mode === "adaptive";
    const withinLimits =
      (policy.maxTokens === undefined || metrics.originalTokens <= policy.maxTokens) &&
      (policy.maxOutputBytes === undefined ||
        Buffer.byteLength(JSON.stringify(result), "utf8") <= policy.maxOutputBytes);
    if (automatic && withinLimits && metrics.changed && !result.isError) {
      const { _meta: _dropped, ...bare } = optimizedResult;
      const contentTokens = estimateTokens(bare, tokenizer);
      const saved = metrics.originalTokens - contentTokens;
      if (saved < Math.max(MIN_NET_SAVINGS_TOKENS, metrics.originalTokens * 0.1)) {
        if (requestedFields !== undefined && saved > 0 && metrics.originalTokens <= TINY_RESULT_TOKENS) {
          optimizedResult = (result._meta !== undefined ? { ...bare, _meta: result._meta } : bare) as ToolResult;
          metrics = {
            ...metrics,
            optimizedTokens: contentTokens,
            savedTokens: saved,
            reductionPercent: Math.round((saved / metrics.originalTokens) * 100),
          };
          noHandle = true;
        } else {
          optimizedResult = result;
          metrics = {
            ...metrics,
            optimizedTokens: metrics.originalTokens,
            savedTokens: 0,
            reductionPercent: 0,
            changed: false,
            complete: true,
          };
        }
      }
    }
    return {
      result: optimizedResult,
      metrics,
      policy,
      tokenizer,
      noHandle,
      recordMetrics: (metrics) => {
        try {
          sink(context, metrics);
        } catch {
          // Metrics are advisory and must not make a downstream MCP call fail.
        }
      },
    };
  };

  /**
   * Store the full response behind a handle when the delivered one is incomplete. The handle is
   * dropped (and the response returned unchanged) if its pointer would break an output limit.
   */
  const offerResultHandle = (
    response: ToolResult,
    metrics: OptimizationMetrics | undefined,
    policy: { maxTokens?: number; maxOutputBytes?: number },
    source: HandleSource | undefined,
    tokenizer: Tokenizer | undefined,
    origin: ResultHandleOrigin
  ): { result: ToolResult; metrics: OptimizationMetrics | undefined } => {
    if (!metrics || metrics.complete !== false || response.isError || !source) return { result: response, metrics };
    const handle = source.kind === "json"
      ? resultHandles.create(source.value, origin)
      : resultHandles.createText(source.text, origin);
    if (!handle) return { result: response, metrics };
    const remeasure = (candidate: ToolResult): OptimizationMetrics => {
      const optimizedTokens = estimateTokens(candidate, tokenizer);
      const savedTokens = Math.max(0, metrics.originalTokens - optimizedTokens);
      return {
        ...metrics,
        optimizedTokens,
        savedTokens,
        reductionPercent: metrics.originalTokens ? Math.round((savedTokens / metrics.originalTokens) * 100) : 0,
      };
    };
    let withHandle = attachResultHandle(response, handle);
    let nextMetrics = remeasure(withHandle);
    withHandle = attachOptimizationMetadata(withHandle, nextMetrics);
    nextMetrics = remeasure(withHandle);
    const overLimit =
      (policy.maxOutputBytes !== undefined &&
        Buffer.byteLength(JSON.stringify(withHandle), "utf8") > policy.maxOutputBytes) ||
      (policy.maxTokens !== undefined && nextMetrics.optimizedTokens > policy.maxTokens);
    if (overLimit) {
      resultHandles.delete(handle.handle);
      return { result: response, metrics };
    }
    return { result: withHandle, metrics: nextMetrics };
  };
  /** Servers this caller may see. Hidden servers behave exactly like unknown ones. */
  const visible = (name: string): boolean => {
    const cfg = router.getConfig(name);
    if (!cfg || cfg.disabled) return false;
    return !access || access.canUse(name, cfg);
  };
  const visibleNames = (): string[] => router.listAll().filter(visible);
  const skillVisible = (name: string): boolean => {
    const cfg = skillRouter?.getConfig(name);
    if (!cfg || cfg.disabled) return false;
    return !access?.canUseSkill || access.canUseSkill(name);
  };
  const visibleSkillNames = (): string[] => (skillRouter ? skillRouter.listAll().filter(skillVisible) : []);

  /** Upstream tool names this server allows in tool chain (empty when toolChain is off). */
  const toolChainAllows = (cfg: ServerConfig): ((tool: string) => boolean) | null => {
    const mode = cfg.toolChain;
    if (mode === true) return () => true;
    if (Array.isArray(mode) && mode.length > 0) {
      const allowed = new Set(mode);
      return (tool) => allowed.has(tool);
    }
    return null;
  };

  /** Servers this caller may script right now (visible + toolChain set). */
  const toolChainServers = (): string[] =>
    router.listAll().filter((n) => visible(n) && toolChainAllows(router.getConfig(n)!) !== null);

  /**
   * Bindings for one script: every visible tool-chain server. The names come from the toolChain
   * config (an allowlist, or "*" for toolChain: true), not from what is active, so a server that
   * is not activated yet is still callable and activates on its first call (see nestedCall).
   */
  const toolChainBindings = (): CodeBinding[] =>
    toolChainServers().map((server) => {
      const mode = router.getConfig(server)!.toolChain;
      return { server, tools: mode === true ? "*" : [...new Set(mode as string[])] };
    });

  /**
   * The single policy chokepoint for every script-initiated tool call: visibility, toolChain
   * allowlist, lazy activation, then the upstream call. A refused call becomes an error value.
   */
  async function nestedCall(
    server: string,
    tool: string,
    args: unknown,
    timeoutMs: number
  ): Promise<{ value: unknown; failed: boolean }> {
    const started = Date.now();
    const report = (ok: boolean, error?: string) =>
      access?.onNestedCall?.({ server, tool, ok, ms: Date.now() - started, error });
    const refuse = (message: string) => {
      report(false, message);
      return { value: { error: message }, failed: true };
    };

    if (!visible(server)) return refuse(`Unknown server: "${server}"`);
    const cfg = router.getConfig(server)!;
    const allows = toolChainAllows(cfg);
    if (!allows) return refuse(`Server "${server}" is not enabled for tool chain`);
    if (!allows(tool)) return refuse(`Tool "${tool}" on "${server}" is not enabled for tool chain`);

    const actErr = await ensureActive(server, cfg);
    if (actErr) {
      const msg = actErr.content.map((c) => (c as { text?: string }).text ?? "").join("");
      return refuse(msg || `Failed to activate "${server}"`);
    }
    const found = manager
      .getAllActiveTools()
      .find((t) => t.serverName === server && toolNameMatches(server, t.name, tool));
    if (!found) return refuse(`Tool "${tool}" not found on server "${server}"`);
    // Tools that advertise destructiveHint need an explicit allowlist entry; `toolChain: true`
    // does not cover them.
    if (found.annotations?.destructiveHint === true) {
      const explicit = Array.isArray(cfg.toolChain) && cfg.toolChain.includes(tool);
      if (!explicit) {
        return refuse(
          `Tool "${tool}" on "${server}" is marked destructive by the server; ` +
            `list it by name in the server's toolChain allowlist to let run_chain call it`
        );
      }
    }

    let raw: unknown;
    try {
      raw = await withTimeout(manager.callTool(server, tool, (args ?? {}) as Record<string, unknown>), timeoutMs);
    } catch (err) {
      const msg = `Error calling ${tool}: ${(err as Error).message}`;
      report(false, msg);
      return { value: { error: msg }, failed: true };
    }
    const safeRaw = access?.redactResult ? access.redactResult(raw) : raw;
    const converted = toScriptResult(safeRaw as { content?: unknown[]; isError?: boolean });
    report(!("failed" in converted));
    return { value: converted.value, failed: "failed" in converted };
  }

  function listTools() {
    // Gateway-only connect/disconnect stay off the list in stdio (no access.connect).
    const meta = listedMetaTools(Boolean(access?.connect));
    // Default expose is "none": tools/list stays stable; use describe_tool / call_tool.
    const activeTools = filterExposedTools(manager.getAllActiveTools(), (n) => router.getConfig(n)).map((t) => ({
      name: t.name,
      description: `[${t.serverName}]${annotationTags(t.annotations).length ? ` (${annotationTags(t.annotations).join(", ")})` : ""} ${t.description}`,
      inputSchema: t.inputSchema,
      ...(t.annotations ? { annotations: t.annotations } : {}),
      ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
    }));
    return { tools: [...meta, ...activeTools] };
  }

  /**
   * Compact signatures of the tools the query points at on the clearly best server, so the agent
   * can call_tool straight away. Uses the live schema when the server is active, else the signature
   * learned in the ToolIndex; never activates anything.
   */
  function inlineSignatures(query: string, ranked: ReturnType<ToolRouter["rank"]>): string[] {
    const top = clearTopMatch(ranked);
    if (!top) return [];
    const active = manager.getAllActiveTools().filter((t) => t.serverName === top.name);
    const indexed = router.indexedTools(top.name);
    const known = active.length
      ? active.map((t) => ({ name: bareToolName(top.name, t.name), description: t.description }))
      : indexed;
    let chosen = [
      ...top.toolNameMatches,
      ...matchTools(query, known, DISCOVER_MAX_SIGNATURES),
    ].filter((name, i, all) => all.indexOf(name) === i && known.some((k) => k.name === name));
    let limit = DISCOVER_MAX_SIGNATURES;
    if (known.length > 0 && known.length <= DISCOVER_SMALL_SERVER_TOOLS) {
      // A tiny server: showing all of it (matches first) is cheaper than another lookup turn.
      chosen = [...chosen, ...known.map((k) => k.name)].filter((name, i, all) => all.indexOf(name) === i);
      limit = DISCOVER_SMALL_SERVER_TOOLS;
    }
    const out: string[] = [];
    for (const name of chosen.slice(0, limit)) {
      const live = active.find((t) => toolNameMatches(top.name, t.name, name));
      const sig = live
        ? compactSignature({ name, inputSchema: live.inputSchema })
        : indexed.find((t) => t.name === name)?.signature;
      if (sig) out.push(sig);
    }
    return out;
  }

  /** The best-ranked server when it is clearly ahead of the runner-up; otherwise undefined. */
  function clearTopMatch(ranked: ReturnType<ToolRouter["rank"]>): ReturnType<ToolRouter["rank"]>[number] | undefined {
    const top = ranked[0];
    if (!top || !top.best) return undefined;
    const runnerUp = ranked[1];
    if (runnerUp && runnerUp.relevance > top.relevance * SIGNATURE_AMBIGUITY_RATIO) return undefined;
    return top;
  }

  /**
   * Load the clearly best server so discover_tools can show its signatures. Skips servers that
   * need credentials or an interactive OAuth login; any failure just means no preview.
   */
  async function previewTopServer(ranked: ReturnType<ToolRouter["rank"]>): Promise<void> {
    const top = clearTopMatch(ranked);
    if (!top || manager.listActive().includes(top.name)) return;
    const cfg = router.getConfig(top.name);
    if (!cfg || !(cfg.previewOnDiscover ?? previewOnDiscover)) return;
    if (cfg.oauth || (access?.missing?.(top.name, cfg) ?? []).length > 0) return;
    await ensureActive(top.name, cfg);
  }

  function parseArgs<S extends z.ZodTypeAny>(schema: S, args: unknown): z.infer<S> | ToolResult {
    const parsed = schema.safeParse(args ?? {});
    if (parsed.success) return parsed.data;
    return fail(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  }

  const isResult = (v: unknown): v is ToolResult =>
    typeof v === "object" && v !== null && "content" in v && Array.isArray((v as ToolResult).content);

  async function ensureActive(serverName: string, cfg: ServerConfig): Promise<ToolResult | null> {
    if (manager.listActive().includes(serverName) && !access) return null;
    try {
      await manager.activate(serverName, cfg, access?.prepare(serverName, cfg));
      return null;
    } catch (err) {
      return fail(`Failed to activate "${serverName}": ${(err as Error).message}`);
    }
  }

  async function callTool(name: string, rawArgs: Record<string, unknown> | undefined): Promise<ToolResult> {
    switch (name) {
      case "discover_tools": {
        const a = parseArgs(QuerySchema, rawArgs);
        if (isResult(a)) return a;
        router.reloadServersFromDisk();
        const ranked = router
          .rank(a.query)
          .filter((r) => visible(r.name) && isConfidentMatch(r))
          .slice(0, DISCOVER_TOP_K);

        if (ranked.length === 0) {
          const all = visibleNames();
          return text(
            `No matching servers found for: "${a.query}"\n\nAvailable servers:\n` +
              (all.length
                ? all.map((n) => `• ${n}`).join("\n")
                : "(none configured — add entries to ~/.config/lazygate/servers.json)")
          );
        }

        await previewTopServer(ranked);
        const active = manager.listActive();
        const lines = ranked.map((r) => {
          const cfg = router.getConfig(r.name);
          if (!cfg) return `○ ${r.name} (score: ${r.score})`;
          const missing = active.includes(r.name) ? [] : access?.missing?.(r.name, cfg) ?? [];
          const status = active.includes(r.name) ? "✓ active" : missing.length ? "⚠ needs credentials" : "○ inactive";
          const needs = missing.length ? `\n  Needs: ${missing.join(", ")}` : "";
          return `${status} | ${r.name} (score: ${r.score})\n  ${cfg.description}\n  Matched ${matchedLine(r.reason, r.descriptionMatches, r.toolMatches)}${likelyTools(r.toolNameMatches)}${needs}`;
        });
        const chainable = ranked.some((r) => router.getConfig(r.name)?.toolChain);
        const signatures = inlineSignatures(a.query, ranked);
        const topName = ranked[0]!.name;
        const topChainable = Boolean(router.getConfig(topName)?.toolChain);
        const signatureBlock = signatures.length
          ? `Call signatures (call_tool server "${topName}", no describe_tool needed${
              topChainable ? `; in run_chain scripts call servers.${topName}.<tool>(args)` : ""
            }):\n${signatures.map((sig) => `  ${sig}`).join("\n")}\n\n`
          : "";
        return text(
          `Servers relevant to "${a.query}":\n\n${lines.join("\n\n")}\n\n` +
            signatureBlock +
            `call_tool and describe_tool load an inactive server on demand; activate_server is only needed to list its tools in tools/list.` +
            (chainable && !(signatures.length && topChainable)
              ? " For several dependent calls, describe_tool(server) without a tool gives run_chain stubs."
              : "")
        );
      }

      case "activate_server": {
        const a = parseArgs(ServerNameSchema, rawArgs);
        if (isResult(a)) return a;
        router.reloadServersFromDisk();
        const cfg = router.getConfig(a.server_name);
        if (!cfg || !visible(a.server_name)) {
          return fail(
            `Unknown server: "${a.server_name}". Available: ${visibleNames().join(", ") || "(none)"}`
          );
        }
        try {
          const tools = await manager.activate(a.server_name, cfg, access?.prepare(a.server_name, cfg));
          return text(formatActivation(a.server_name, tools, { exposed: exposesInList(cfg) }));
        } catch (err) {
          return fail(`Failed to activate "${a.server_name}": ${(err as Error).message}`);
        }
      }

      case "deactivate_server": {
        const a = parseArgs(ServerNameSchema, rawArgs);
        if (isResult(a)) return a;
        if (!manager.deactivate(a.server_name)) {
          const active = manager.listActive();
          return fail(
            `Server "${a.server_name}" is not active. Active: ${active.join(", ") || "(none)"}`
          );
        }
        return text(`Deactivated "${a.server_name}"`);
      }

      case "list_active_servers": {
        const active = manager.listActive();
        if (active.length === 0) return text("No servers currently active.");
        const allTools = manager.getAllActiveTools();
        return text(
          active
            .map((n) => {
              const tools = allTools
                .filter((t) => t.serverName === n)
                .map((t) => `    • ${t.name}`)
                .join("\n");
              return `${n}:\n${tools}`;
            })
            .join("\n\n")
        );
      }

      case "describe_tool": {
        const a = parseArgs(DescribeToolSchema, rawArgs);
        if (isResult(a)) return a;
        router.reloadServersFromDisk();
        const cfg = router.getConfig(a.server);
        if (!cfg || !visible(a.server)) {
          return fail(`Unknown server: "${a.server}". Available: ${visibleNames().join(", ") || "(none)"}`);
        }
        const actErr = await ensureActive(a.server, cfg);
        if (actErr) return actErr;
        if (a.tool === undefined) {
          // No tool named: return TypeScript stubs for the server's tool-chain tools.
          const allows = toolChainAllows(cfg);
          if (!allows) {
            return fail(`Server "${a.server}" is not enabled for tool chain. Name a tool to describe it.`);
          }
          // Stubs cover the allowlisted tools that exist upstream (the active tool list).
          const scoped = manager
            .getAllActiveTools()
            .filter((t) => t.serverName === a.server && allows(bareToolName(a.server, t.name)));
          const stubs = serverStubs(a.server, scoped);
          if (!stubs) return text(`No tool-chain tools on "${a.server}" (toolChain allowlist matches none).`);
          return text(stubs);
        }
        const toolName = a.tool;
        const tool = manager
          .getAllActiveTools()
          .find((t) => t.serverName === a.server && toolNameMatches(a.server, t.name, toolName));
        if (!tool) {
          const names = manager
            .getAllActiveTools()
            .filter((t) => t.serverName === a.server)
            .map((t) => t.name);
          return fail(
            `Tool "${toolName}" not found on server "${a.server}". ` +
              `Available: ${names.join(", ") || "(none)"}`
          );
        }
        const tags = annotationTags(tool.annotations);
        const chainNote =
          tool.annotations?.destructiveHint === true && toolChainAllows(cfg)
            ? "run_chain refuses this tool unless it is named in the server's toolChain allowlist."
            : undefined;
        return text(
          (tags.length ? `Hints from server: ${tags.join(", ")}${chainNote ? ` — ${chainNote}` : ""}\n\n` : "") +
            JSON.stringify(
              {
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
                ...(tool.annotations ? { annotations: tool.annotations } : {}),
              },
              null,
              2
            )
        );
      }

      case "call_tool": {
        const a = parseArgs(CallToolSchema, rawArgs);
        if (isResult(a)) return a;
        router.reloadServersFromDisk();
        const cfg = router.getConfig(a.server);
        if (!cfg || !visible(a.server)) {
          return fail(`Unknown server: "${a.server}". Available: ${visibleNames().join(", ") || "(none)"}`);
        }
        const actErr = await ensureActive(a.server, cfg);
        if (actErr) return actErr;
        const target = manager
          .getAllActiveTools()
          .find((t) => t.serverName === a.server && toolNameMatches(a.server, t.name, a.tool));
        if (!target) {
          const serverTools = manager.getAllActiveTools().filter((t) => t.serverName === a.server);
          const names = serverTools.map((t) => t.name);
          // Close matches come with their argument shape so the retry can be right the first time.
          const close = matchTools(
            a.tool,
            serverTools.map((t) => ({ name: t.name, description: t.description })),
            DISCOVER_MAX_SIGNATURES
          )
            .map((n) => serverTools.find((t) => t.name === n)!)
            .map((t) => `  ${compactSignature({ name: bareToolName(a.server, t.name), inputSchema: t.inputSchema })}`);
          return fail(
            `Tool "${a.tool}" not found on server "${a.server}". ` +
              `Available: ${names.join(", ") || "(none)"}` +
              (close.length ? `\nClosest matches:\n${close.join("\n")}` : "")
          );
        }
        try {
          const raw = (await manager.callTool(a.server, a.tool, a.args ?? {})) as ToolResult;
          const rawContent = Array.isArray(raw.content) ? raw.content : [];
          const normalizedRaw = rawContent === raw.content ? raw : { ...raw, content: rawContent };
          let targetRaw = normalizedRaw;
          if (normalizedRaw.isError) {
            // The upstream refused the arguments: show the schema so the agent can fix them in one retry.
            const message = rawContent
              .map((block) => (block as { type?: string; text?: string }).type === "text" ? (block as { text?: string }).text ?? "" : "")
              .join("\n");
            if (ARGUMENT_ERROR_RE.test(message)) {
              targetRaw = { ...normalizedRaw, content: [...rawContent, { type: "text", text: schemaHint(target, a.tool) }] };
            }
          }
          const optimized = await optimize(
            targetRaw,
            { serverName: a.server, toolName: a.tool, source: "call_tool" },
            a.fields
          );
          const offered = optimized.metrics && !optimized.noHandle
            ? offerResultHandle(
                optimized.result,
                optimized.metrics,
                optimized.policy ?? {},
                handleSourceForResult(raw),
                optimized.tokenizer,
                { serverName: a.server, toolName: a.tool }
              )
            : { result: optimized.result, metrics: optimized.metrics };
          const res = offered.result;
          if (offered.metrics) optimized.recordMetrics?.(offered.metrics);
          // Surface the upstream hints on the result too (kept in _meta so content is untouched).
          const hinted = manager
            .getAllActiveTools()
            .find((t) => t.serverName === a.server && toolNameMatches(a.server, t.name, a.tool))?.annotations;
          const tags = annotationTags(hinted);
          if (!tags.length) return res;
          const meta = (res._meta as Record<string, unknown> | undefined) ?? {};
          const lazygateMeta =
            meta.lazygate && typeof meta.lazygate === "object" && !Array.isArray(meta.lazygate)
              ? (meta.lazygate as Record<string, unknown>)
              : {};
          return {
            ...res,
            _meta: { ...meta, lazygate: { ...lazygateMeta, tool: a.tool, server: a.server, annotations: tags } },
          };
        } catch (err) {
          const message = (err as Error).message;
          const invalidParams = (err as { code?: number }).code === JSONRPC_INVALID_PARAMS;
          return fail(
            `Error calling ${a.tool}: ${message}` +
              (invalidParams || ARGUMENT_ERROR_RE.test(message) ? `\n${schemaHint(target, a.tool)}` : "")
          );
        }
      }

      case "get_result": {
        const a = parseArgs(GetResultSchema, rawArgs);
        if (isResult(a)) return a;
        const tokenizer = await resolveTokenizer();
        const kind = resultHandles.kind(a.handle);
        if (!kind) return fail("Result handle is unknown or expired. Call the original tool again to create a new handle.");
        if (kind === "text" && a.fields) return fail("This handle holds text; pass offset instead of fields.");
        if (kind === "json" && a.offset !== undefined) {
          return fail("This handle holds structured data; pass fields instead of offset.");
        }
        const origin = resultHandles.origin(a.handle);
        if (origin) {
          try {
            onResultHandleRead?.(origin);
          } catch {
            // Usage tracking is advisory.
          }
        }
        try {
          if (kind === "text") {
            const slice = resultHandles.readText(a.handle, a.offset ?? 0);
            if (!slice) {
              return fail("Result handle is unknown or expired. Call the original tool again to create a new handle.");
            }
            const estimate = (value: unknown): number => estimateTokens(value, tokenizer);
            const page = (chunk: string, nextOffset: number | null): ToolResult => ({
              content: [
                {
                  type: "text",
                  text: nextOffset === null
                    ? chunk
                    : `${chunk}\n\n[lazygate: more text. Continue with get_result {"handle":"${a.handle}","offset":${nextOffset}}]`,
                },
              ],
              _meta: {
                lazygate: {
                  resultHandle: { offset: slice.offset, nextOffset, totalLength: slice.totalLength },
                },
              },
            });
            // maxTokens bounds the whole response: the continuation note and _meta count too.
            const overhead = estimate(page("", slice.totalLength));
            if (overhead >= a.maxTokens) {
              return fail(`maxTokens ${a.maxTokens} is too small to page this text; use at least ${overhead + 1}.`);
            }
            let budget = a.maxTokens - overhead;
            let response = page(slice.text, null);
            for (let attempt = 0; attempt < 8; attempt++) {
              const chunk = textWithinBudget(slice.text, budget, estimate);
              const end = slice.offset + chunk.length;
              response = page(chunk, end < slice.totalLength ? end : null);
              const excess = estimate(response) - a.maxTokens;
              if (excess <= 0 || budget <= 1) break;
              budget = Math.max(1, budget - excess);
            }
            if (estimate(response) > a.maxTokens) {
              return fail(`maxTokens ${a.maxTokens} is too small to page this text; use at least ${overhead + 2}.`);
            }
            return response;
          }
          const selected = a.fields ? resultHandles.select(a.handle, a.fields) : resultHandles.get(a.handle);
          if (selected === undefined) return fail("Result handle is unknown or expired. Call the original tool again to create a new handle.");
          const bounded = await optimizeToolResult(
            {
              content: [{ type: "text", text: JSON.stringify(selected, null, 2) }],
              structuredContent: selected,
            },
            { mode: "off", maxTokens: a.maxTokens, includeMetadata: false },
            { serverName: "lazygate", toolName: "get_result", source: "call_tool" },
            undefined,
            tokenizer
          );
          return bounded.result as ToolResult;
        } catch (err) {
          return fail(`Could not retrieve result fields: ${(err as Error).message}`);
        }
      }

      case "discover_skill": {
        if (!skillRouter) return fail("No skills registry configured.");
        const a = parseArgs(QuerySchema, rawArgs);
        if (isResult(a)) return a;
        skillRouter.reloadFromDisk();
        const ranked = skillRouter
          .rank(a.query)
          .filter((r) => skillVisible(r.name) && r.score >= DISCOVER_MIN_SCORE)
          .slice(0, DISCOVER_TOP_K);

        if (ranked.length === 0) {
          const all = visibleSkillNames();
          return text(
            `No matching skills found for: "${a.query}"\n\nAvailable skills:\n` +
              (all.length
                ? all.map((n) => `• ${n}`).join("\n")
                : "(none installed — open the gateway UI catalog and Install a skill)")
          );
        }

        const lines = ranked.map((r) => {
          const cfg = skillRouter.getConfig(r.name)!;
          return `${r.name} (score: ${r.score})\n  ${cfg.description}\n  Matched ${matchedLine(r.reason, r.descriptionMatches)}`;
        });
        return text(
          `Skills relevant to "${a.query}":\n\n${lines.join("\n\n")}\n\n` +
            `Use load_skill to load a skill's full instructions.`
        );
      }

      case "load_skill": {
        if (!skillRouter) return fail("No skills registry configured.");
        const a = parseArgs(LoadSkillSchema, rawArgs);
        if (isResult(a)) return a;
        if (!skillRouter.getConfig(a.skill_name)) skillRouter.reloadFromDisk();
        const cfg = skillRouter.getConfig(a.skill_name);
        if (!cfg || !skillVisible(a.skill_name)) {
          return fail(
            `Unknown skill: "${a.skill_name}". Available: ${visibleSkillNames().join(", ") || "(none)"}`
          );
        }
        try {
          const body = skillRouter.load(a.skill_name);
          const fullBody = cfg.sha256 || skillHashes ? skillRouter.load(a.skill_name, { maxBytes: 0 }) : body;
          if (cfg.sha256) {
            const actual = sha256Hex(fullBody);
            if (actual !== cfg.sha256.toLowerCase()) {
              return fail(
                `Skill "${a.skill_name}" body hash (${actual}) does not match pinned sha256 (${cfg.sha256})`
              );
            }
          }
          // Hash the full body (not the byte-capped one) so a change past the cap is still caught.
          const check = skillHashes?.observe(a.skill_name, fullBody);
          const needsCompose = Boolean(cfg.prompt?.arguments?.length || cfg.prompt?.context?.length || a.args);
          const composed = needsCompose
            ? await composePrompt({
                body,
                config: cfg,
                args: a.args,
                secrets,
              })
            : { text: body, secretValues: [] as string[] };
          // Scrub any secret that was substituted into the prompt before it reaches the caller.
          if (composed.secretValues.length && access?.onSecrets) access.onSecrets(composed.secretValues);
          const composedText = composed.secretValues.length
            ? composed.secretValues.reduce((t, v) => t.split(v).join("[redacted]"), composed.text)
            : composed.text;
          let files: string[] = [];
          try {
            files = skillRouter.listFiles(a.skill_name);
          } catch {
            files = [];
          }
          const fileSection =
            files.length === 0
              ? ""
              : `\n\n## Bundled files\n` +
                files.map((f) => `- ${formatSkillUri(a.skill_name, f)}`).join("\n") +
                `\n\nFetch with read_skill_file or resources/read.`;
          const argHint =
            cfg.prompt?.arguments?.length && !a.args
              ? `\n\n(This skill accepts prompt args: ${cfg.prompt.arguments
                  .map((x) => x.name + (x.required ? "*" : ""))
                  .join(", ")}. Re-call load_skill with args: {…}.)`
              : "";
          return text(
            `${skillProvenance(a.skill_name, cfg, check?.changed === true)}# Skill: ${a.skill_name}\n\n${composedText}${fileSection}${argHint}`
          );
        } catch (err) {
          return fail((err as Error).message);
        }
      }

      case "read_skill_file": {
        if (!skillRouter) return fail("No skills registry configured.");
        const a = parseArgs(ReadSkillFileSchema, rawArgs);
        if (isResult(a)) return a;
        let skillName = a.skill_name;
        let relPath = a.path;
        const asUri = parseSkillUri(a.path);
        if (asUri) {
          if (asUri.name !== skillName) {
            return fail(
              `path URI skill "${asUri.name}" does not match skill_name "${skillName}"`
            );
          }
          relPath = asUri.relPath;
        } else if (a.path.startsWith("skill://")) {
          return fail(`Invalid skill URI: "${a.path}"`);
        }
        if (!skillRouter.getConfig(skillName)) skillRouter.reloadFromDisk();
        if (!skillRouter.getConfig(skillName) || !skillVisible(skillName)) {
          return fail(
            `Unknown skill: "${skillName}". Available: ${visibleSkillNames().join(", ") || "(none)"}`
          );
        }
        if (!relPath) {
          return fail("`path` must name a file under the skill (e.g. INSTRUCTIONS.md or scripts/run.sh)");
        }
        try {
          const file = skillRouter.readFile(skillName, relPath);
          if (file.text !== undefined) {
            return text(
              `# ${formatSkillUri(skillName, file.path)} (${file.mimeType}, ${file.size} bytes)\n\n${file.text}`
            );
          }
          return text(
            `# ${formatSkillUri(skillName, file.path)} (${file.mimeType}, ${file.size} bytes)\n\n` +
              `(binary; base64)\n${file.blob!.toString("base64")}`
          );
        } catch (err) {
          return fail((err as Error).message);
        }
      }

      case "run_chain": {
        const a = parseArgs(RunChainSchema, rawArgs);
        if (isResult(a)) return a;
        router.reloadServersFromDisk();
        const bindings = toolChainBindings();
        const run = await runCode({ code: a.code, bindings, callTool: nestedCall });
        const context: OptimizationContext = {
          serverName: "lazygate",
          toolName: "run_chain",
          source: "run_chain",
        };
        const currentConfig = currentOptimizationConfig();
        const policy = resolveOptimizationPolicy(currentConfig, context);
        const tokenizer = await resolveTokenizer();
        const hasBudget = policy.maxTokens !== undefined || policy.maxOutputBytes !== undefined;
        const optimizationEnabled = currentConfig.enabled && (policy.mode !== "off" || hasBudget);
        const reportMetrics = (metrics: OptimizationMetrics): void => {
          if (!optimizationEnabled) return;
          try {
            if (onOptimizationMetrics) onOptimizationMetrics(context, metrics);
            else {
              console.error(
                `${LOG_PREFIX} response optimization ${JSON.stringify({
                  server: context.serverName,
                  tool: context.toolName,
                  source: context.source,
                  ...metrics,
                })}`
              );
            }
          } catch {
            // Metrics are advisory and must not make the run_chain call fail.
          }
        };
        const lines: string[] = [];
        if (run.logs) lines.push(`Logs:\n${run.logs}`);
        if (run.error) {
          lines.push(`Error: ${run.error}`);
          const errorResponse = fail(lines.join("\n\n"));
          if (!hasBudget) return errorResponse;
          const boundedError = await optimizeToolResult(
            errorResponse,
            { mode: "off", maxTokens: policy.maxTokens, maxOutputBytes: policy.maxOutputBytes, includeMetadata: false },
            context,
            undefined,
            tokenizer
          );
          reportMetrics({ ...boundedError.metrics, mode: policy.mode });
          return boundedError.result as ToolResult;
        }
        const failedNote = run.failedCalls > 0 ? ` (${run.failedCalls} nested call${run.failedCalls === 1 ? "" : "s"} failed)` : "";
        lines.push(`Completed${failedNote}; ${run.calls} nested call${run.calls === 1 ? "" : "s"}.`);
        let finalValue = run.value;
        let optimizationMeta: Record<string, unknown> | undefined;
        let transformationMetrics: OptimizationMetrics | undefined;
        if (run.value !== undefined) {
          const { maxTokens: _maxTokens, maxOutputBytes: _maxOutputBytes, ...transformPolicy } = policy;
          const optimized = await optimizeToolResult<OptimizableToolResult>(
            { content: [], structuredContent: run.value },
            transformPolicy,
            context,
            undefined,
            tokenizer
          );
          finalValue = optimized.result.structuredContent;
          transformationMetrics = optimized.metrics;
          optimizationMeta = (optimized.result._meta?.lazygate as Record<string, unknown> | undefined)
            ?.responseOptimization as Record<string, unknown> | undefined;
          if (optimized.result.isError) {
            return {
              ...optimized.result,
              content: [...lines.map((line) => ({ type: "text", text: line })), ...optimized.result.content],
            } as ToolResult;
          }
        }
        const rawResponse = text(
          [...lines, `Return value: ${run.value === undefined ? "(none)" : JSON.stringify(run.value, null, 2)}`].join("\n\n")
        );
        lines.push(`Return value: ${finalValue === undefined ? "(none)" : JSON.stringify(finalValue, null, 2)}`);
        if (optimizationMeta && optimizationMeta.complete === false) {
          lines.push(`Response optimization: ${JSON.stringify(optimizationMeta)}`);
        }
        let response: ToolResult = text(lines.join("\n\n"));
        if (optimizationMeta) response = { ...response, _meta: { lazygate: { responseOptimization: optimizationMeta } } };

        let budgetMetrics: OptimizationMetrics | undefined;
        if (hasBudget) {
          const bounded = await optimizeToolResult(
            response,
            withHandleReserve({
              mode: "off" as const,
              maxTokens: policy.maxTokens,
              maxOutputBytes: policy.maxOutputBytes,
              includeMetadata: false,
            }),
            context,
            undefined,
            tokenizer
          );
          response = bounded.result as ToolResult;
          budgetMetrics = bounded.metrics;
        }

        const originalTokens = estimateTokens(rawResponse, tokenizer);
        let metrics: OptimizationMetrics = {
          mode: policy.mode,
          ...(transformationMetrics?.selectedMode ? { selectedMode: transformationMetrics.selectedMode } : {}),
          tokenizer: transformationMetrics?.tokenizer ?? budgetMetrics?.tokenizer ?? (tokenizer?.name ?? "chars_per_4"),
          originalTokens,
          optimizedTokens: estimateTokens(response, tokenizer),
          savedTokens: Math.max(0, originalTokens - estimateTokens(response, tokenizer)),
          reductionPercent: originalTokens
            ? Math.round((Math.max(0, originalTokens - estimateTokens(response, tokenizer)) / originalTokens) * 100)
            : 0,
          durationMs: (transformationMetrics?.durationMs ?? 0) + (budgetMetrics?.durationMs ?? 0),
          changed: (transformationMetrics?.changed ?? false) || (budgetMetrics?.changed ?? false),
          complete: (transformationMetrics?.complete ?? true) && (budgetMetrics?.complete ?? true),
          ...((transformationMetrics?.failure ?? budgetMetrics?.failure)
            ? { failure: transformationMetrics?.failure ?? budgetMetrics?.failure }
            : {}),
        };
        if (policy.includeMetadata || !metrics.complete) response = attachOptimizationMetadata(response, metrics);

        const exceedsFinalLimit =
          (policy.maxTokens !== undefined && estimateTokens(response, tokenizer) > policy.maxTokens) ||
          (policy.maxOutputBytes !== undefined && Buffer.byteLength(JSON.stringify(response), "utf8") > policy.maxOutputBytes);
        if (exceedsFinalLimit) {
          response = fail(
            policy.maxOutputBytes !== undefined && Buffer.byteLength(JSON.stringify(response), "utf8") > policy.maxOutputBytes
              ? "Response exceeded the configured output byte limit; output is incomplete."
              : "Response exceeded the configured output token budget; output is incomplete."
          );
          metrics = {
            ...metrics,
            optimizedTokens: estimateTokens(response, tokenizer),
            savedTokens: Math.max(0, originalTokens - estimateTokens(response, tokenizer)),
            reductionPercent: originalTokens
              ? Math.round((Math.max(0, originalTokens - estimateTokens(response, tokenizer)) / originalTokens) * 100)
              : 0,
            changed: true,
            complete: false,
          };
        }
        if (optimizationEnabled) {
          const offered = offerResultHandle(response, metrics, policy, handleSourceForValue(run.value), tokenizer, {
            serverName: "lazygate",
            toolName: "run_chain",
          });
          response = offered.result;
          metrics = offered.metrics ?? metrics;
        }
        reportMetrics(metrics);
        return response;
      }

      case "connect_server": {
        const a = parseArgs(ServerNameSchema, rawArgs);
        if (isResult(a)) return a;
        if (!access?.connect) {
          return fail(
            "connect_server is only available in gateway mode. For local stdio, activate the server — a browser window opens when OAuth is needed."
          );
        }
        router.reloadServersFromDisk();
        const cfg = router.getConfig(a.server_name);
        if (!cfg || !visible(a.server_name)) {
          return fail(
            `Unknown server: "${a.server_name}". Available: ${visibleNames().join(", ") || "(none)"}`
          );
        }
        try {
          return text(await access.connect(a.server_name, cfg));
        } catch (err) {
          return fail((err as Error).message);
        }
      }

      case "disconnect_server": {
        const a = parseArgs(ServerNameSchema, rawArgs);
        if (isResult(a)) return a;
        if (!access?.disconnect) {
          return fail("disconnect_server is only available in gateway mode.");
        }
        router.reloadServersFromDisk();
        const cfg = router.getConfig(a.server_name);
        if (!cfg || !visible(a.server_name)) {
          return fail(
            `Unknown server: "${a.server_name}". Available: ${visibleNames().join(", ") || "(none)"}`
          );
        }
        try {
          manager.deactivate(a.server_name);
          return text(await access.disconnect(a.server_name, cfg));
        } catch (err) {
          return fail((err as Error).message);
        }
      }
    }

    // ── Proxy to an active server ─────────────────────────────────────────
    let serverName = manager.findServerForTool(name);
    const ns = parseNamespacedTool(name);
    // Prefer the server named in `server__tool` when that prefix is present.
    if (!serverName && ns && visible(ns.server)) {
      router.reloadServersFromDisk();
      const cfg = router.getConfig(ns.server);
      if (cfg) {
        const wasActive = manager.listActive().includes(ns.server);
        try {
          await manager.activate(ns.server, cfg, access?.prepare(ns.server, cfg));
          serverName = manager.findServerForTool(name);
          if (!serverName && !wasActive) manager.deactivate(ns.server);
        } catch (err) {
          console.error(
            `${LOG_PREFIX} auto-activation of "${ns.server}" failed: ${(err as Error).message}`
          );
          if (!wasActive) manager.deactivate(ns.server);
        }
      }
    }

    if (!serverName) {
      // Best-effort auto-activation: exact ToolIndex hits first, then lexical rank.
      // If a candidate activates but does not expose the tool, deactivate and try the next.
      router.reloadServersFromDisk();
      const lookupName = ns?.tool ?? name;
      const indexed = router.serversWithTool(lookupName).filter(visible);
      const scored = router.select(lookupName, 10).filter(visible);
      const preferred = ns && visible(ns.server) ? [ns.server] : [];
      const candidates = [...new Set([...preferred, ...indexed, ...scored])];
      let lastErr: Error | undefined;

      for (const candidate of candidates) {
        const cfg = router.getConfig(candidate);
        if (!cfg) continue;
        const wasActive = manager.listActive().includes(candidate);
        try {
          await manager.activate(candidate, cfg, access?.prepare(candidate, cfg));
          serverName = manager.findServerForTool(name);
          if (serverName) break;
          if (!wasActive) manager.deactivate(candidate);
        } catch (err) {
          lastErr = err as Error;
          console.error(`${LOG_PREFIX} auto-activation of "${candidate}" failed: ${lastErr.message}`);
          if (!wasActive) manager.deactivate(candidate);
        }
      }

      if (!serverName && lastErr && candidates.length > 0) {
        return fail(
          `Tool "${name}" not found, and auto-activating candidates failed: ${lastErr.message}`
        );
      }
    }

    if (!serverName) {
      return fail(`Tool "${name}" not found. Use discover_tools to find and activate the right server.`);
    }

    router.reloadServersFromDisk();
    if (!visible(serverName)) {
      return fail(`Server "${serverName}" is not available.`);
    }

    try {
      const raw = (await manager.callTool(serverName, name, rawArgs ?? {})) as ToolResult;
      const rawContent = Array.isArray(raw.content) ? raw.content : [];
      const normalizedRaw = rawContent === raw.content ? raw : { ...raw, content: rawContent };
      const optimized = await optimize(normalizedRaw, {
        serverName,
        toolName: name,
        source: "call_tool",
      });
      const offered = optimized.metrics && !optimized.noHandle
        ? offerResultHandle(
            optimized.result,
            optimized.metrics,
            optimized.policy ?? {},
            handleSourceForResult(normalizedRaw),
            optimized.tokenizer,
            { serverName, toolName: name }
          )
        : { result: optimized.result, metrics: optimized.metrics };
      if (offered.metrics) optimized.recordMetrics?.(offered.metrics);
      return offered.result;
    } catch (err) {
      return fail(`Error calling ${name}: ${(err as Error).message}`);
    }
  }

  return { listTools, callTool };
}
