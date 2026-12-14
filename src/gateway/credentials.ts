// src/gateway/credentials.ts
// Credential resolution for gateway mode.
//
//  • User-level credentials arrive as request headers:  X-Lazygate-Cred-<Server>-<Field>: <value>
//  • Server-level credentials live in the gateway's secret store (secrets.json / environment).
//  • Servers reference them as `${cred:field}` and `${secret:path}` templates in `auth.env` /
//    `auth.headers`; the result is handed to ProcessManager as RuntimeCredentials.

import { createCipheriv, createDecipheriv, randomBytes } from "crypto";
import { resolve } from "path";
import { effectiveAuthScope, type ServerConfig } from "../router.js";
import type { RuntimeCredentials } from "../process-manager.js";
import { fileStamp, readPrivateJson, writePrivateJson, ensurePrivateMode } from "./private-file.js";

export const CRED_HEADER_PREFIX = "x-lazygate-cred-";

/** Clients often leave `${VAR}` unexpanded (e.g. Cursor launched without that env). Treat as absent. */
const UNEXPANDED_ENV_REF = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

/** Credentials a user sent, grouped by server then field (field names lower-cased). */
export type UserCredentials = Map<string, Record<string, string>>;

export interface CallerIdentity {
  id: string;
  groups: string[];
}

export class MissingCredentialError extends Error {
  constructor(
    readonly server: string,
    readonly needs: string[]
  ) {
    super(
      `Server "${server}" needs credentials. Send ${needs.length > 1 ? "these headers" : "this header"} ` +
        `with your MCP requests: ${needs.join(", ")}`
    );
    this.name = "MissingCredentialError";
  }
}

/** `jira` + `token` → `X-Lazygate-Cred-jira-token` (the case users see in error messages). */
export function credHeaderName(server: string, field: string): string {
  return `X-Lazygate-Cred-${server}-${field}`;
}

/**
 * Collect user credentials from request headers. Server names can contain hyphens, so the header
 * suffix is matched against the configured server names (longest match wins); anything that
 * doesn't match a configured server is ignored.
 */
export function extractUserCreds(
  headers: Record<string, string | string[] | undefined>,
  serverNames: string[]
): UserCredentials {
  const byLength = [...serverNames].sort((a, b) => b.length - a.length);
  const out: UserCredentials = new Map();
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.toLowerCase();
    if (!key.startsWith(CRED_HEADER_PREFIX)) continue;
    const value = Array.isArray(rawVal) ? rawVal[0] : rawVal;
    if (!value || UNEXPANDED_ENV_REF.test(value)) continue;
    const rest = key.slice(CRED_HEADER_PREFIX.length);
    const server = byLength.find((n) => rest.startsWith(`${n.toLowerCase()}-`));
    if (!server) continue;
    const field = rest.slice(server.length + 1);
    if (!field) continue;
    const fields = out.get(server) ?? {};
    fields[field] = value;
    out.set(server, fields);
  }
  return out;
}

// ─── Secret store (server-level credentials) ───────────────────────────────

