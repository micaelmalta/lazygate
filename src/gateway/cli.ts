// src/gateway/cli.ts
// `lazygate serve`, `lazygate token …` and `lazygate secret …`.

import { resolve } from "path";
import { configDir } from "../paths.js";
import { loadRegistry } from "../registry.js";
import { LOG_PREFIX } from "../version.js";
import { SecretStore, secretEnvName } from "./credentials.js";
import { UserVault } from "./vault.js";
import { UserProfileStore } from "./profile.js";
import { TokenStore, parseDuration } from "./tokens.js";
import { AuditLog } from "./audit.js";
import { startGateway } from "./server.js";
import { loadLlmGatewayConfig } from "./llm-config.js";
import { hardenGatewayDirs } from "./hardening.js";
import { parseStdioCommandAllowlist } from "../stdio-policy.js";
import { loadTokenizer, parseTokenizerFlag } from "../tokenizers.js";

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const val = args[i + 1];
  if (val === undefined || val.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  return val;
}
function nonNegInt(args: string[], name: string, fallback: number): number {
  const raw = flag(args, name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
  return n;
}
const has = (args: string[], name: string) => args.includes(name);

function gatewayDir(): string {
  return resolve(configDir(), "gateway");
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf-8").replace(/\r?\n$/, "");
}

export async function run(subcommand: string, args: string[]): Promise<void> {
  if (subcommand === "serve") return serve(args);
  if (subcommand === "token") return tokenCmd(args);
  return secretCmd(args);
}

async function serve(args: string[]): Promise<void> {
  const dir = gatewayDir();
  const host = flag(args, "--host") ?? "127.0.0.1";
  const port = Number(flag(args, "--port") ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be 0-65535");

  if (!LOOPBACK.has(host) && !has(args, "--allow-remote")) {
    throw new Error(
      `Refusing to listen on ${host}: the gateway speaks plain HTTP. Bind to 127.0.0.1, or pass --allow-remote ` +
        `and put TLS in front of it (also pass --allowed-host <host:port> for the public name).`
    );
  }

  for (const p of hardenGatewayDirs(configDir(), dir)) {
    console.error(`${LOG_PREFIX} tightened permissions on ${p}`);
  }
  const tokens = new TokenStore(dir);
  if (tokens.count() === 0) {
    throw new Error("No access tokens yet. Create one first:  lazygate token create --user <you> [--groups eng,sre]");
  }

  const idleMin = nonNegInt(args, "--idle-timeout-min", 30);
  const serverIdleTtlMin = nonNegInt(args, "--server-idle-ttl-min", 20);
  const maxActiveServers = nonNegInt(args, "--max-active-servers", 8);
  const maxActiveTools = nonNegInt(args, "--max-active-tools", 64);
  const maxSessions = nonNegInt(args, "--max-sessions", 100);
  const maxSessionsPerUser = nonNegInt(args, "--max-sessions-per-user", 10);
  const maxTotalChildren = nonNegInt(args, "--max-total-children", 64);
  const trustedProxies = (flag(args, "--trust-proxy") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const allowedHosts = (flag(args, "--allowed-host") ?? "").split(",").filter(Boolean);

  const registry = loadRegistry(args);
  const llmGateway = loadLlmGatewayConfig(args);
  const stdioCommandAllowlist = parseStdioCommandAllowlist();
  // Prefer LAZYGATE_VAULT_KEY; never create vault.key beside vault.json in serve mode.
  const vault = new UserVault(dir);
  const gateway = await startGateway({
    registry,
    tokens,
    secrets: new SecretStore(dir),
    vault,
    profiles: new UserProfileStore(dir),
    audit: new AuditLog(resolve(dir, "audit.log")),
    host,
    port,
    idleMs: idleMin * 60_000,
    serverIdleTtlMs: serverIdleTtlMin * 60_000,
    maxActiveServers,
    maxActiveTools,
    maxSessions,
    maxSessionsPerUser,
    maxTotalChildren,
    trustedProxies,
    allowedHosts,
    publicUrl: flag(args, "--public-url"),
    stdioCommandAllowlist,
    namespaceTools: has(args, "--namespace-tools"),
    tokenizer: await loadTokenizer(parseTokenizerFlag(flag(args, "--tokenizer"))),
    llmGateway,
  });

  console.error(`${LOG_PREFIX} HTTP gateway listening on ${gateway.url}`);
  if (gateway.llmUrl) console.error(`${LOG_PREFIX} OpenAI Responses gateway listening on ${gateway.llmUrl}`);
  console.error(`${LOG_PREFIX} Web UI: ${gateway.publicUrl}/ui`);
  if (vault.getKeySource() === "ephemeral") {
    console.error(
      `${LOG_PREFIX} warning: no LAZYGATE_VAULT_KEY and no existing vault.key — using an in-memory vault key; ` +
        `stored credentials will not decrypt after restart. Set LAZYGATE_VAULT_KEY (base64, 32 bytes) for persistence.`
    );
  }
  if (!LOOPBACK.has(host)) console.error(`${LOG_PREFIX} warning: listening on ${host} without TLS`);
  if (process.env.LAZYGATE_GATEWAY_ALLOW_STDIO === "1") {
    console.error(
      `${LOG_PREFIX} warning: LAZYGATE_GATEWAY_ALLOW_STDIO=1 — stdio children run as the gateway's OS user ` +
        `(scratch cwd only, NOT isolation). Do not use for untrusted tenants; use containers instead.`
    );
  }
  if (stdioCommandAllowlist?.length) {
    console.error(`${LOG_PREFIX} stdio command allowlist: ${stdioCommandAllowlist.join(", ")}`);
  }

  const stop = () => {
    void gateway.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await new Promise<void>(() => undefined); // run until signalled
}

async function tokenCmd(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  const store = new TokenStore(gatewayDir());

  if (action === "create") {
    const user = flag(rest, "--user");
    if (!user) throw new Error("usage: lazygate token create --user <name> [--groups a,b] [--expires 90d] [--label text] [--admin]");
    const expires = flag(rest, "--expires");
    const { id, token } = store.create({
      user,
      groups: (flag(rest, "--groups") ?? "").split(",").filter(Boolean),
      expiresInMs: expires ? parseDuration(expires) : undefined,
      label: flag(rest, "--label"),
      admin: has(rest, "--admin"),
    });
    console.log(`Token ${id} for ${user} (shown once — store it somewhere safe):\n\n  ${token}\n`);
    console.log(`Use it as:  Authorization: Bearer ${token}`);
    console.log(`Web UI:     open /ui on the gateway and paste the token${has(rest, "--admin") ? "" : " (add --admin to manage tokens/secrets/servers)"}`);
    return;
  }

  if (action === "list") {
    const rows = store.list();
    if (!rows.length) return void console.log("No tokens.");
    for (const t of rows) {
      console.log(
        `${t.id}  ${t.user}${t.admin ? " (admin)" : ""}  groups=[${t.groups.join(",")}]  created=${t.createdAt}` +
          (t.expiresAt ? `  expires=${t.expiresAt}` : "") +
          (t.label ? `  label=${t.label}` : "")
      );
    }
    return;
  }

  if (action === "revoke") {
    const id = rest[0];
    if (!id) throw new Error("usage: lazygate token revoke <id>");
    console.log(store.revoke(id) ? `Revoked ${id}` : `No such token: ${id}`);
    return;
  }

  throw new Error("usage: lazygate token create|list|revoke");
}

async function secretCmd(args: string[]): Promise<void> {
  const [action, name, ...rest] = args;
  const store = new SecretStore(gatewayDir());

  if (action === "set") {
    if (!name) throw new Error("usage: echo -n VALUE | lazygate secret set <path>   (e.g. datadog/api_key)");
    const value = flag(rest, "--value") ?? (process.stdin.isTTY ? undefined : await readStdin());
    if (!value) throw new Error("Provide the value on stdin (preferred) or with --value");
    store.set(name, value);
    console.log(`Stored ${name}. It is referenced as \${secret:${name}}; ${secretEnvName(name)} overrides it.`);
    return;
  }
  if (action === "list") {
    const names = store.list();
    console.log(names.length ? names.join("\n") : "No secrets stored.");
    return;
  }
  if (action === "delete") {
    if (!name) throw new Error("usage: lazygate secret delete <path>");
    console.log(store.delete(name) ? `Deleted ${name}` : `No such secret: ${name}`);
    return;
  }
  throw new Error("usage: lazygate secret set|list|delete");
}
