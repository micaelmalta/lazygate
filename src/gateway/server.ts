// src/gateway/server.ts
// lazygate as an MCP HTTP gateway (Streamable HTTP). One Session per MCP session: its own
// ProcessManager (active servers, child processes, OAuth owner), its own credentials and its own
// tools/list_changed notifications. Sessions are bound to the authenticated user.

import { createServer, type IncomingMessage, type ServerResponse, type Server as HttpServer } from "http";
import type { AddressInfo } from "net";
import { randomBytes, randomUUID, timingSafeEqual } from "crypto";
import { AsyncLocalStorage } from "async_hooks";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  McpError,
  ErrorCode,
  isInitializeRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { GlobalChildBudget, ProcessManager } from "../process-manager.js";
import { createBroker, type BrokerAccess, type ToolResult } from "../broker.js";
import { META_TOOL_NAMES } from "../meta-tools.js";
import { formatSkillUri, parseSkillUri } from "../skill-router.js";
import { sha256Hex } from "../skill-hashes.js";
import { composePrompt, promptArgumentsForList } from "../prompt-compose.js";
import { skillProvenance } from "../broker.js";
import { estimateTokens, type OptimizationMetrics, type Tokenizer } from "../response-optimizer.js";
import { loadTokenizer } from "../tokenizers.js";
import type { ResultHandleOrigin } from "../result-handles.js";
import type { Registry } from "../registry.js";
import { APP_NAME } from "../paths.js";
import { VERSION, LOG_PREFIX } from "../version.js";
import { CredentialResolver, SecretStore, canAccess, extractUserCreds, type UserCredentials } from "./credentials.js";
import { TokenStore, bearerToken, type UserIdentity } from "./tokens.js";
import { AuditLog } from "./audit.js";
import { Redactor } from "./redact.js";
import { UserVault, mergeCreds } from "./vault.js";
import { UserProfileStore } from "./profile.js";
import { PayloadTooLargeError, readBody, readRawBody, sendJson } from "./http-util.js";
import { AuthFailureLimiter, clientKey } from "./rate-limit.js";
import { handleUi, isUiPath } from "./ui-api.js";
import {
  OAUTH_BIND_COOKIE,
  clearStoredToken,
  finishRemoteAuthorization,
  hasStoredToken,
  oauthCallbackPage,
  oauthStartPage,
  peekPendingAuth,
  setOAuthSecretLookup,
  startRemoteAuthorization,
  type OAuthConfig,
} from "../oauth.js";
import { effectiveAuthScope, type ServerConfig } from "../router.js";
import type { SkillConfig } from "../skill-router.js";
import { gatewayStartupWarnings } from "./warnings.js";
import { isSharedIndexable } from "./tool-index-warm.js";
import { handleLlmGatewayRequest } from "./llm.js";
import type { LlmGatewayConfig } from "./llm-config.js";

/** Per-request bag so optimization metrics can be audited without attaching them to the client result. */
interface CallMetricsBag {
  last?: OptimizationMetrics;
  handleOrigin?: ResultHandleOrigin;
}
const callMetrics = new AsyncLocalStorage<CallMetricsBag>();

/** True when a call_tool / run_chain response carries a get_result handle. */
function offersResultHandle(result: ToolResult): boolean {
  const lazygate = (result._meta as { lazygate?: { responseOptimization?: { resultHandle?: unknown } } } | undefined)
    ?.lazygate;
  return Boolean(lazygate?.responseOptimization?.resultHandle);
}

export interface GatewayOptions {
  registry: Registry;
  tokens: TokenStore;
  secrets: SecretStore;
  /** Per-user credentials entered in the web UI (encrypted). Optional. */
  vault?: UserVault;
  /** Per-user marketplace install lists. Required for opt-in discovery. */
  profiles: UserProfileStore;
  audit: AuditLog;
  /** Optional model-aware token counter for response measurements and budgets. */
  tokenizer?: Tokenizer;
  /** Default 127.0.0.1. Anything else is the caller's responsibility (TLS, firewall). */
  host?: string;
  /** Default 8787; 0 picks a free port. */
  port?: number;
  /** Sessions idle longer than this are closed. Default 30 minutes. */
  idleMs?: number;
  maxSessions?: number;
  maxSessionsPerUser?: number;
  /** Extra Host header values to accept (when behind a proxy or bound to a non-loopback address). */
  allowedHosts?: string[];
  /** Trusted reverse-proxy IPs whose X-Forwarded-For header should be honored. */
  trustedProxies?: readonly string[];
  /**
   * Public base URL of this gateway (scheme://host[:port], no trailing slash). Used for OAuth
   * redirect URIs. Defaults to http://127.0.0.1:<port> (or the listen host when not loopback).
   */
  publicUrl?: string;
  /**
   * When non-empty, stdio `command` must match exactly. Defaults from
   * `LAZYGATE_STDIO_ALLOWLIST` when the CLI starts serve.
   */
  stdioCommandAllowlist?: readonly string[];
  /** Per-server idle TTL passed to each session's ProcessManager (0 disables). */
  serverIdleTtlMs?: number;
  /** Max active MCP servers per session (0 = unlimited). */
  maxActiveServers?: number;
  /** Max total tools across active servers per session (0 = unlimited). */
  maxActiveTools?: number;
  /** Global cap on active stdio child processes across all sessions (default 64, 0 = unlimited). */
  maxTotalChildren?: number;
  /**
   * When true, every server exposes tools as `server__tool` unless it sets
   * `namespaceTools: false`. Default false.
   */
  namespaceTools?: boolean;
  /** Optional OpenAI Responses-compatible model gateway for Codex and other clients. */
  llmGateway?: LlmGatewayConfig;
}

