// src/gateway/ui-api.ts
// Web UI backend: static assets under /ui and a small JSON API under /ui/api.
//
// Auth is the same bearer token as the MCP endpoint, sent in an Authorization header by the page's
// script (no cookies, so no CSRF). Everyone can manage their own stored credentials and see their own
// audit entries; tokens, secrets, sessions and server settings need an admin token.

import type { IncomingMessage, ServerResponse } from "http";
import {
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
  chmodSync,
  mkdirSync,
  rmSync,
} from "fs";
import { dirname, isAbsolute, join, relative, resolve } from "path";
import { randomBytes } from "crypto";
import { parseServersConfig, parseSkillsConfig } from "../config.js";
import { effectiveAuthScope, sharedScopeMultiGroup, type ServerConfig } from "../router.js";
import type { Registry } from "../registry.js";
import { isStdioCommandAllowed, parseStdioCommandAllowlist } from "../stdio-policy.js";
import { CredentialResolver, SecretStore, canAccess, credHeaderName, secretEnvName } from "./credentials.js";
import { TokenStore, bearerToken, parseDuration, type UserIdentity } from "./tokens.js";
import { UserVault } from "./vault.js";
import { UserProfileStore } from "./profile.js";
import { AuditLog, summarizeUsage } from "./audit.js";
import { readBody, sendJson } from "./http-util.js";
import { AuthFailureLimiter, clientKey } from "./rate-limit.js";
import { UI_HTML, UI_JS, UI_CSS } from "./ui-assets.js";
import { warmSharedToolIndex } from "./tool-index-warm.js";
import { renameStoredServer } from "../oauth.js";

/**
 * Stdio commands the UI may set (`LAZYGATE_STDIO_ALLOWLIST` / `LAZYGATE_ALLOWED_COMMANDS`).
 * When unset/empty, the UI cannot set or change `command`/`args` (edit servers.json on the host).
 */
export function allowedCommands(env: NodeJS.ProcessEnv = process.env): string[] | null {
  return parseStdioCommandAllowlist(env) ?? null;
}

export function isCommandAllowed(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const list = parseStdioCommandAllowlist(env);
  if (!list) return false; // UI: unset = CLI-only (activation policy differs — see stdio-policy.ts)
  return isStdioCommandAllowed(command, list);
}

/**
 * Env keys that change how a launched program loads code or resolves binaries. Setting any of
 * these from the UI would turn an allowlisted command into arbitrary code execution.
 */
const CODE_LOADING_ENV = /^(NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|LD_.*|DYLD_.*|PYTHON.*|PERL5.*|RUBYOPT|RUBYLIB|BASH_ENV|ENV|PATH|IFS|PS4|PROMPT_COMMAND|GIT_SSH.*|GIT_EXEC_PATH|NPM_CONFIG_.*|NPM_TOKEN|CLASSPATH|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|GCONV_PATH|PYTHONSTARTUP)$/i;

/** Reject UI env edits that load code. Always enforced regardless of stdio allowlist. */
function assertUiEnvSafe(env: Record<string, string> | undefined): void {
  if (!env) return;
  const bad = Object.keys(env).filter((k) => CODE_LOADING_ENV.test(k));
  if (bad.length) {
    throw new HttpError(403, `Env var(s) ${bad.join(", ")} can load code into a child process and cannot be set from the UI`);
  }
}

function assertUiCommand(command: string): void {
  if (isCommandAllowed(command)) return;
  const list = allowedCommands();
  if (!list) {
    throw new HttpError(
      403,
      "Setting stdio command via the UI is disabled. Set LAZYGATE_ALLOWED_COMMANDS (or LAZYGATE_STDIO_ALLOWLIST) or edit servers.json on the host."
    );
  }
  throw new HttpError(403, `Command "${command}" is not on the gateway allowlist`);
}

export interface SessionInfo {
  id: string;
  user: string;
  createdAt: number;
  lastSeen: number;
  servers: string[];
}

export interface UiContext {
  registry: Registry;
  tokens: TokenStore;
  secrets: SecretStore;
  vault?: UserVault;
  profiles: UserProfileStore;
  audit: AuditLog;
  startedAt: number;
  publicUrl: string;
  /** Start an OAuth authorization; returns the URL to send the user to. */
  beginOAuth(userId: string, name: string, cfg: ServerConfig): Promise<string>;
  oauthConnected(userId: string, name: string, cfg: ServerConfig): boolean;
  clearOAuth(userId: string, name: string, cfg: ServerConfig, admin: boolean): boolean;
  sessions(): SessionInfo[];
  /** Notify MCP clients that skill prompts/resources changed (scoped to `userId` on personal installs). */
  notifyPromptCatalogChanged?: (userId?: string) => void;
  /** Passed through to admin tool-index warm (stdio allowlist & isolation). */
  stdioCommandAllowlist?: readonly string[];
  allowStdio?: boolean;
  stdioWrapper?: readonly string[];
  /** Called when a PAT is revoked so active sessions for that token can be closed. */
  onTokenRevoked?: (tokenId: string) => void;
  /** Admin action: terminate a live MCP session by ID. */
  closeSession?: (sessionId: string) => boolean;
  /** Trusted reverse-proxy IPs for X-Forwarded-For extraction. */
  trustedProxies?: ReadonlySet<string>;
  /** Shared failed-auth limiter (per client IP). */
  authLimiter?: AuthFailureLimiter;
}

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; " +
    "connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const MAX_UI_BODY = 256 * 1024;
const MAX_SKILL_BODY = 200 * 1024;
const TEMPLATE_CRED = /\$\{cred:([^}]+)\}/g;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

/** `${cred:x}` field names a server asks users for. */
function userFields(cfg: ServerConfig): string[] {
  const out = new Set<string>();
  for (const group of [cfg.auth?.env, cfg.auth?.headers]) {
    for (const v of Object.values(group ?? {})) for (const m of v.matchAll(TEMPLATE_CRED)) out.add(m[1].toLowerCase());
  }
  return [...out];
}

const asObject = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new HttpError(400, "Expected a JSON object");
  return v as Record<string, unknown>;
};

const asString = (v: unknown, what: string, max = 8192): string => {
  if (typeof v !== "string" || !v.length) throw new HttpError(400, `${what} is required`);
  if (v.length > max) throw new HttpError(400, `${what} is too long`);
  return v;
};

