// src/config.ts
// Runtime validation for servers.json / skills.json (entries that fail
// validation are skipped and reported with the offending entry's name).

import { z } from "zod";
import type { ServerConfig } from "./router.js";
import type { SkillConfig } from "./skill-router.js";

export const OAUTH_SECRET_REF = /^\$\{secret:([^}]+)\}$/;

const privateOAuthOrigin = z.string().refine((value) => {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  return url?.protocol === "https:" && url.origin === value && !url.hostname.includes("*");
}, "must be an exact HTTPS origin without a path or wildcard");

const OAuthSchema = z.union([
  z.boolean(),
  z
    .object({
      clientId: z.string().optional(),
      clientSecret: z
        .string()
        .regex(OAUTH_SECRET_REF, "clientSecret must be a ${secret:path} reference")
        .optional(),
      callbackPort: z.number().int().min(0).max(65535).optional(),
      scopes: z.array(z.string()).optional(),
      privateOrigins: z.array(privateOAuthOrigin).optional(),
    })
    .strict(),
]);

const AuthSchema = z
  .object({
    scope: z.enum(["user", "server"]).optional(),
    fallback: z.literal("server").optional(),
    env: z.record(z.string(), z.string()).optional(),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .strict();

const ServerSchema = z
  .object({
    description: z.string().default(""),
    keywords: z.array(z.string()).default([]),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    type: z.enum(["http", "stdio"]).optional(),
    url: z.string().url().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    oauth: OAuthSchema.optional(),
    autoActivate: z.boolean().default(false),
    inheritEnv: z.union([z.boolean(), z.array(z.string())]).optional(),
    auth: AuthSchema.optional(),
    groups: z.array(z.string()).optional(),
    toolTimeoutMs: z.number().int().positive().optional(),
    migratedFrom: z.string().optional(),
    disabledPlugins: z.array(z.string()).optional(),
    /** Soft-disable: hidden from non-admins; activate/load refuse for everyone. */
    disabled: z.boolean().optional(),
    /** Local-only: hidden/refused in gateway mode (see ServerConfig.local). */
    local: z.boolean().optional(),
    /**
     * Which tools merge into the broker's tools/list after activate.
     * Default `"none"` — use describe_tool / call_tool instead.
     */
    expose: z.union([z.literal("none"), z.literal("all"), z.array(z.string())]).optional(),
    /** Expose/call tools as `server__tool` to avoid name collisions (default false). */
    namespaceTools: z.boolean().optional(),
    /** Let run_chain scripts call this server's tools (see ServerConfig.toolChain). */
    toolChain: z.union([z.boolean(), z.array(z.string())]).optional(),
    /** Let discover_tools start this server to show its signatures (see ServerConfig.previewOnDiscover). */
    previewOnDiscover: z.boolean().optional(),
    /** List this server's tool signatures in the MCP instructions (see ServerConfig.manifest). */
    manifest: z.union([z.boolean(), z.array(z.string())]).optional(),
  })
  .passthrough()
  .refine((c) => Boolean(c.command) || Boolean(c.url), {
    message: "must define either `command` (stdio) or `url` (http)",
  });

const SkillPromptArgumentSchema = z
  .object({
    name: z.string().min(1),
    description: z.string().optional(),
    required: z.boolean().optional(),
    default: z.string().optional(),
  })
  .strict();

const SkillPromptContextSchema = z
  .object({
    name: z
      .string()
      .min(1)
      .regex(/^[a-zA-Z_][\w]*$/, "context name must be a simple identifier"),
    url: z.string().min(1),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().optional(),
    json: z.boolean().optional(),
    timeoutMs: z.number().int().positive().max(120_000).optional(),
    optional: z.boolean().optional(),
    allowPrivate: z.boolean().optional(),
  })
  .strict();

const SkillPromptSchema = z
  .object({
    arguments: z.array(SkillPromptArgumentSchema).optional(),
    context: z.array(SkillPromptContextSchema).optional(),
  })
  .strict();

const SkillSchema = z
  .object({
    description: z.string().default(""),
    keywords: z.array(z.string()).default([]),
    path: z.string().min(1),
    migratedFrom: z.string().optional(),
    plugin: z.string().optional(),
    /** Soft-disable: hidden from non-admins; load_skill refuses for everyone. */
    disabled: z.boolean().optional(),
    /** Gateway: only users in one of these groups can see/install (omit = everyone). */
    groups: z.array(z.string()).optional(),
    /** Optional pinned SHA-256 hex digest of the skill body (refuses to load if modified). */
    sha256: z.string().regex(/^[0-9a-f]{64}$/i, "sha256 must be a 64-character hex digest").optional(),
    /** Parameterized / runtime-composed MCP prompt (args + optional context fetches). */
    prompt: SkillPromptSchema.optional(),
  })
  .passthrough();

export interface ParseResult<T> {
  entries: Record<string, T>;
  errors: string[];
}

function parseEntries<T>(
  raw: unknown,
  key: "servers" | "skills",
  schema: z.ZodTypeAny,
  source: string
): ParseResult<T> {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`${source}: expected a JSON object`);
  }
  const table = (raw as Record<string, unknown>)[key];
  if (table === undefined) return { entries: {}, errors: [] };
  if (typeof table !== "object" || table === null || Array.isArray(table)) {
    throw new Error(`${source}: "${key}" must be an object keyed by name`);
  }

  const entries: Record<string, T> = {};
  const errors: string[] = [];
  for (const [name, value] of Object.entries(table)) {
    if (name === "__proto__" || name === "constructor" || name === "prototype") {
      errors.push(`${source}: ${key}.${name} — reserved property name is not allowed`);
      continue;
    }
    const parsed = schema.safeParse(value);
    if (parsed.success) {
      Object.defineProperty(entries, name, {
        value: parsed.data as T,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      const detail = parsed.error.issues
        .map((i) => `${i.path.join(".") || "(entry)"}: ${i.message}`)
        .join("; ");
      errors.push(`${source}: ${key}.${name} — ${detail}`);
    }
  }
  return { entries, errors };
}

export function parseServersConfig(raw: unknown, source = "servers.json"): ParseResult<ServerConfig> {
  return parseEntries<ServerConfig>(raw, "servers", ServerSchema, source);
}

export function parseSkillsConfig(raw: unknown, source = "skills.json"): ParseResult<SkillConfig> {
  return parseEntries<SkillConfig>(raw, "skills", SkillSchema, source);
}

const reported = new Set<string>();

/** Log config errors to stderr, once per distinct message (reloads would otherwise repeat them). */
export function reportConfigErrors(errors: string[], prefix = "[lazygate]"): void {
  for (const e of errors) {
    if (reported.has(e)) continue;
    reported.add(e);
    console.error(`${prefix} skipping invalid entry — ${e}`);
  }
}