export interface Gateway {
  url: string;
  /** OpenAI-compatible API base URL (`/v1`) when the model gateway is enabled. */
  llmUrl?: string;
  port: number;
  /** Base URL (no /mcp) — OAuth callback and UI. */
  publicUrl: string;
  sessionCount(): number;
  close(): Promise<void>;
}

function normalizeOAuth(oauth: ServerConfig["oauth"]): OAuthConfig | undefined {
  if (oauth === undefined || oauth === false) return undefined;
  if (oauth === true) return {};
  return oauth;
}

/** HTTP servers that use OAuth (explicit or on-demand) and may need a Connect step. */
function wantsOAuth(cfg: ServerConfig): boolean {
  return Boolean(cfg.url) && cfg.oauth !== false && !hasStaticAuthHeader(cfg);
}

function hasStaticAuthHeader(cfg: ServerConfig): boolean {
  for (const h of [cfg.headers, cfg.auth?.headers]) {
    if (h && Object.keys(h).some((k) => k.toLowerCase() === "authorization")) return true;
  }
  return false;
}

interface Session {
  id: string;
  user: UserIdentity;
  manager: ProcessManager;
  server: Server;
  transport: StreamableHTTPServerTransport;
  /** Credentials from the latest request headers (stored ones are merged in per request). */
  creds: UserCredentials;
  requestCreds: AsyncLocalStorage<UserCredentials>;
  redactor: Redactor;
  createdAt: number;
  lastSeen: number;
  closed: boolean;
}

const rpcError = (status: number, code: number, message: string) => ({
  status,
  body: { jsonrpc: "2.0", error: { code, message }, id: null },
});

const firstText = (r: ToolResult): string => {
  const c = r.content[0] as { text?: unknown } | undefined;
  return typeof c?.text === "string" ? c.text : "";
};

const OAUTH_CSRF_COOKIE = "lzg_oauth_csrf";

function parseCookies(header: string | string[] | undefined): Record<string, string> {
  const raw = Array.isArray(header) ? header.join(";") : header ?? "";
  const out: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      /* ignore malformed cookie encoding */
    }
  }
  return out;
}