function stringMap(v: unknown, what: string): Record<string, string> | undefined {
  if (v === undefined || v === null) return undefined;
  const o = asObject(v);
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(o)) {
    if (typeof val !== "string") throw new HttpError(400, `${what}.${k} must be a string`);
    out[k] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

export function isUiPath(path: string): boolean {
  return path === "/ui" || path.startsWith("/ui/");
}

let rebuildInFlight: Promise<unknown> | undefined;

export async function handleUi(
  ctx: UiContext,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  query: URLSearchParams
): Promise<void> {
  const headers = SECURITY_HEADERS;

  if (req.method === "GET" || req.method === "HEAD") {
    const asset =
      path === "/ui" || path === "/ui/"
        ? ([UI_HTML, "text/html; charset=utf-8"] as const)
        : path === "/ui/app.js"
          ? ([UI_JS, "text/javascript; charset=utf-8"] as const)
          : path === "/ui/app.css"
            ? ([UI_CSS, "text/css; charset=utf-8"] as const)
            : null;
    if (asset) {
      res.writeHead(200, { "Content-Type": asset[1], ...headers });
      res.end(req.method === "HEAD" ? undefined : asset[0]);
      return;
    }
  }

  if (!path.startsWith("/ui/api/")) return sendJson(res, 404, { error: "not found" }, headers);

  const ip = clientKey(req, ctx.trustedProxies);
  const wait = ctx.authLimiter?.retryAfterSec(ip) ?? 0;
  if (wait > 0) {
    if (ctx.authLimiter?.shouldAuditRateLimit(ip)) {
      ctx.audit.recordSecurity({ action: "auth.rate_limited", surface: "ui", ip, ok: false });
    }
    return sendJson(res, 429, { error: "too many failed attempts" }, { ...headers, "Retry-After": String(wait) });
  }
  const user = ctx.tokens.verify(bearerToken(req.headers.authorization));
  if (!user) {
    ctx.authLimiter?.fail(ip);
    ctx.audit.recordSecurity({ action: "auth.failed", surface: "ui", ip, ok: false, target: path.slice(0, 120) });
    return sendJson(res, 401, { error: "unauthorized" }, { ...headers, "WWW-Authenticate": 'Bearer realm="lazygate"' });
  }

  try {
    let body: unknown;
    if (req.method !== "GET" && req.method !== "DELETE" && req.method !== "HEAD") {
      try {
        body = await readBody(req, MAX_UI_BODY);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
    }
    let seg: string[];
    try {
      seg = path.slice("/ui/api/".length).split("/").map(decodeURIComponent);
    } catch {
      throw new HttpError(400, "Malformed request path");
    }
    const result = await route(ctx, user, req.method ?? "GET", seg, query, body);
    if (result === undefined) {
      res.writeHead(204, headers).end();
      return;
    }
    sendJson(res, 200, result, headers);
  } catch (err) {
    if (err instanceof HttpError) {
      if (err.status === 403) {
        ctx.audit.recordSecurity({
          user: user.id,
          action: "auth.denied",
          surface: "ui",
          ip,
          ok: false,
          target: `${req.method ?? "GET"} ${path.slice(0, 120)}`,
          error: err.message.slice(0, 200),
        });
      }
      return sendJson(res, err.status, { error: err.message }, headers);
    }
    console.error(`[lazygate] ui request failed: ${(err as Error).message}`);
    sendJson(res, 500, { error: "internal error" }, headers);
  }
}

function requireAdmin(user: UserIdentity): void {
  if (!user.admin) throw new HttpError(403, "This needs an admin token (lazygate token create --admin)");
}

async function route(
  ctx: UiContext,
  user: UserIdentity,
  method: string,
  seg: string[],
  query: URLSearchParams,
  body: unknown
): Promise<unknown> {
  const [area, a, b] = seg;
  const { registry } = ctx;

  // ── Anyone with a token ────────────────────────────────────────────────
  if (area === "me" && method === "GET" && seg.length === 1) {
    return { user: user.id, groups: user.groups, admin: user.admin, vault: Boolean(ctx.vault), configPath: user.admin ? registry.configPath : undefined };
  }

  if (area === "connections") return connections(ctx, user, method, seg, body);

  if (area === "audit" && method === "GET") {
    const limit = Math.min(500, Math.max(1, Number(query.get("limit") ?? 100) || 100));
    return { events: ctx.audit.tail(limit, user.admin && query.get("all") === "1" ? undefined : user.id) };
  }

  if (area === "dashboard" && method === "GET" && seg.length === 1) {
    const limit = Math.min(500, Math.max(1, Number(query.get("limit") ?? 500) || 500));
    const scopeAll = Boolean(user.admin && query.get("all") === "1");
    const events = ctx.audit.tail(limit, scopeAll ? undefined : user.id);
    return {
      scope: scopeAll ? "all" : "self",
      liveSessions: scopeAll ? ctx.sessions().length : ctx.sessions().filter((s) => s.user === user.id).length,
      usage: summarizeUsage(events),
    };
  }

  // Marketplace catalog — every signed-in user can browse what they can use.
  if (area === "catalog") {
    if (method === "GET" && a === "servers" && seg.length === 2) return catalogServers(ctx, user);
    if (method === "GET" && a === "skills" && seg.length === 2) return catalogSkills(ctx, user);
  }

  // Per-user install list (opt-in from the shared catalog).
  if (area === "profile") {
    if (a === "servers" && b && seg.length === 3) {
      if (method === "POST") return installServer(ctx, user, b);
      if (method === "DELETE") return uninstallServer(ctx, user, b);
    }
    if (a === "skills" && b && seg.length === 3) {
      if (method === "POST") return installSkill(ctx, user, b);
      if (method === "DELETE") return uninstallSkill(ctx, user, b);
    }
  }

  // ── Admin only ─────────────────────────────────────────────────────────
  requireAdmin(user);

  if (area === "status" && method === "GET") {
    return {
      uptimeSec: Math.round((Date.now() - ctx.startedAt) / 1000),
      sessions: ctx.sessions(),
      servers: registry.router.listAll().length,
      skills: registry.skillRouter.listAll().length,
      tokens: ctx.tokens.count(),
      secrets: ctx.secrets.list().length,
    };
  }

  // Pre-warm shared ToolIndex for shared-scope servers only (never user-cred tool lists).
  if (area === "tool-index" && a === "rebuild" && method === "POST" && seg.length === 2) {
    if (rebuildInFlight) throw new HttpError(409, "Tool index rebuild already in progress");
    const run = warmSharedToolIndex({
      registry,
      secrets: ctx.secrets,
      stdioCommandAllowlist: ctx.stdioCommandAllowlist,
      allowStdio: ctx.allowStdio,
      stdioWrapper: ctx.stdioWrapper,
    });
    rebuildInFlight = run;
    try {
      const warm = await run;
      ctx.audit.recordAdmin({
        user: user.id,
        action: "tool-index.rebuild",
        after: {
          indexed: warm.indexed.length,
          skipped: warm.skipped.length,
          failed: warm.failed.length,
        },
      });
      return warm;
    } finally {
      rebuildInFlight = undefined;
    }
  }

  if (area === "sessions" && method === "DELETE" && seg.length === 2 && a) {
    if (!ctx.closeSession?.(a)) throw new HttpError(404, "No such session");
    ctx.audit.recordAdmin({ user: user.id, action: "session.terminate", target: a.slice(0, 8) });
    return { ok: true };
  }

  if (area === "tokens") {
    if (method === "GET" && seg.length === 1) return { tokens: ctx.tokens.list() };
    if (method === "POST" && seg.length === 1) {
      const o = asObject(body);
      const name = asString(o.user, "user", 64);
      if (!NAME.test(name)) throw new HttpError(400, "user may contain letters, digits, '.', '_' and '-'");
      const groups = Array.isArray(o.groups) ? o.groups.map((g) => String(g).trim()).filter(Boolean) : [];
      let expiresInMs: number | undefined;
      if (typeof o.expires === "string" && o.expires.trim()) {
        try {
          expiresInMs = parseDuration(o.expires);
        } catch (e) {
          throw new HttpError(400, (e as Error).message);
        }
      }
      const label = typeof o.label === "string" && o.label.trim() ? o.label.trim().slice(0, 100) : undefined;
      const admin = o.admin === true;
      const created = ctx.tokens.create({ user: name, groups, expiresInMs, label, admin });
      ctx.audit.recordAdmin({
        user: user.id,
        action: "token.create",
        target: created.id,
        after: { user: name, groups, admin, label: label ?? null, expires: Boolean(expiresInMs) },
      });
      return created;
    }
    if (method === "DELETE" && a) {
      if (a === user.tokenId) throw new HttpError(409, "You can't revoke the token you're signed in with");
      const prior = ctx.tokens.list().find((t) => t.id === a);
      if (!ctx.tokens.revoke(a)) throw new HttpError(404, "No such token");
      ctx.onTokenRevoked?.(a);
      ctx.audit.recordAdmin({
        user: user.id,
        action: "token.revoke",
        target: a,
        before: prior ? { user: prior.user, groups: prior.groups, admin: prior.admin, label: prior.label ?? null } : { id: a },
      });
      return undefined;
    }
  }

  if (area === "secrets") {
    if (method === "GET" && seg.length === 1) {
      registry.router.reloadServersFromDisk();
      const stored = ctx.secrets.list();
      const storedSet = new Set(stored);
      const required: Array<{ path: string; servers: string[]; stored: boolean }> = [];
      const byPath = new Map<string, string[]>();
      for (const name of registry.router.listAll()) {
        const cfg = registry.router.getConfig(name) as ServerConfig;
        for (const ref of secretRefsFor(name, cfg, storedSet)) {
          const list = byPath.get(ref.path) ?? [];
          list.push(name);
          byPath.set(ref.path, list);
        }
      }
      for (const [path, servers] of [...byPath.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        required.push({ path, servers, stored: storedSet.has(path) });
      }
      return { secrets: stored, required };
    }
    if (method === "PUT" && seg.length === 1) {
      const o = asObject(body);
      const name = asString(o.path, "path", 200);
      if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name)) throw new HttpError(400, "Invalid secret path");
      const existed = ctx.secrets.list().includes(name);
      ctx.secrets.set(name, asString(o.value, "value"));
      ctx.audit.recordAdmin({
        user: user.id,
        action: "secret.set",
        target: name,
        before: { stored: existed },
        after: { stored: true },
      });
      return { stored: name, env: secretEnvName(name) };
    }
    if (method === "DELETE" && seg.length === 1) {
      const name = asString(query.get("path") ?? "", "path", 200);
      if (!ctx.secrets.delete(name)) throw new HttpError(404, "No such secret");
      ctx.audit.recordAdmin({
        user: user.id,
        action: "secret.delete",
        target: name,
        before: { stored: true },
        after: { stored: false },
      });
      return undefined;
    }
  }

  if (area === "servers") {
    if (method === "GET" && seg.length === 1) {
      registry.router.reloadServersFromDisk();
      const storedSet = new Set(ctx.secrets.list());
      const allow = allowedCommands();
      return {
        editable: true,
        /** null when UI cannot set stdio command/args; otherwise the allowlist. */
        commandAllowlist: allow,
        servers: registry.router.listAll().map((name) =>
          describeServer(name, registry.router.getConfig(name) as ServerConfig, storedSet)
        ),
      };
    }
    if (method === "POST" && seg.length === 1) return createServer(ctx, user, asObject(body));
    if (method === "PATCH" && a && seg.length === 2) return patchServer(ctx, user, a, asObject(body));
    if (method === "DELETE" && a && seg.length === 2) return deleteServer(ctx, user, a);
  }

  if (area === "skills") {
    if (method === "GET" && seg.length === 1) return listSkillsAdmin(ctx);
    if (method === "GET" && a && seg.length === 2) return getSkillAdmin(ctx, a);
    if (method === "POST" && seg.length === 1) return createSkill(ctx, user, asObject(body));
    if (method === "PUT" && a && seg.length === 2) return updateSkill(ctx, user, a, asObject(body));
    if (method === "DELETE" && a && seg.length === 2) return deleteSkill(ctx, user, a);
    // Accept the skill's current body as the new baseline after an admin reviewed the change.
    if (method === "POST" && a && b === "ack-hash" && seg.length === 3) {
      ctx.registry.skillRouter.reloadFromDisk();
      if (!ctx.registry.skillRouter.getConfig(a)) throw new HttpError(404, "No such skill");
      let body: string;
      try {
        body = ctx.registry.skillRouter.load(a, { maxBytes: 0 });
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      ctx.registry.skillHashes.acknowledge(a, body);
      ctx.audit.recordAdmin({ user: user.id, action: "skill.ack-hash", target: a });
      return { acknowledged: true, name: a };
    }
  }

  throw new HttpError(404, "not found");
}

const TEMPLATE_SECRET = /\$\{secret:([^}]+)\}/g;
const TEMPLATE_CRED_ANY = /\$\{cred:([^}]+)\}/g;