/** `datadog/api_key` → `LAZYGATE_SECRET_DATADOG_API_KEY` */
export function secretEnvName(path: string): string {
  return `LAZYGATE_SECRET_${path.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

/**
 * Server-level secrets: `<dir>/secrets.json` (a flat `{ "path": "value" }` map, 0600) with
 * `LAZYGATE_SECRET_<PATH>` environment variables taking precedence. Re-read when the file changes.
 */
export class SecretStore {
  private cache: Record<string, string> = {};
  private stamp = "";
  readonly path: string;

  constructor(
    dir: string,
    private readonly env: NodeJS.ProcessEnv = process.env
  ) {
    this.path = resolve(dir, "secrets.json");
  }

  private vaultKeys(): Buffer[] {
    const out: Buffer[] = [];
    for (const raw of [this.env.LAZYGATE_VAULT_KEY, this.env.LAZYGATE_VAULT_KEY_PREVIOUS]) {
      if (!raw) continue;
      const k = Buffer.from(raw, "base64");
      if (k.length === 32) out.push(k);
    }
    return out;
  }

  private seal(plain: string, path: string): string {
    const key = this.vaultKeys()[0];
    if (!key) return plain;
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key, iv);
    c.setAAD(Buffer.from(`secret\0${path}`));
    const ct = Buffer.concat([c.update(plain, "utf-8"), c.final()]);
    return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
  }

  private open(stored: string, path: string): string | undefined {
    const parts = stored.split(".");
    if (parts.length !== 4 || parts[0] !== "v1") return stored; // plaintext legacy value
    const [, iv, tag, ct] = parts;
    if (!iv || !tag || ct === undefined) return undefined;
    const ivBuf = Buffer.from(iv, "base64url");
    const tagBuf = Buffer.from(tag, "base64url");
    if (ivBuf.length !== 12 || tagBuf.length !== 16) return undefined;
    for (const key of this.vaultKeys()) {
      try {
        const d = createDecipheriv("aes-256-gcm", key, ivBuf, { authTagLength: 16 });
        d.setAAD(Buffer.from(`secret\0${path}`));
        d.setAuthTag(tagBuf);
        return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf-8");
      } catch {
        /* try next key */
      }
    }
    return undefined;
  }

  private load(): Record<string, string> {
    const s = fileStamp(this.path);
    if (s !== this.stamp) {
      this.cache = readPrivateJson<Record<string, string>>(this.path, {}, "secret store");
      this.stamp = s;
    }
    return this.cache;
  }

  get(path: string): string | undefined {
    const fromEnv = this.env[secretEnvName(path)];
    if (fromEnv) return fromEnv;
    const loaded = this.load();
    const raw = Object.hasOwn(loaded, path) ? loaded[path] : undefined;
    if (!raw) return undefined;
    return this.open(raw, path) || undefined;
  }

  set(path: string, value: string): void {
    const all = { ...this.load(), [path]: this.seal(value, path) };
    writePrivateJson(this.path, all);
    ensurePrivateMode(this.path);
    this.stamp = "";
  }

  delete(path: string): boolean {
    const all = { ...this.load() };
    if (!Object.hasOwn(all, path)) return false;
    delete all[path];
    writePrivateJson(this.path, all);
    this.stamp = "";
    return true;
  }

  /** Names only — values are never listed. */
  list(): string[] {
    return Object.keys(this.load()).sort();
  }

  /**
   * Rename secrets whose path is exactly `from` or starts with `from/`.
   * Used when an admin renames a catalog server that stores `server/field` secrets.
   */
  renamePrefix(from: string, to: string): void {
    if (from === to) return;
    const all = { ...this.load() };
    let changed = false;
    for (const key of Object.keys(all)) {
      if (key !== from && !key.startsWith(`${from}/`)) continue;
      const next = key === from ? to : `${to}${key.slice(from.length)}`;
      if (Object.hasOwn(all, next) && next !== key) {
        throw new Error(`Secret "${next}" already exists — cannot rename "${key}"`);
      }
      const plain = this.open(all[key]!, key);
      if (plain === undefined) {
        throw new Error(`Cannot rename secret "${key}": decryption failed (check LAZYGATE_VAULT_KEY)`);
      }
      all[next] = this.seal(plain, next);
      delete all[key];
      changed = true;
    }
    if (!changed) return;
    writePrivateJson(this.path, all);
    ensurePrivateMode(this.path);
    this.stamp = "";
  }
}

// ─── Resolution ────────────────────────────────────────────────────────────

const TEMPLATE = /\$\{(cred|secret):([^}]+)\}/g;

function templatesIn(config: ServerConfig): Array<{ kind: "cred" | "secret"; key: string }> {
  const out: Array<{ kind: "cred" | "secret"; key: string }> = [];
  for (const group of [config.auth?.env, config.auth?.headers]) {
    for (const v of Object.values(group ?? {})) {
      for (const m of v.matchAll(TEMPLATE)) out.push({ kind: m[1] as "cred" | "secret", key: m[2] });
    }
  }
  return out;
}

export interface ResolvedForServer {
  runtime: RuntimeCredentials | undefined;
  /** Every secret value substituted — used to redact outputs. */
  secretValues: string[];
}

export class CredentialResolver {
  constructor(private readonly secrets: SecretStore) {}

  /** Whether the server uses the credential system at all. */
  usesCredentials(config: ServerConfig): boolean {
    return Boolean(config.auth?.env || config.auth?.headers);
  }

  /**
   * What's missing for `server` — header names for user credentials, secret names for server ones.
   * Empty when everything resolves.
   */
  missing(server: string, config: ServerConfig, user: UserCredentials): string[] {
    const scope = effectiveAuthScope(config);
    // Server-scope credentials are never overridable by what a user sends.
    const userFields = scope === "user" ? user.get(server) ?? {} : {};
    const out: string[] = [];
    for (const t of templatesIn(config)) {
      const lowerKey = t.key.toLowerCase();
      if (t.kind === "secret") {
        if (this.secrets.get(t.key) === undefined) out.push(`secret "${t.key}" (${secretEnvName(t.key)} or secrets.json)`);
      } else if (!Object.hasOwn(userFields, lowerKey) || userFields[lowerKey] === undefined) {
        // Server scope (or an explicit fallback) takes the credential from the secret `<server>/<field>`.
        const fromSecret = scope === "server" || config.auth?.fallback === "server";
        if (fromSecret && this.secrets.get(`${server}/${t.key}`) !== undefined) continue;
        out.push(scope === "user" ? credHeaderName(server, t.key) : `secret "${server}/${t.key}"`);
      }
    }
    return [...new Set(out)];
  }

  /** Build the runtime env/headers for a server, or throw MissingCredentialError. */
  resolve(server: string, config: ServerConfig, user: UserCredentials): ResolvedForServer {
    if (!this.usesCredentials(config)) return { runtime: undefined, secretValues: [] };

    const missing = this.missing(server, config, user);
    if (missing.length) throw new MissingCredentialError(server, missing);

    const userFields = effectiveAuthScope(config) === "user" ? user.get(server) ?? {} : {};
    const used: string[] = [];
    const expand = (template: string): string =>
      template.replace(TEMPLATE, (_, kind: string, key: string) => {
        const lowerKey = key.toLowerCase();
        const value =
          kind === "secret"
            ? this.secrets.get(key)
            : (Object.hasOwn(userFields, lowerKey) ? userFields[lowerKey] : undefined) ?? this.secrets.get(`${server}/${key}`);
        used.push(value as string);
        return value as string;
      });

    const expandAll = (group?: Record<string, string>) =>
      group ? Object.fromEntries(Object.entries(group).map(([k, v]) => [k, expand(v)])) : undefined;

    return {
      runtime: { env: expandAll(config.auth?.env), headers: expandAll(config.auth?.headers) },
      secretValues: used,
    };
  }
}

/** A server or skill is visible when it has no `groups`, or the caller is in one of them. */
export function canAccess(config: { groups?: string[] }, user: CallerIdentity): boolean {
  if (!config.groups || config.groups.length === 0) return true;
  return config.groups.some((g) => user.groups.includes(g));
}