function safeCookieEqual(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function oauthBindSetCookie(token: string, secure = false): string {
  return `${OAUTH_BIND_COOKIE}=${encodeURIComponent(token)}; Path=/oauth; HttpOnly; SameSite=Lax; Max-Age=600${secure ? "; Secure" : ""}`;
}

function oauthCsrfSetCookie(token: string, secure = false): string {
  return `${OAUTH_CSRF_COOKIE}=${encodeURIComponent(token)}; Path=/oauth; HttpOnly; SameSite=Lax; Max-Age=600${secure ? "; Secure" : ""}`;
}

function oauthCsrfClearCookie(secure = false): string {
  return `${OAUTH_CSRF_COOKIE}=; Path=/oauth; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

/** Security headers for the OAuth pages (they are HTML, so they get the same framing/MIME rules). */
const OAUTH_PAGE_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

/** LAZYGATE_STDIO_WRAPPER: JSON array of strings, e.g. ["docker","run","--rm","-i","--network=none","img"]. */
function stdioWrapper(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.LAZYGATE_STDIO_WRAPPER?.trim();
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.length > 0)) return v as string[];
  } catch {
    /* fall through */
  }
  throw new Error("LAZYGATE_STDIO_WRAPPER must be a non-empty JSON array of strings");
}

function oauthBindClearCookie(secure = false): string {
  return `${OAUTH_BIND_COOKIE}=; Path=/oauth; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

export async function startGateway(opts: GatewayOptions): Promise<Gateway> {
  const { registry, tokens, secrets, audit, profiles } = opts;
  setOAuthSecretLookup((path) => secrets.get(path));
  const host = opts.host ?? "127.0.0.1";
  const idleMs = opts.idleMs ?? 30 * 60_000;
  const maxSessions = opts.maxSessions ?? 100;
  const maxPerUser = opts.maxSessionsPerUser ?? 10;
  const childBudget = new GlobalChildBudget(opts.maxTotalChildren ?? 64);
  const resolver = new CredentialResolver(secrets);
  const sessions = new Map<string, Session>();
  const authLimiter = new AuthFailureLimiter(20, 60_000);
  const startedAt = Date.now();
  /** Filled after listen; used by OAuth redirect and connect links. */
  let publicUrl = "";
  if (opts.publicUrl) {
    const u = new URL(opts.publicUrl);
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || u.search || u.hash) {
      throw new Error("--public-url must be an http(s) origin/path without credentials, query, or fragment");
    }
    publicUrl = u.href.replace(/\/$/, "");
  }

  async function beginOAuth(userId: string, name: string, cfg: ServerConfig): Promise<string> {
    if (!cfg.url || !wantsOAuth(cfg)) throw new Error(`Server "${name}" does not use OAuth`);
    if (cfg.disabled) throw new Error(`Server "${name}" is disabled`);
    const redirectUri = `${publicUrl}/oauth/callback`;
    const { state } = await startRemoteAuthorization({
      serverName: name,
      serverUrl: cfg.url,
      config: normalizeOAuth(cfg.oauth),
      owner: effectiveAuthScope(cfg) === "user" ? userId : undefined,
      redirectUri,
    });
    // Gateway start page sets the bind cookie and shows "connecting as X" before the IdP.
    return `${publicUrl}/oauth/start?state=${encodeURIComponent(state)}`;
  }

  function oauthOwner(userId: string, cfg: ServerConfig): string | undefined {
    return effectiveAuthScope(cfg) === "user" ? userId : undefined;
  }

  function connectionGaps(userId: string, name: string, cfg: ServerConfig, creds: UserCredentials): string[] {
    const gaps = resolver.missing(name, cfg, creds);
    if (wantsOAuth(cfg) && !hasStoredToken(name, oauthOwner(userId, cfg))) {
      gaps.push(`OAuth (call connect_server "${name}" or Connect in the UI)`);
    }
    return gaps;
  }

  function closeSession(s: Session): void {
    if (s.closed) return;
    s.closed = true;
    if (s.id) sessions.delete(s.id);
    s.manager.dispose();
    void s.server.close().catch(() => undefined);
  }

  /** Tell live MCP sessions to re-fetch prompts/resources (scoped to `userId` on personal installs). */
  function notifyPromptCatalogChanged(userId?: string): void {
    for (const s of sessions.values()) {
      if (s.closed) continue;
      if (userId && s.user.id !== userId) continue;
      s.server.sendPromptListChanged().catch(() => undefined);
      s.server.sendResourceListChanged().catch(() => undefined);
    }
  }

  function createSession(user: UserIdentity, creds: UserCredentials): Session {
    const redactor = new Redactor();
    const server = new Server(
      { name: APP_NAME, version: VERSION },
      {
        capabilities: {
          tools: { listChanged: true },
          // Skill files as resources; installed skills as prompts (slash-command style).
          resources: { listChanged: true },
          prompts: { listChanged: true },
        },
      }
    );

    const requestCreds = new AsyncLocalStorage<UserCredentials>();
    const session = { user, server, creds, requestCreds, redactor, createdAt: Date.now(), lastSeen: Date.now(), closed: false, id: "" } as Session;
    const activeCreds = () => requestCreds.getStore() ?? session.creds;

    session.manager = new ProcessManager({
      owner: user.id,
      oauthInteractive: false,
      // Gateway: never inherit the full process env by default; LAZYGATE_* is always stripped.
      defaultInheritEnv: false,
      // Gateway stdio children share the gateway's OS user and filesystem (see R2). Off unless the
      // operator sets LAZYGATE_GATEWAY_ALLOW_STDIO=1.
      // A configured LAZYGATE_STDIO_WRAPPER (container/bwrap/nsjail prefix) provides the isolation
      // itself, so it also enables stdio.
      allowStdio: process.env.LAZYGATE_GATEWAY_ALLOW_STDIO === "1" || stdioWrapper().length > 0,
      stdioWrapper: stdioWrapper(),
      // Defence in depth: children get a per-session scratch cwd (removed on dispose), never the config dir.
      scratchCwd: true,
      stdioCommandAllowlist: opts.stdioCommandAllowlist,
      idleTtlMs: opts.serverIdleTtlMs,
      maxActiveServers: opts.maxActiveServers,
      maxActiveTools: opts.maxActiveTools,
      globalChildBudget: childBudget,
      onServerRequest: (_serverName, method, params) => {
        if (method === "roots/list") return server.listRoots(params as never);
        if (method === "sampling/createMessage") return server.createMessage(params as never);
        if (method === "elicitation/create") return server.elicitInput(params as never);
        return Promise.reject(new Error(`Unsupported method: ${method}`));
      },
      namespaceTools: opts.namespaceTools,
      reservedToolNames: META_TOOL_NAMES,
      onSecrets: (values) => redactor.add(values, { pinned: true }),
      redactLog: (line) => redactor.text(line),
      onToolsChanged: () => {
        if (!session.closed) server.sendToolListChanged().catch(() => undefined);
      },
      // Shared ToolIndex must not learn tool lists fetched with a user's credentials.
      onServerTools: (name, tools) => {
        const cfg = registry.router.getConfig(name);
        if (cfg && isSharedIndexable(cfg)) registry.toolIndex.record(name, cfg, tools);
      },
    });

    session.transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        session.id = id;
        sessions.set(id, session);
      },
    });
    session.transport.onclose = () => closeSession(session);

    const access: BrokerAccess = {
      canUse: (name, cfg) =>
        !cfg.disabled &&
        !cfg.local &&
        canAccess(cfg, user) &&
        profiles.isServerInstalled(user.id, name),
      canUseSkill: (name) => {
        const cfg = registry.skillRouter.getConfig(name);
        return (
          Boolean(cfg) &&
          !cfg!.disabled &&
          canAccess(cfg!, user) &&
          profiles.isSkillInstalled(user.id, name)
        );
      },
      prepare: (name, cfg) => {
        const r = resolver.resolve(name, cfg, activeCreds());
        redactor.add(r.secretValues);
        return r.runtime;
      },
      missing: (name, cfg) => connectionGaps(user.id, name, cfg, activeCreds()),
      connect: async (name, cfg) => {
        if (cfg.disabled || !canAccess(cfg, user)) throw new Error(`Unknown server: "${name}"`);
        const gaps = connectionGaps(user.id, name, cfg, activeCreds());
        const needsOauth = wantsOAuth(cfg) && !hasStoredToken(name, oauthOwner(user.id, cfg));
        const needsKey = gaps.some((g) => g.startsWith("X-Lazygate-Cred-") || g.startsWith("secret "));
        if (!needsOauth && !needsKey && gaps.length === 0) {
          return `Already connected to "${name}". Call activate_server to use it.`;
        }
        if (needsOauth) {
          if (effectiveAuthScope(cfg) !== "user" && !user.admin) {
            throw new Error(
              `Server "${name}" uses a shared OAuth connection — ask an admin to Connect it in the UI.`
            );
          }
          const url = await beginOAuth(user.id, name, cfg);
          return (
            `Open this URL to authorize "${name}" (expires in 10 minutes):\n\n${url}\n\n` +
            `When the browser says Connected, call activate_server again.`
          );
        }
        return (
          `Server "${name}" needs an API key. Save it in the gateway UI (${publicUrl}/ui → Credentials)` +
          (gaps.length ? `,\n  or send: ${gaps.filter((g) => g.startsWith("X-Lazygate-Cred-")).join(", ")}` : "") +
          `.`
        );
      },
      disconnect: async (name, cfg) => {
        if (cfg.disabled || !canAccess(cfg, user)) throw new Error(`Unknown server: "${name}"`);
        const parts: string[] = [];
        if (opts.vault) {
          for (const f of Object.keys(opts.vault.list(user.id)[name] ?? {})) {
            if (opts.vault.delete(user.id, name, f)) parts.push(`api key "${f}"`);
          }
        }
        // User-scope: clear only this user's token. Shared (owner-less) tokens: admins only.
        const owner = oauthOwner(user.id, cfg);
        if (owner !== undefined) {
          if (clearStoredToken(name, owner)) parts.push("OAuth token");
        } else if (user.admin) {
          if (clearStoredToken(name)) parts.push("shared OAuth token");
        }
        return parts.length
          ? `Disconnected "${name}" (${parts.join(", ")}).`
          : `Nothing stored for "${name}".`;
      },
      onSecrets: (values) => redactor.add(values, { pinned: true }),
      redactResult: (r) => redactor.result(r),
      // Each tool call a script makes is audited like a direct call, tagged with its origin.
      onNestedCall: (e) =>
        audit.record({
          user: user.id,
          session: session.id,
          tool: e.tool,
          server: e.server,
          ok: e.ok,
          ms: e.ms,
          error: e.error ? redactor.text(e.error).slice(0, 200) : undefined,
          via: "run_chain",
        }),
    };

    const broker = createBroker({
      router: registry.router,
      manager: session.manager,
      skillRouter: registry.skillRouter,
      skillHashes: registry.skillHashes,
      access,
      secrets,
      tokenizer: opts.tokenizer,
      onOptimizationMetrics: (_ctx, metrics) => {
        const bag = callMetrics.getStore();
        if (bag) bag.last = metrics;
      },
      onResultHandleRead: (origin) => {
        const bag = callMetrics.getStore();
        if (bag) bag.handleOrigin = origin;
      },
    });

    server.setRequestHandler(ListToolsRequestSchema, async () => broker.listTools());
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;
      const started = Date.now();
      const metricsBag: CallMetricsBag = {};
      let result: ToolResult;
      try {
        result = await callMetrics.run(metricsBag, () =>
          broker.callTool(name, args as Record<string, unknown> | undefined)
        );
      } catch (err) {
        result = { content: [{ type: "text", text: `Error: ${(err as Error).message}` }], isError: true };
      }
      result = redactor.result(result);

      const target =
        name === "activate_server" || name === "deactivate_server"
          ? String((args as { server_name?: unknown } | undefined)?.server_name ?? "")
          : session.manager.findServerForTool(name);
      const a = (args ?? {}) as { server?: unknown; tool?: unknown };
      const isProxyMeta = name === "call_tool" || name === "describe_tool";
      const innerServer = isProxyMeta && typeof a.server === "string" ? a.server : undefined;
      const innerTool = isProxyMeta && typeof a.tool === "string" ? a.tool.slice(0, 200) : undefined;
      const measured = metricsBag.last;
      const optimizedTokens =
        measured?.optimizedTokens ??
        estimateTokens(
          result,
          opts.tokenizer ?? (await loadTokenizer(registry.router.getResponseOptimization().tokenizer))
        );
      const originalTokens = measured?.originalTokens ?? optimizedTokens;
      const savedTokens = measured?.savedTokens ?? Math.max(0, originalTokens - optimizedTokens);
      const handleOrigin = metricsBag.handleOrigin;
      audit.record({
        user: user.id,
        session: session.id,
        tool: name,
        server: innerServer || target || handleOrigin?.serverName || undefined,
        target: innerTool,
        ok: !result.isError,
        ms: Date.now() - started,
        error: result.isError ? firstText(result).slice(0, 200) : undefined,
        originalTokens,
        optimizedTokens,
        savedTokens,
        optimizationMode: measured?.mode,
        optimizationSelectedMode: measured?.selectedMode,
        optimizationTokenizer: measured?.tokenizer,
        optimizationDurationMs: measured?.durationMs,
        // Keep the audit record aggregate-safe: the failure detail can include upstream text.
        optimizationFallback: measured ? Boolean(measured.failure) : undefined,
        optimizationComplete: measured?.complete,
        optimizationIntent: measured?.intent,
        resultHandleOffered: offersResultHandle(result) || undefined,
        resultHandleSource: handleOrigin ? `${handleOrigin.serverName}.${handleOrigin.toolName.slice(0, 200)}` : undefined,
      });
      return result;
    });

    const skillAllowed = (name: string): boolean => {
      const cfg = registry.skillRouter.getConfig(name);
      return Boolean(cfg) && !cfg!.disabled && canAccess(cfg!, user) && profiles.isSkillInstalled(user.id, name);
    };

    /**
     * MCP prompt name for a skill. When the skill shares a name with a catalog
     * MCP server (e.g. skill `lonyx` + server `lonyx`), advertise `skill:<name>`
     * so clients that key prompts globally (Cursor) do not drop the collision.
     */
    const promptNameForSkill = (skillName: string): string =>
      registry.router.getConfig(skillName) ? `skill:${skillName}` : skillName;

    /** Resolve prompts/get name back to a skill (accepts bare or `skill:` form). */
    const skillNameFromPrompt = (promptName: string): string =>
      promptName.startsWith("skill:") ? promptName.slice("skill:".length) : promptName;

    server.setRequestHandler(ListResourcesRequestSchema, async () => {
      registry.skillRouter.reloadFromDisk();
      const resources: Array<{ uri: string; name: string; description?: string; mimeType?: string }> = [];
      for (const name of registry.skillRouter.listAll()) {
        if (!skillAllowed(name)) continue;
        let files: string[] = [];
        try {
          files = registry.skillRouter.listFiles(name);
        } catch {
          continue;
        }
        for (const f of files) {
          resources.push({
            uri: formatSkillUri(name, f),
            name: `${name}/${f}`,
            description: `Bundled file from skill "${name}"`,
            mimeType: f.toLowerCase().endsWith(".md") ? "text/markdown" : undefined,
          });
        }
      }
      return { resources };
    });

    server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      const uri = request.params.uri;
      const parsed = parseSkillUri(uri);
      if (!parsed) {
        throw new McpError(ErrorCode.InvalidParams, `Unsupported resource URI: ${uri}`);
      }
      registry.skillRouter.reloadFromDisk();
      if (!skillAllowed(parsed.name)) {
        throw new McpError(ErrorCode.InvalidParams, `Unknown or inaccessible skill resource: ${uri}`);
      }
      if (!parsed.relPath) {
        throw new McpError(ErrorCode.InvalidParams, `Resource URI must include a file path: ${uri}`);
      }
      try {
        const file = registry.skillRouter.readFile(parsed.name, parsed.relPath);
        if (file.text !== undefined) {
          return {
            contents: [{ uri, mimeType: file.mimeType, text: file.text }],
          };
        }
        return {
          contents: [
            {
              uri,
              mimeType: file.mimeType,
              blob: file.blob!.toString("base64"),
            },
          ],
        };
      } catch (err) {
        throw new McpError(ErrorCode.InvalidParams, redactor.text((err as Error).message));
      }
    });

    server.setRequestHandler(ListPromptsRequestSchema, async () => {
      registry.skillRouter.reloadFromDisk();
      const prompts = [];
      for (const name of registry.skillRouter.listAll()) {
        if (!skillAllowed(name)) continue;
        const cfg = registry.skillRouter.getConfig(name)!;
        prompts.push({
          name: promptNameForSkill(name),
          description: cfg.description || `Skill: ${name}`,
          arguments: promptArgumentsForList(cfg.prompt?.arguments),
        });
      }
      prompts.sort((a, b) => a.name.localeCompare(b.name));
      return { prompts };
    });

    server.setRequestHandler(GetPromptRequestSchema, async (request) => {
      const promptName = request.params.name;
      const name = skillNameFromPrompt(promptName);
      registry.skillRouter.reloadFromDisk();
      if (!skillAllowed(name)) {
        throw new McpError(ErrorCode.InvalidParams, `Unknown or inaccessible skill prompt: ${promptName}`);
      }
      try {
        const cfg = registry.skillRouter.getConfig(name)!;
        const body = registry.skillRouter.load(name, { maxBytes: 0 });
        if (cfg.sha256) {
          const actual = sha256Hex(body);
          if (actual !== cfg.sha256.toLowerCase()) {
            throw new Error(`Skill "${name}" body hash (${actual}) does not match pinned sha256 (${cfg.sha256})`);
          }
        }
        const skillCheck = registry.skillHashes.observe(name, body);
        const composed = await composePrompt({
          body,
          config: cfg,
          args: request.params.arguments,
          secrets,
        });
        redactor.add(composed.secretValues);
        let files: string[] = [];
        try {
          files = registry.skillRouter.listFiles(name);
        } catch {
          files = [];
        }
        const fileNote =
          files.length === 0
            ? ""
            : `\n\nBundled files:\n` +
              files.map((f) => `- ${formatSkillUri(name, f)}`).join("\n") +
              `\n(Use resources/read or read_skill_file to fetch.)`;
        return {
          description: cfg.description,
          messages: [
            {
              role: "user" as const,
              content: {
                type: "text" as const,
                text: redactor.text(
                  `${skillProvenance(name, cfg, skillCheck.changed)}# Skill: ${name}\n\n${composed.text}${fileNote}`
                ),
              },
            },
          ],
        };
      } catch (err) {
        throw new McpError(ErrorCode.InvalidParams, redactor.text((err as Error).message));
      }
    });

    // Auto-activate servers once the client finished initializing; skip anything that still needs credentials.
    server.oninitialized = () => {
      // Clients that re-initialize a dropped session (Cursor) skip prompts/list and
      // resources/list and keep their first snapshot; tell them to re-fetch. Delayed so the
      // client's standalone GET stream exists — notifications sent before it are dropped.
      setTimeout(() => {
        if (session.closed) return;
        server.sendPromptListChanged().catch(() => undefined);
        server.sendResourceListChanged().catch(() => undefined);
      }, 1500).unref();
      for (const name of registry.router.listAll()) {
        const cfg = registry.router.getConfig(name);
        if (!cfg || !cfg.autoActivate || !access.canUse(name, cfg)) continue;
        let runtime;
        try {
          runtime = access.prepare(name, cfg);
        } catch {
          continue;
        }
        session.manager.activate(name, cfg, runtime).catch((err) => {
          console.error(`${LOG_PREFIX} [${user.id}] auto-activate "${name}" failed: ${redactor.text((err as Error).message)}`);
        });
      }
    };

    return session;
  }

  // ── HTTP ──────────────────────────────────────────────────────────────────

  let httpServer: HttpServer;
  let draining = false;
  let pendingInitializations = 0;

  function normalizeHostHeader(h: string): string {
    const lower = h.trim().toLowerCase();
    return lower.replace(/:(80|443)$/, "");
  }

  /** DNS-rebinding protection: only answer requests addressed to us. */
  function hostAllowed(req: IncomingMessage): boolean {
    const addr = httpServer.address();
    if (!addr || typeof addr === "string") return false;
    const port = addr.port;
    const allowed = new Set([
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      `[::1]:${port}`,
      `${host}:${port}`,
      ...(opts.allowedHosts ?? []),
    ]);
    try {
      if (publicUrl) allowed.add(new URL(publicUrl).host);
    } catch {
      /* ignore */
    }
    const hostHeader = req.headers.host ? normalizeHostHeader(req.headers.host) : undefined;
    const allowedLower = new Set([...allowed].map(normalizeHostHeader));
    if (!hostHeader || !allowedLower.has(hostHeader)) return false;
    const origin = req.headers.origin;
    if (origin) {
      try {
        if (!allowedLower.has(normalizeHostHeader(new URL(origin).host))) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  const trustedProxies = new Set(opts.trustedProxies ?? []);
  const metrics = {
    httpRequests: 0,
    authFailed: 0,
    authRateLimited: 0,
    llmRequests: 0,
    llmErrors: 0,
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    metrics.httpRequests++;
    const reqId = (typeof req.headers["x-request-id"] === "string" && /^[\w-]{1,64}$/.test(req.headers["x-request-id"]))
      ? req.headers["x-request-id"]
      : randomUUID();
    res.setHeader("X-Request-Id", reqId);
    if (publicUrl.startsWith("https://")) {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    const qIdx = (req.url ?? "/").indexOf("?");
    const path = qIdx === -1 ? (req.url ?? "/") : (req.url ?? "/").slice(0, qIdx);
    const rawQuery = qIdx === -1 ? "" : (req.url ?? "/").slice(qIdx + 1);

    if (path === "/healthz") {
      res.writeHead(200, { "Content-Type": "text/plain" }).end("ok");
      return;
    }

    if (path === "/readyz") {
      const ready = !draining && sessions.size < maxSessions;
      res.writeHead(ready ? 200 : 503, { "Content-Type": "text/plain" }).end(ready ? "ok" : "unavailable");
      return;
    }

    if (path === "/metrics" && (req.method === "GET" || req.method === "HEAD")) {
      const user = tokens.verify(bearerToken(req.headers.authorization));
      if (!user || !user.admin) {
        return sendJson(res, user ? 403 : 401, { error: user ? "admin required" : "unauthorized" });
      }
      const body = [
        "# TYPE lazygate_sessions_active gauge",
        `lazygate_sessions_active ${sessions.size}`,
        "# TYPE lazygate_http_requests_total counter",
        `lazygate_http_requests_total ${metrics.httpRequests}`,
        "# TYPE lazygate_auth_failures_total counter",
        `lazygate_auth_failures_total ${metrics.authFailed}`,
        "# TYPE lazygate_auth_rate_limited_total counter",
        `lazygate_auth_rate_limited_total ${metrics.authRateLimited}`,
        "# TYPE lazygate_llm_requests_total counter",
        `lazygate_llm_requests_total ${metrics.llmRequests}`,
        "# TYPE lazygate_stdio_children_active gauge",
        `lazygate_stdio_children_active ${childBudget.active}`,
      ].join("\n") + "\n";
      res.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8", "Cache-Control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }

    if (!hostAllowed(req)) return sendJson(res, 403, { error: "host not allowed" });

    const isHttps = publicUrl.startsWith("https://");

    // Confirm Connect in this browser (GET renders POST form + CSRF cookie; POST sets bind cookie and redirects).
    if (path === "/oauth/start" && (req.method === "GET" || req.method === "HEAD")) {
      const q = new URLSearchParams(rawQuery);
      const state = q.get("state") ?? "";
      const pending = peekPendingAuth(state);
      if (!pending) {
        const html = oauthCallbackPage(false, "OAuth state is invalid or expired — start Connect again from the UI", `${publicUrl}/ui`);
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", ...OAUTH_PAGE_HEADERS });
        res.end(req.method === "HEAD" ? undefined : html);
        return;
      }
      const csrfToken = randomBytes(32).toString("base64url");
      const html = oauthStartPage({
        serverName: pending.serverName,
        owner: pending.owner,
        confirmUrl: `${publicUrl}/oauth/start`,
        state,
        csrfToken,
        uiUrl: `${publicUrl}/ui`,
      });
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Set-Cookie": oauthCsrfSetCookie(csrfToken, isHttps),
        ...OAUTH_PAGE_HEADERS,
      });
      res.end(req.method === "HEAD" ? undefined : html);
      return;
    }

    if (path === "/oauth/start" && req.method === "POST") {
      const secFetchSite = req.headers["sec-fetch-site"];
      if (typeof secFetchSite === "string" && secFetchSite !== "same-origin" && secFetchSite !== "none") {
        return sendJson(res, 403, { error: "cross-origin oauth confirmation rejected" });
      }
      const rawBody = await readRawBody(req, 8 * 1024);
      const form = new URLSearchParams(rawBody);
      const state = form.get("state") ?? "";
      const csrfForm = form.get("csrf") ?? "";
      const csrfCookie = parseCookies(req.headers.cookie)[OAUTH_CSRF_COOKIE];
      if (!safeCookieEqual(csrfForm, csrfCookie)) {
        const html = oauthCallbackPage(false, "Invalid confirmation token — open Connect again from the UI", `${publicUrl}/ui`);
        res.writeHead(403, {
          "Content-Type": "text/html; charset=utf-8",
          "Set-Cookie": oauthCsrfClearCookie(isHttps),
          ...OAUTH_PAGE_HEADERS,
        });
        res.end(html);
        return;
      }
      const pending = peekPendingAuth(state);
      if (!pending) {
        const html = oauthCallbackPage(false, "OAuth state is invalid or expired — start Connect again from the UI", `${publicUrl}/ui`);
        res.writeHead(400, {
          "Content-Type": "text/html; charset=utf-8",
          "Set-Cookie": oauthCsrfClearCookie(isHttps),
          ...OAUTH_PAGE_HEADERS,
        });
        res.end(html);
        return;
      }
      res.writeHead(303, {
        Location: pending.authorizationUrl,
        "Set-Cookie": [oauthBindSetCookie(pending.bindToken, isHttps), oauthCsrfClearCookie(isHttps)],
        ...OAUTH_PAGE_HEADERS,
      });
      res.end();
      return;
    }

    // OAuth redirect target — state + bind cookie must match (browser that confirmed Connect).
    if (path === "/oauth/callback" && (req.method === "GET" || req.method === "HEAD")) {
      const q = new URLSearchParams(rawQuery);
      const state = q.get("state") ?? "";
      const code = q.get("code");
      const err = q.get("error");
      const bindToken = parseCookies(req.headers.cookie)[OAUTH_BIND_COOKIE];
      let html: string;
      let ok = false;
      if (!code || err) {
        html = oauthCallbackPage(false, err ? `Provider error: ${err}` : "Missing authorization code", `${publicUrl}/ui`);
      } else {
        try {
          const { serverName, owner } = await finishRemoteAuthorization(state, code, bindToken);
          const asWho = owner ? ` as ${owner}` : " (shared)";
          html = oauthCallbackPage(
            true,
            `"${serverName}" is connected${asWho}. You can close this tab and activate the server.`,
            `${publicUrl}/ui`
          );
          ok = true;
        } catch (e) {
          html = oauthCallbackPage(false, (e as Error).message, `${publicUrl}/ui`);
        }
      }
      res.writeHead(ok ? 200 : 400, {
        "Content-Type": "text/html; charset=utf-8",
        ...OAUTH_PAGE_HEADERS,
        "Set-Cookie": oauthBindClearCookie(isHttps),
      });
      res.end(req.method === "HEAD" ? undefined : html);
      return;
    }

    if (path.startsWith("/v1/")) {
      if (!opts.llmGateway) return sendJson(res, 404, { error: "not found" });
      const ip = clientKey(req, trustedProxies);
      const wait = authLimiter.retryAfterSec(ip);
      if (wait > 0) {
        metrics.authRateLimited++;
        if (authLimiter.shouldAuditRateLimit(ip)) {
          audit.recordSecurity({ action: "auth.rate_limited", surface: "llm", ip, ok: false });
        }
        return sendJson(res, 429, { error: { message: "too many failed attempts", type: "authentication_error" } }, { "Retry-After": String(wait) });
      }
      const user = tokens.verify(bearerToken(req.headers.authorization));
      if (!user) {
        metrics.authFailed++;
        authLimiter.fail(ip);
        audit.recordSecurity({ action: "auth.failed", surface: "llm", ip, ok: false });
        return sendJson(res, 401, { error: { message: "unauthorized", type: "authentication_error" } }, { "WWW-Authenticate": 'Bearer realm="lazygate-llm"' });
      }
      metrics.llmRequests++;
      registry.router.reloadServersFromDisk();
      return handleLlmGatewayRequest(req, res, path, {
        config: opts.llmGateway,
        user,
        audit,
        responseOptimization: registry.router.getResponseOptimization(),
        tokenizer: opts.tokenizer,
      });
    }

    if (path !== "/mcp" && !isUiPath(path)) return sendJson(res, 404, { error: "not found" });

    if (isUiPath(path)) {
      return handleUi(
        {
          registry,
          tokens,
          secrets,
          vault: opts.vault,
          profiles,
          audit,
          startedAt,
          publicUrl,
          beginOAuth: (userId, name, cfg) => beginOAuth(userId, name, cfg),
          oauthConnected: (userId, name, cfg) => hasStoredToken(name, oauthOwner(userId, cfg)),
          clearOAuth: (userId, name, cfg, admin) => {
            const owner = oauthOwner(userId, cfg);
            if (owner !== undefined) return clearStoredToken(name, owner);
            // Shared (owner-less) token — only admins may delete it.
            if (!admin) return false;
            return clearStoredToken(name);
          },
          sessions: () =>
            [...sessions.values()].map((s) => ({
              id: s.id,
              user: s.user.id,
              createdAt: s.createdAt,
              lastSeen: s.lastSeen,
              servers: s.manager.listActive(),
            })),
          notifyPromptCatalogChanged,
          stdioCommandAllowlist: opts.stdioCommandAllowlist,
          allowStdio: process.env.LAZYGATE_GATEWAY_ALLOW_STDIO === "1" || stdioWrapper().length > 0,
          stdioWrapper: stdioWrapper(),
          onTokenRevoked: (tokenId) => {
            for (const s of [...sessions.values()]) {
              if (s.user.tokenId === tokenId) closeSession(s);
            }
          },
          closeSession: (sessionId) => {
            const s = sessions.get(sessionId);
            if (!s) return false;
            closeSession(s);
            return true;
          },
          trustedProxies,
          authLimiter,
        },
        req,
        res,
        path,
        new URLSearchParams(rawQuery)
      );
    }

    const ip = clientKey(req, trustedProxies);
    const wait = authLimiter.retryAfterSec(ip);
    if (wait > 0) {
      metrics.authRateLimited++;
      if (authLimiter.shouldAuditRateLimit(ip)) {
        audit.recordSecurity({ action: "auth.rate_limited", surface: "mcp", ip, ok: false });
      }
      return sendJson(res, 429, { error: "too many failed attempts" }, { "Retry-After": String(wait) });
    }
    const user = tokens.verify(bearerToken(req.headers.authorization));
    if (!user) {
      metrics.authFailed++;
      authLimiter.fail(ip);
      audit.recordSecurity({ action: "auth.failed", surface: "mcp", ip, ok: false });
      return sendJson(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": 'Bearer realm="lazygate"' });
    }

    let body: unknown;
    if (req.method === "POST") {
      try {
        body = await readBody(req);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          const e = rpcError(413, -32700, err.message);
          return sendJson(res, e.status, e.body);
        }
        const e = rpcError(400, -32700, (err as Error).message);
        return sendJson(res, e.status, e.body);
      }
    }

    if (process.env.LAZYGATE_DEBUG_RPC) {
      const msgs = Array.isArray(body) ? body : body ? [body] : [];
      const methods = msgs.map((m) => (m as { method?: string }).method ?? "(response)");
      console.error(`${LOG_PREFIX} rpc ${user.id} ${req.method} ${methods.join(",") || "-"}`);
    }

    // Stored credentials (web UI) first, then whatever this request sent on top.
    const creds = mergeCreds(opts.vault?.get(user.id) ?? new Map(), extractUserCreds(req.headers, registry.router.listAll()));
    const sid = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(sid) ? sid[0] : sid;

    if (sessionId) {
      const session = sessions.get(sessionId);
      // A session id is not a credential: bind to both user.id and tokenId so a
      // lower-privilege token cannot hijack an admin/high-group token's session.
      if (!session || session.user.id !== user.id || session.user.tokenId !== user.tokenId) {
        audit.recordSecurity({
          user: user.id,
          action: session ? "session.mismatch" : "session.unknown",
          surface: "mcp",
          ip,
          ok: false,
          // The id is not a credential, but keep only a prefix in the log anyway.
          session: sessionId.slice(0, 8),
        });
        const e = rpcError(404, -32001, "Session not found");
        return sendJson(res, e.status, e.body);
      }
      session.user = user;
      session.lastSeen = Date.now();
      session.creds = creds;
      session.redactor.add(Array.from(creds.values()).flatMap((f) => Object.values(f)));
      return session.requestCreds.run(creds, () => session.transport.handleRequest(req, res, body));
    }

    if (req.method === "POST" && isInitializeRequest(body)) {
      const mine = [...sessions.values()].filter((s) => s.user.id === user.id).length;
      if (sessions.size + pendingInitializations >= maxSessions || mine >= maxPerUser) {
        const e = rpcError(503, -32002, "Too many sessions");
        return sendJson(res, e.status, e.body);
      }
      pendingInitializations++;
      let session: Session | undefined;
      try {
        session = createSession(user, creds);
        session.redactor.add(Array.from(creds.values()).flatMap((f) => Object.values(f)));
        await session.server.connect(session.transport);
        const r = await session.transport.handleRequest(req, res, body);
        if (!session.id) closeSession(session);
        else {
          audit.recordSecurity({
            user: user.id,
            action: "session.create",
            surface: "mcp",
            ip,
            ok: true,
            target: user.tokenId,
          });
        }
        return r;
      } catch (err) {
        if (session) closeSession(session);
        throw err;
      } finally {
        pendingInitializations--;
      }
    }

    const e = rpcError(400, -32000, "Missing Mcp-Session-Id (send an initialize request first)");
    return sendJson(res, e.status, e.body);
  }

  httpServer = createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(`${LOG_PREFIX} request failed: ${(err as Error).message}`);
      const e = rpcError(500, -32603, "Internal error");
      sendJson(res, e.status, e.body);
    });
  });
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;
  httpServer.requestTimeout = 30_000;
  httpServer.maxConnections = 1024;
  httpServer.on("clientError", (err, socket) => {
    if ((err as NodeJS.ErrnoException).code === "ECONNRESET" || !socket.writable) return;
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    httpServer.once("error", rejectListen);
    httpServer.listen(opts.port ?? 8787, host, () => resolveListen());
  });

  const sweep = setInterval(() => {
    const cutoff = Date.now() - idleMs;
    for (const s of [...sessions.values()]) {
      if (s.lastSeen < cutoff) {
        console.error(`${LOG_PREFIX} closing idle session for ${s.user.id}`);
        void s.transport.close().catch(() => undefined).finally(() => closeSession(s));
      }
    }
  }, Math.min(60_000, Math.max(1_000, idleMs / 2)));
  sweep.unref();

  const port = (httpServer.address() as AddressInfo).port;
  const shownHost = host.includes(":") ? `[${host}]` : host;
  if (!publicUrl) {
    const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
    publicUrl = `http://${loopback ? "127.0.0.1" : shownHost}:${port}`;
  }
  {
    const servers: Record<string, ServerConfig> = {};
    for (const name of registry.router.listAll()) {
      const cfg = registry.router.getConfig(name);
      if (cfg) servers[name] = cfg;
    }
    const skills: Record<string, SkillConfig> = {};
    for (const name of registry.skillRouter.listAll()) {
      const cfg = registry.skillRouter.getConfig(name);
      if (cfg) skills[name] = cfg;
    }
    const userCount = new Set(tokens.list().map((t) => t.user)).size;
    for (const w of gatewayStartupWarnings({ servers, skills, userCount })) console.error(`${LOG_PREFIX} ${w}`);
  }
  return {
    url: `http://${shownHost}:${port}/mcp`,
    llmUrl: opts.llmGateway ? `${publicUrl}/v1` : undefined,
    port,
    publicUrl,
    sessionCount: () => sessions.size,
    close: async () => {
      draining = true;
      clearInterval(sweep);
      for (const s of [...sessions.values()]) closeSession(s);
      // Sessions are already closed above, so open streams end; drop remaining sockets now
      // (matches main). A 5 s graceful wait made every close() exceed the test hook timeout.
      await new Promise<void>((r) => {
        httpServer.close(() => r());
        httpServer.closeAllConnections?.();
      });
    },
  };
}