/** Secret store paths a server’s auth templates need (values never included). */
function secretRefsFor(name: string, c: ServerConfig, stored: Set<string>): Array<{ path: string; stored: boolean }> {
  const paths = new Set<string>();
  const scope = effectiveAuthScope(c);
  for (const group of [c.auth?.env, c.auth?.headers]) {
    for (const v of Object.values(group ?? {})) {
      for (const m of v.matchAll(TEMPLATE_SECRET)) paths.add(m[1]);
      // Server-scope `${cred:field}` is satisfied by secret `<server>/<field>`.
      if (scope === "server" || c.auth?.fallback === "server") {
        for (const m of v.matchAll(TEMPLATE_CRED_ANY)) paths.add(`${name}/${m[1].toLowerCase()}`);
      }
    }
  }
  return [...paths].sort().map((path) => ({ path, stored: stored.has(path) }));
}

function describeServer(name: string, c: ServerConfig, secretPaths?: Set<string>) {
  const stored = secretPaths ?? new Set<string>();
  const scope = effectiveAuthScope(c);
  return {
    name,
    description: c.description,
    keywords: c.keywords ?? [],
    transport: c.url ? "http" : "stdio",
    target: c.url ?? [c.command, ...(c.args ?? [])].join(" "),
    ...(c.url ? {} : { command: c.command ?? "", args: c.args ?? [] }),
    oauth: Boolean(c.oauth),
    autoActivate: Boolean(c.autoActivate),
    disabled: Boolean(c.disabled),
    local: Boolean(c.local),
    groups: c.groups ?? [],
    toolChain: c.toolChain === true ? "all" : Array.isArray(c.toolChain) ? c.toolChain : "off",
    sharedScopeMultiGroup: sharedScopeMultiGroup(c),
    secretRefs: secretRefsFor(name, c, stored),
    auth: c.auth
      ? {
          scope: c.auth.scope ?? scope,
          fallback: c.auth.fallback === "server",
          // Templates only (`${cred:…}` / `${secret:…}`) — they hold no values.
          env: c.auth.env ?? {},
          headers: c.auth.headers ?? {},
        }
      : null,
  };
}

/** Browseable MCP catalog for the signed-in user (group-filtered; install is separate). */
function catalogServers(ctx: UiContext, user: UserIdentity): unknown {
  const { registry, vault, profiles } = ctx;
  const stored = vault?.list(user.id) ?? {};
  registry.router.reloadServersFromDisk();
  const secretPaths = user.admin ? new Set(ctx.secrets.list()) : null;
  const servers = [];
  for (const name of registry.router.listAll()) {
    const cfg = registry.router.getConfig(name) as ServerConfig;
    if (!canAccess(cfg, user)) continue;
    // local: true needs the user's machine — hide from remote users (admins see it labelled).
    if (cfg.local && !user.admin) continue;
    if (cfg.disabled && !user.admin) continue;
    const scope = effectiveAuthScope(cfg);
    const fields = scope === "user" ? userFields(cfg) : [];
    const oauth = isOauthServer(cfg) && (scope === "user" || user.admin);
    const fieldStored = (stored[name] ?? []).length;
    const needsCreds = fields.length > 0 || oauth;
    const connected =
      (!fields.length || (fields.length > 0 && fieldStored >= fields.length)) &&
      (!oauth || ctx.oauthConnected(user.id, name, cfg));
    const refs = secretPaths ? secretRefsFor(name, cfg, secretPaths) : [];
    servers.push({
      name,
      description: cfg.description,
      keywords: cfg.keywords ?? [],
      transport: cfg.url ? "http" : "stdio",
      // command/args/URL can embed keys — admins only
      ...(user.admin
        ? { target: cfg.url ?? [cfg.command, ...(cfg.args ?? [])].join(" ") }
        : {}),
      autoActivate: Boolean(cfg.autoActivate),
      disabled: Boolean(cfg.disabled),
      local: Boolean(cfg.local),
      oauth,
      sharedScopeMultiGroup: sharedScopeMultiGroup(cfg),
      needsCredentials: needsCreds,
      connected: needsCreds ? connected : true,
      installed: profiles.isServerInstalled(user.id, name),
      secretRefs: refs,
      missingSecrets: refs.filter((r) => !r.stored).length,
      fields: fields.map((f) => ({
        name: f,
        stored: (stored[name] ?? []).includes(f),
      })),
    });
  }
  return { servers };
}

/** Browseable skills catalog (same registry the broker uses). */
function catalogSkills(ctx: UiContext, user: UserIdentity): unknown {
  const skills = ctx.registry.skillRouter;
  skills.reloadFromDisk();
  const configured = existsSync(ctx.registry.skillsConfigPath);
  return {
    configured,
    skills: skills.listAll().flatMap((name) => {
      const c = skills.getConfig(name)!;
      if (!canAccess(c, user)) return [];
      if (c.disabled && !user.admin) return [];
      const instructionsPath = c.path.replace(/SKILL\.md$/, "INSTRUCTIONS.md");
      const available = existsSync(instructionsPath) || existsSync(c.path);
      let changed = false;
      try {
        changed = ctx.registry.skillHashes.peek(name, skills.load(name, { maxBytes: 0 })).changed;
      } catch {
        /* unreadable skill: not "changed" */
      }
      return [
        {
          name,
          description: c.description,
          keywords: c.keywords ?? [],
          ...(user.admin ? { path: c.path } : {}),
          plugin: c.plugin ?? null,
          migratedFrom: c.migratedFrom ?? null,
          available,
          /** Body hash differs from the first one seen (review before trusting). */
          changed,
          disabled: Boolean(c.disabled),
          groups: c.groups ?? [],
          installed: ctx.profiles.isSkillInstalled(user.id, name),
          managed: isManagedSkillPath(ctx, c.path),
        },
      ];
    }),
  };
}

function installServer(ctx: UiContext, user: UserIdentity, name: string): unknown {
  ctx.registry.router.reloadServersFromDisk();
  const cfg = ctx.registry.router.getConfig(name);
  if (!cfg || cfg.disabled || !canAccess(cfg, user)) throw new HttpError(404, "No such server");
  if (cfg.local) {
    throw new HttpError(400, `Server "${name}" is local-only and cannot be used through the gateway`);
  }
  ctx.profiles.installServer(user.id, name);
  return { installed: true, name };
}

function uninstallServer(ctx: UiContext, user: UserIdentity, name: string): unknown {
  ctx.profiles.uninstallServer(user.id, name);
  return undefined;
}

function installSkill(ctx: UiContext, user: UserIdentity, name: string): unknown {
  ctx.registry.skillRouter.reloadFromDisk();
  const cfg = ctx.registry.skillRouter.getConfig(name);
  if (!cfg || cfg.disabled || !canAccess(cfg, user)) throw new HttpError(404, "No such skill");
  ctx.profiles.installSkill(user.id, name);
  ctx.notifyPromptCatalogChanged?.(user.id);
  return { installed: true, name };
}

function uninstallSkill(ctx: UiContext, user: UserIdentity, name: string): unknown {
  ctx.profiles.uninstallSkill(user.id, name);
  ctx.notifyPromptCatalogChanged?.(user.id);
  return undefined;
}

interface ServersFile {
  servers: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

function readServersFile(path: string): ServersFile {
  if (!existsSync(path)) return { servers: {} };
  try {
    const file = JSON.parse(readFileSync(path, "utf-8")) as Partial<ServersFile>;
    return {
      ...file,
      servers: file.servers && typeof file.servers === "object" ? file.servers : {},
    };
  } catch (e) {
    throw new HttpError(500, `Could not read servers.json: ${(e as Error).message}`);
  }
}

function writeServersFile(path: string, file: ServersFile): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
  if (existsSync(path)) {
    const bak = `${path}.bak-ui`;
    writeFileSync(bak, readFileSync(path), { mode: 0o600 });
    chmodSync(bak, 0o600);
  }
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(file, null, 2) + "\n", { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

function readSkillsFile(path: string): { skills: Record<string, Record<string, unknown>> } {
  if (!existsSync(path)) return { skills: {} };
  try {
    const file = JSON.parse(readFileSync(path, "utf-8")) as { skills?: Record<string, Record<string, unknown>> };
    return { skills: file.skills && typeof file.skills === "object" ? file.skills : {} };
  } catch (e) {
    throw new HttpError(500, `Could not read skills.json: ${(e as Error).message}`);
  }
}

function writeSkillsFile(path: string, file: { skills: Record<string, Record<string, unknown>> }): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
  if (existsSync(path)) {
    const bak = `${path}.bak-ui`;
    writeFileSync(bak, readFileSync(path), { mode: 0o600 });
    chmodSync(bak, 0o600);
  }
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(file, null, 2) + "\n", { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

function managedSkillsRoot(ctx: UiContext): string {
  return resolve(ctx.registry.configDir, "managed-skills");
}

function isManagedSkillPath(ctx: UiContext, skillPath: string): boolean {
  // Trailing slash so `managed-skills-evil/...` cannot match `managed-skills`.
  const root = managedSkillsRoot(ctx).replace(/\/?$/, "/");
  const resolved = resolve(skillPath);
  return resolved.startsWith(root);
}

/**
 * Directory owned by one managed skill (`managed-skills/<name>/`).
 * Never returns the managed root itself or a parent that could hold other skills.
 */
function managedSkillOwnDir(ctx: UiContext, skillPath: string): string | undefined {
  const root = resolve(managedSkillsRoot(ctx));
  const resolved = resolve(skillPath);
  const rel = relative(root, resolved);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  const name = rel.split(/[/\\]/)[0];
  if (!name || name === "." || name === "..") return undefined;
  return join(root, name);
}

function writeManagedSkillFiles(skillDir: string, name: string, description: string, body: string): string {
  mkdirSync(skillDir, { recursive: true, mode: 0o700 });
  const desc = description.replace(/\r?\n/g, " ").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const skillMd =
    `---\nname: ${name}\ndescription: "${desc}"\n---\n\n` +
    `<!-- lazygate: full instructions in INSTRUCTIONS.md -->\n`;
  const skillPath = join(skillDir, "SKILL.md");
  writeFileSync(skillPath, skillMd, { mode: 0o600 });
  writeFileSync(join(skillDir, "INSTRUCTIONS.md"), body, { mode: 0o600 });
  return skillPath;
}

function readSkillBody(skillPath: string): string {
  const instructionsPath = skillPath.replace(/SKILL\.md$/, "INSTRUCTIONS.md");
  if (existsSync(instructionsPath)) return readFileSync(instructionsPath, "utf-8");
  if (!existsSync(skillPath)) return "";
  const raw = readFileSync(skillPath, "utf-8");
  const m = raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n([\s\S]*)$/);
  return m ? m[1].trimStart() : raw;
}

function stringList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x).trim()).filter(Boolean);
}

function createServer(ctx: UiContext, user: UserIdentity, body: Record<string, unknown>): unknown {
  const name = asString(body.name, "name", 64);
  if (!NAME.test(name)) throw new HttpError(400, "name may contain letters, digits, '.', '_' and '-'");
  const path = ctx.registry.configPath;
  const file = readServersFile(path);
  if (file.servers[name]) throw new HttpError(409, `Server "${name}" already exists`);

  const entry: Record<string, unknown> = {
    description: typeof body.description === "string" ? body.description : "",
    keywords: stringList(body.keywords),
    autoActivate: body.autoActivate === true,
  };
  if (body.toolChain === "all" || body.toolChain === true) entry.toolChain = true;
  else if (Array.isArray(body.toolChain) && stringList(body.toolChain).length) entry.toolChain = stringList(body.toolChain);
  if (typeof body.url === "string" && body.url.trim()) {
    entry.type = "http";
    entry.url = body.url.trim();
    if (body.headers && typeof body.headers === "object") entry.headers = stringMap(body.headers, "headers") ?? {};
    if (body.oauth !== undefined) entry.oauth = body.oauth;
  } else {
    const command = asString(body.command, "command", 4096);
    assertUiCommand(command);
    entry.command = command;
    if (Array.isArray(body.args)) entry.args = body.args.map((x) => String(x));
    if (body.env && typeof body.env === "object") {
      const env = stringMap(body.env, "env") ?? {};
      assertUiEnvSafe(env);
      entry.env = env;
    }
  }
  if (Array.isArray(body.groups)) {
    const g = stringList(body.groups);
    if (g.length) entry.groups = g;
  }
  if (body.auth !== undefined && body.auth !== null) {
    const a = asObject(body.auth);
    const scope = a.scope === "user" ? "user" : "server";
    const auth: Record<string, unknown> = { scope };
    if (scope === "user" && a.fallback === true) auth.fallback = "server";
    const env = stringMap(a.env, "auth.env");
    assertUiEnvSafe(env);
    const headers = stringMap(a.headers, "auth.headers");
    if (env) auth.env = env;
    if (headers) auth.headers = headers;
    if (!env && !headers) throw new HttpError(400, "Add at least one env var or header, or omit auth");
    entry.auth = auth;
  }

  const checked = parseServersConfig({ servers: { [name]: entry } }, path);
  if (checked.errors.length) throw new HttpError(400, checked.errors.join("; "));

  file.servers[name] = entry;
  writeServersFile(path, file);
  ctx.registry.router.reloadServersFromDisk();
  ctx.audit.recordAdmin({ user: user.id, action: "server.create", target: name, after: sanitizeServerEntry(entry) });
  return describeServer(name, ctx.registry.router.getConfig(name) as ServerConfig, new Set(ctx.secrets.list()));
}

/** Write the editable fields of one server back to servers.json (validated, atomic, backed up). */
function patchServer(ctx: UiContext, user: UserIdentity, name: string, patch: Record<string, unknown>): unknown {
  let current = name;
  if ("name" in patch) {
    const renamed = renameServerKey(ctx, name, patch.name);
    if (renamed !== name) {
      ctx.audit.recordAdmin({
        user: user.id,
        action: "server.rename",
        target: renamed,
        before: { name },
        after: { name: renamed },
      });
      current = renamed;
    }
  }
  const path = ctx.registry.configPath;
  const file = readServersFile(path);
  const entry = file.servers[current];
  if (!entry) throw new HttpError(404, "No such server");
  const before = sanitizeServerEntry(entry);

  if ("description" in patch && typeof patch.description === "string") entry.description = patch.description;
  if ("keywords" in patch) entry.keywords = stringList(patch.keywords);
  if ("groups" in patch) {
    const g = stringList(patch.groups);
    if (g.length) entry.groups = g;
    else delete entry.groups;
  }
  if ("autoActivate" in patch) entry.autoActivate = patch.autoActivate === true;
  if ("disabled" in patch) {
    if (patch.disabled === true) entry.disabled = true;
    else delete entry.disabled;
  }
  if ("local" in patch) {
    if (patch.local === true) entry.local = true;
    else delete entry.local;
  }
  if ("command" in patch && typeof patch.command === "string") {
    // Unchanged command is allowed (UI resubmits it on every save); new/changed needs the allowlist.
    if (patch.command !== entry.command) assertUiCommand(patch.command);
    entry.command = patch.command;
    delete entry.url;
    delete entry.type;
  }
  if ("args" in patch) {
    const nextArgs = Array.isArray(patch.args) ? patch.args.map((x) => String(x)) : undefined;
    const prevArgs = Array.isArray(entry.args) ? (entry.args as unknown[]).map((x) => String(x)) : undefined;
    const argsChanged = JSON.stringify(nextArgs ?? null) !== JSON.stringify(prevArgs ?? null);
    if (argsChanged) {
      const cmd = typeof entry.command === "string" ? entry.command : "";
      if (!cmd) throw new HttpError(400, "Cannot set args without a stdio command");
      assertUiCommand(cmd);
    }
    if (nextArgs) entry.args = nextArgs;
    else delete entry.args;
  }
  if ("env" in patch) {
    const env = stringMap(patch.env, "env");
    assertUiEnvSafe(env);
    if (env) entry.env = env;
    else delete entry.env;
  }
  if ("url" in patch && typeof patch.url === "string" && patch.url.trim()) {
    entry.type = "http";
    entry.url = patch.url.trim();
    delete entry.command;
    delete entry.args;
  }
  if ("headers" in patch) {
    const headers = stringMap(patch.headers, "headers");
    if (headers) entry.headers = headers;
    else delete entry.headers;
  }
  if ("oauth" in patch) {
    if (patch.oauth === null || patch.oauth === undefined) delete entry.oauth;
    else entry.oauth = patch.oauth;
  }
  if ("inheritEnv" in patch) {
    // Changing what the child inherits from the gateway's environment is a host-level decision.
    const next = patch.inheritEnv === null || patch.inheritEnv === undefined ? undefined : patch.inheritEnv;
    if (JSON.stringify(next ?? null) !== JSON.stringify(entry.inheritEnv ?? null)) {
      throw new HttpError(403, "inheritEnv can only be changed on the host (edit servers.json), not from the UI");
    }
    if (next === undefined) delete entry.inheritEnv;
    else entry.inheritEnv = next;
  }
  if ("toolTimeoutMs" in patch) {
    if (typeof patch.toolTimeoutMs === "number" && patch.toolTimeoutMs > 0) entry.toolTimeoutMs = patch.toolTimeoutMs;
    else delete entry.toolTimeoutMs;
  }
  if ("toolChain" in patch) {
    // "all" = every tool; an array = allowlist of tool names; anything else = off.
    if (patch.toolChain === "all" || patch.toolChain === true) entry.toolChain = true;
    else if (Array.isArray(patch.toolChain)) {
      const names = stringList(patch.toolChain);
      if (names.length) entry.toolChain = names;
      else delete entry.toolChain;
    } else delete entry.toolChain;
  }
  if ("auth" in patch) {
    if (patch.auth === null) {
      delete entry.auth;
    } else {
      const a = asObject(patch.auth);
      const scope = a.scope === "user" ? "user" : "server";
      const auth: Record<string, unknown> = { scope };
      if (scope === "user" && a.fallback === true) auth.fallback = "server";
      const env = stringMap(a.env, "auth.env");
      assertUiEnvSafe(env);
      const headers = stringMap(a.headers, "auth.headers");
      if (env) auth.env = env;
      if (headers) auth.headers = headers;
      if (!env && !headers) throw new HttpError(400, "Add at least one env var or header (use ${cred:field} / ${secret:path}), or remove auth");
      entry.auth = auth;
    }
  }

  const checked = parseServersConfig({ servers: { [current]: entry } }, path);
  if (checked.errors.length) throw new HttpError(400, checked.errors.join("; "));

  writeServersFile(path, file);
  ctx.registry.router.reloadServersFromDisk();
  ctx.audit.recordAdmin({
    user: user.id,
    action: "server.patch",
    target: current,
    before,
    after: sanitizeServerEntry(entry),
  });
  return describeServer(current, ctx.registry.router.getConfig(current) as ServerConfig, new Set(ctx.secrets.list()));
}

function deleteServer(ctx: UiContext, user: UserIdentity, name: string): unknown {
  const path = ctx.registry.configPath;
  const file = readServersFile(path);
  const prior = file.servers[name];
  if (!prior) throw new HttpError(404, "No such server");
  delete file.servers[name];
  writeServersFile(path, file);
  ctx.registry.router.reloadServersFromDisk();
  ctx.profiles.removeServerEverywhere(name);
  ctx.audit.recordAdmin({ user: user.id, action: "server.delete", target: name, before: sanitizeServerEntry(prior) });
  return undefined;
}

/** Rewrite `${secret:old…}` / bare `old/…` paths inside auth/header/env templates after a rename. */
function rewriteServerNameInTemplates(entry: Record<string, unknown>, from: string, to: string): void {
  const rewrite = (s: string): string =>
    s
      .replaceAll(`\${secret:${from}/`, `\${secret:${to}/`)
      .replaceAll(`\${secret:${from}}`, `\${secret:${to}}`);
  for (const key of ["env", "headers"] as const) {
    const group = entry[key];
    if (group && typeof group === "object") {
      entry[key] = Object.fromEntries(
        Object.entries(group as Record<string, unknown>).map(([k, v]) => [
          k,
          typeof v === "string" ? rewrite(v) : v,
        ])
      );
    }
  }
  const auth = entry.auth;
  if (auth && typeof auth === "object") {
    const a = auth as Record<string, unknown>;
    for (const key of ["env", "headers"] as const) {
      const group = a[key];
      if (group && typeof group === "object") {
        a[key] = Object.fromEntries(
          Object.entries(group as Record<string, unknown>).map(([k, v]) => [
            k,
            typeof v === "string" ? rewrite(v) : v,
          ])
        );
      }
    }
  }
}

/**
 * Rename a catalog server key and migrate profiles, vault, secrets, OAuth files, and tool index.
 * Returns the new name (unchanged when `next` is empty or equal).
 */
function renameServerKey(ctx: UiContext, from: string, nextRaw: unknown): string {
  if (typeof nextRaw !== "string") return from;
  const to = nextRaw.trim();
  if (!to || to === from) return from;
  if (!NAME.test(to)) throw new HttpError(400, "name may contain letters, digits, '.', '_' and '-'");
  const path = ctx.registry.configPath;
  const file = readServersFile(path);
  if (!file.servers[from]) throw new HttpError(404, "No such server");
  if (file.servers[to]) throw new HttpError(409, `Server "${to}" already exists`);

  const entry = file.servers[from]!;
  // Pre-check vault/secrets collisions before mutating servers.json or profiles.
  try {
    ctx.vault?.renameServer(from, to);
  } catch (e) {
    throw new HttpError(409, (e as Error).message);
  }
  try {
    ctx.secrets.renamePrefix(from, to);
  } catch (e) {
    throw new HttpError(409, (e as Error).message);
  }
  rewriteServerNameInTemplates(entry, from, to);
  delete file.servers[from];
  file.servers[to] = entry;
  writeServersFile(path, file);
  ctx.registry.router.reloadServersFromDisk();

  ctx.profiles.renameServerEverywhere(from, to);
  renameStoredServer(from, to);
  ctx.registry.toolIndex.rename(from, to);
  return to;
}

/** Snapshot safe for audit hashes (no secret values — templates and structure only). */
function sanitizeServerEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...entry };
  if (out.env && typeof out.env === "object") {
    out.env = Object.fromEntries(Object.keys(out.env as object).map((k) => [k, "[redacted]"]));
  }
  if (out.headers && typeof out.headers === "object") {
    out.headers = Object.fromEntries(Object.keys(out.headers as object).map((k) => [k, "[redacted]"]));
  }
  return out;
}

function listSkillsAdmin(ctx: UiContext): unknown {
  ctx.registry.skillRouter.reloadFromDisk();
  return {
    skills: ctx.registry.skillRouter.listAll().map((name) => {
      const c = ctx.registry.skillRouter.getConfig(name)!;
      return {
        name,
        description: c.description,
        keywords: c.keywords ?? [],
        path: c.path,
        plugin: c.plugin ?? null,
        migratedFrom: c.migratedFrom ?? null,
        managed: isManagedSkillPath(ctx, c.path),
        disabled: Boolean(c.disabled),
        groups: c.groups ?? [],
      };
    }),
  };
}

function getSkillAdmin(ctx: UiContext, name: string): unknown {
  ctx.registry.skillRouter.reloadFromDisk();
  const c = ctx.registry.skillRouter.getConfig(name);
  if (!c) throw new HttpError(404, "No such skill");
  return {
    name,
    description: c.description,
    keywords: c.keywords ?? [],
    path: c.path,
    plugin: c.plugin ?? null,
    migratedFrom: c.migratedFrom ?? null,
    managed: isManagedSkillPath(ctx, c.path),
    disabled: Boolean(c.disabled),
    groups: c.groups ?? [],
    body: readSkillBody(c.path),
    prompt: c.prompt ?? null,
  };
}

/** Parse optional `prompt` JSON from the admin UI (object or omit/null to clear). */
function parseSkillPromptField(body: Record<string, unknown>): Record<string, unknown> | undefined | null {
  if (!("prompt" in body)) return undefined;
  if (body.prompt === null || body.prompt === "") return null;
  if (typeof body.prompt !== "object" || Array.isArray(body.prompt)) {
    throw new HttpError(400, "prompt must be an object with arguments and/or context");
  }
  return body.prompt as Record<string, unknown>;
}

function createSkill(ctx: UiContext, user: UserIdentity, body: Record<string, unknown>): unknown {
  const name = asString(body.name, "name", 64);
  if (!NAME.test(name)) throw new HttpError(400, "name may contain letters, digits, '.', '_' and '-'");
  const description = typeof body.description === "string" ? body.description : "";
  const keywords = stringList(body.keywords);
  const skillBody = asString(body.body, "body", MAX_SKILL_BODY);
  const groups = Array.isArray(body.groups) ? stringList(body.groups) : [];

  const skillsPath = ctx.registry.skillsConfigPath;
  const file = readSkillsFile(skillsPath);
  if (file.skills[name]) throw new HttpError(409, `Skill "${name}" already exists`);

  const skillDir = join(managedSkillsRoot(ctx), name);
  const expectedSkillPath = join(skillDir, "SKILL.md");
  const entry: Record<string, unknown> = { description, keywords, path: expectedSkillPath };
  if (groups.length) entry.groups = groups;
  const prompt = parseSkillPromptField(body);
  if (prompt) entry.prompt = prompt;
  const checked = parseSkillsConfig({ skills: { [name]: entry } }, skillsPath);
  if (checked.errors.length) throw new HttpError(400, checked.errors.join("; "));
  const skillPath = writeManagedSkillFiles(skillDir, name, description, skillBody);
  entry.path = skillPath;

  file.skills[name] = entry;
  writeSkillsFile(skillsPath, file);
  ctx.registry.skillRouter.reloadFromDisk();
  // Creating admin can use it immediately in slash menus without a separate Install.
  ctx.profiles.installSkill(user.id, name);
  ctx.notifyPromptCatalogChanged?.();
  ctx.audit.recordAdmin({
    user: user.id,
    action: "skill.create",
    target: name,
    after: { description, keywords, path: skillPath, groups, prompt: entry.prompt ?? null },
  });
  return getSkillAdmin(ctx, name);
}

/**
 * Rename a skill catalog key. Managed skills under managed-skills/<name>/ are moved;
 * external paths keep their on-disk location and only the registry key changes.
 */
function renameSkillKey(ctx: UiContext, from: string, nextRaw: unknown): string {
  if (typeof nextRaw !== "string") return from;
  const to = nextRaw.trim();
  if (!to || to === from) return from;
  if (!NAME.test(to)) throw new HttpError(400, "name may contain letters, digits, '.', '_' and '-'");
  const skillsPath = ctx.registry.skillsConfigPath;
  const file = readSkillsFile(skillsPath);
  const entry = file.skills[from];
  if (!entry) throw new HttpError(404, "No such skill");
  if (file.skills[to]) throw new HttpError(409, `Skill "${to}" already exists`);

  let skillPath = String(entry.path);
  const ownDir = managedSkillOwnDir(ctx, skillPath);
  if (ownDir) {
    const dest = join(managedSkillsRoot(ctx), to);
    if (existsSync(dest)) throw new HttpError(409, `Managed skill directory already exists: ${to}`);
    try {
      renameSync(ownDir, dest);
    } catch (e) {
      throw new HttpError(500, `Could not move skill directory: ${(e as Error).message}`);
    }
    skillPath = join(dest, "SKILL.md");
    // Refresh stub frontmatter name; keep body from INSTRUCTIONS.md.
    writeManagedSkillFiles(dest, to, String(entry.description ?? ""), readSkillBody(skillPath));
    entry.path = skillPath;
  }

  delete file.skills[from];
  file.skills[to] = entry;
  writeSkillsFile(skillsPath, file);
  ctx.registry.skillRouter.reloadFromDisk();
  ctx.profiles.renameSkillEverywhere(from, to);
  ctx.notifyPromptCatalogChanged?.();
  return to;
}

function updateSkill(ctx: UiContext, user: UserIdentity, name: string, body: Record<string, unknown>): unknown {
  let current = name;
  if ("name" in body) {
    const renamed = renameSkillKey(ctx, name, body.name);
    if (renamed !== name) {
      ctx.audit.recordAdmin({
        user: user.id,
        action: "skill.rename",
        target: renamed,
        before: { name },
        after: { name: renamed },
      });
      current = renamed;
    }
  }

  const skillsPath = ctx.registry.skillsConfigPath;
  const file = readSkillsFile(skillsPath);
  const entry = file.skills[current];
  if (!entry) throw new HttpError(404, "No such skill");
  const before = {
    description: entry.description ?? "",
    keywords: stringList(entry.keywords),
    path: entry.path,
    disabled: Boolean(entry.disabled),
    groups: stringList(entry.groups),
    prompt: entry.prompt ?? null,
  };

  const contentEdit = "description" in body || "keywords" in body || "body" in body;
  if (contentEdit) {
    const description = typeof body.description === "string" ? body.description : String(entry.description ?? "");
    const keywords = "keywords" in body ? stringList(body.keywords) : stringList(entry.keywords);
    const skillBody =
      typeof body.body === "string" ? asString(body.body, "body", MAX_SKILL_BODY) : readSkillBody(String(entry.path));

    let skillPath = String(entry.path);
    const dir = isManagedSkillPath(ctx, skillPath)
      ? skillPath.endsWith("SKILL.md")
        ? dirname(skillPath)
        : skillPath
      : join(managedSkillsRoot(ctx), current);
    skillPath = writeManagedSkillFiles(dir, current, description, skillBody);

    entry.description = description;
    entry.keywords = keywords;
    entry.path = skillPath;
  }
  if ("disabled" in body) {
    if (body.disabled === true) entry.disabled = true;
    else delete entry.disabled;
  }
  if ("groups" in body) {
    const g = stringList(body.groups);
    if (g.length) entry.groups = g;
    else delete entry.groups;
  }
  if ("prompt" in body) {
    const prompt = parseSkillPromptField(body);
    if (prompt === null) delete entry.prompt;
    else if (prompt) entry.prompt = prompt;
  }
  const checked = parseSkillsConfig({ skills: { [current]: entry } }, skillsPath);
  if (checked.errors.length) throw new HttpError(400, checked.errors.join("; "));

  writeSkillsFile(skillsPath, file);
  ctx.registry.skillRouter.reloadFromDisk();
  ctx.notifyPromptCatalogChanged?.();
  ctx.audit.recordAdmin({
    user: user.id,
    action: "skill.update",
    target: current,
    before,
    after: {
      description: entry.description ?? "",
      keywords: stringList(entry.keywords),
      path: entry.path,
      disabled: Boolean(entry.disabled),
      groups: stringList(entry.groups),
      prompt: entry.prompt ?? null,
    },
  });
  return getSkillAdmin(ctx, current);
}

function deleteSkill(ctx: UiContext, user: UserIdentity, name: string): unknown {
  const skillsPath = ctx.registry.skillsConfigPath;
  const file = readSkillsFile(skillsPath);
  const entry = file.skills[name];
  if (!entry) throw new HttpError(404, "No such skill");
  const skillPath = String(entry.path);
  delete file.skills[name];
  writeSkillsFile(skillsPath, file);
  ctx.registry.skillRouter.reloadFromDisk();
  ctx.profiles.removeSkillEverywhere(name);
  const ownDir = managedSkillOwnDir(ctx, skillPath);
  if (ownDir) {
    try {
      rmSync(ownDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
  ctx.notifyPromptCatalogChanged?.();
  ctx.audit.recordAdmin({
    user: user.id,
    action: "skill.delete",
    target: name,
    before: { description: entry.description ?? "", path: skillPath },
  });
  return undefined;
}

// ── Connections (a user's own credentials + OAuth) ─────────────────────────

/** Same rule as the gateway's OAuth path: HTTP, OAuth not disabled, no static Authorization. */
function isOauthServer(cfg: ServerConfig): boolean {
  if (!cfg.url || cfg.oauth === false) return false;
  for (const group of [cfg.headers, cfg.auth?.headers]) {
    if (group && Object.keys(group).some((k) => k.toLowerCase() === "authorization")) return false;
  }
  return true;
}

async function connections(
  ctx: UiContext,
  user: UserIdentity,
  method: string,
  seg: string[],
  _body: unknown
): Promise<unknown> {
  const { registry, vault } = ctx;
  const resolver = new CredentialResolver(ctx.secrets);

  if (method === "GET" && seg.length === 1) {
    const stored = vault?.list(user.id) ?? {};
    const out = [];
    for (const name of registry.router.listAll()) {
      const cfg = registry.router.getConfig(name) as ServerConfig;
      if (!canAccess(cfg, user)) continue;
      if (cfg.disabled && !user.admin) continue;
      const scope = effectiveAuthScope(cfg);
      const fields = scope === "user" ? userFields(cfg) : [];
      const oauth = isOauthServer(cfg) && (scope === "user" || user.admin);
      if (!fields.length && !oauth) continue;
      if (fields.length && !vault) continue;
      out.push({
        server: name,
        description: cfg.description,
        fields: fields.map((f) => ({
          name: f,
          stored: (stored[name] ?? []).includes(f),
          header: credHeaderName(name, f),
          sharedFallback: cfg.auth?.fallback === "server" && ctx.secrets.get(`${name}/${f}`) !== undefined,
        })),
        oauth,
        oauthConnected: oauth ? ctx.oauthConnected(user.id, name, cfg) : false,
        oauthShared: oauth && scope !== "user",
        sharedScopeMultiGroup: sharedScopeMultiGroup(cfg),
      });
    }
    return { connections: out };
  }

  const [, server, action] = seg;
  const cfg = server ? registry.router.getConfig(server) : undefined;
  if (!cfg || cfg.disabled || !canAccess(cfg, user)) throw new HttpError(404, "No such server");

  if (method === "POST" && action === "oauth" && seg.length === 3) {
    const scope = effectiveAuthScope(cfg);
    if (!isOauthServer(cfg)) throw new HttpError(400, "This server does not use OAuth");
    if (scope !== "user" && !user.admin) throw new HttpError(403, "Only an admin can connect a shared OAuth server");
    const authorizationUrl = await ctx.beginOAuth(user.id, server, cfg);
    return { authorizationUrl };
  }

  if (method === "DELETE" && action === "oauth" && seg.length === 3) {
    const scope = effectiveAuthScope(cfg);
    if (scope !== "user" && !user.admin) throw new HttpError(403, "Only an admin can disconnect a shared OAuth server");
    if (!ctx.clearOAuth(user.id, server, cfg, user.admin)) throw new HttpError(404, "No OAuth token stored");
    return undefined;
  }

  const field = action;
  if (effectiveAuthScope(cfg) !== "user") throw new HttpError(404, "No such server");
  if (!vault) throw new HttpError(501, "Credential storage is not enabled on this gateway");
  const f = (field ?? "").toLowerCase();
  if (!userFields(cfg).includes(f)) throw new HttpError(404, "That server doesn't take this credential");

  if (method === "PUT" && seg.length === 3) {
    vault.set(user.id, server, f, asString(asObject(_body).value, "value"));
    return { stored: true };
  }
  if (method === "DELETE" && seg.length === 3) {
    if (!vault.delete(user.id, server, f)) throw new HttpError(404, "Nothing stored");
    return undefined;
  }
  throw new HttpError(404, "not found");
}
