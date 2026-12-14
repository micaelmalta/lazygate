// src/__tests__/gateway-oauth.test.ts
// Gateway OAuth Connect: remote callback, connect_server / disconnect_server, no browser on the host.

import { jest, describe, it, expect, beforeAll, afterAll, beforeEach } from "@jest/globals";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "fs";
import { createServer, type Server } from "http";
import { tmpdir } from "os";
import { join } from "path";
import { createRequire } from "module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

// These suites drive stdio fixture servers through the gateway. Stdio is refused in gateway mode
// by default (R2); opt in for this file only, the same way an operator would.
const PRIOR_ALLOW_STDIO = process.env.LAZYGATE_GATEWAY_ALLOW_STDIO;
process.env.LAZYGATE_GATEWAY_ALLOW_STDIO = "1";


const home = mkdtempSync(join(tmpdir(), "lzg-goa-"));
const realOs = createRequire(import.meta.url)("os") as typeof import("os");
jest.unstable_mockModule("os", () => ({
  ...realOs,
  default: { ...realOs, homedir: () => home },
  homedir: () => home,
}));

const mockDiscover = jest.fn();
const mockRegister = jest.fn();
jest.unstable_mockModule("@modelcontextprotocol/sdk/client/auth.js", () => ({
  discoverOAuthServerInfo: mockDiscover,
  registerClient: mockRegister,
}));

const { loadRegistry } = await import("../registry.js");
const { startGateway, type Gateway } = await import("../gateway/server.js");
const { TokenStore } = await import("../gateway/tokens.js");
const { SecretStore } = await import("../gateway/credentials.js");
const { UserVault } = await import("../gateway/vault.js");
const { UserProfileStore } = await import("../gateway/profile.js");
const { AuditLog } = await import("../gateway/audit.js");
const { hasStoredToken, tokenPath, OAUTH_BIND_COOKIE } = await import("../oauth.js");

const MCP_URL = "https://mcp.example.com/mcp";
let as: Server;
let asPort = 0;
let dir: string;
let gw: Gateway;
let alice: string;
let admin: string;
const clients: Client[] = [];

/** Walk /oauth/start (GET form + CSRF cookie) → POST /oauth/start (bind cookie) → /oauth/callback. */
async function completeOAuthFromStartUrl(startUrl: string, code: string): Promise<Response> {
  const state = new URL(startUrl).searchParams.get("state");
  if (!state) throw new Error("start URL missing state");
  const startPage = await fetch(`${gw.publicUrl}/oauth/start?state=${encodeURIComponent(state)}`);
  expect(startPage.status).toBe(200);
  const csrfCookie = (startPage.headers.get("set-cookie") ?? "").split(";")[0]!;
  expect(csrfCookie).toMatch(/^lzg_oauth_csrf=/);
  const html = await startPage.text();
  const csrfMatch = /name="csrf" value="([^"]+)"/.exec(html);
  expect(csrfMatch).not.toBeNull();
  const confirm = await fetch(`${gw.publicUrl}/oauth/start`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: csrfCookie,
    },
    body: new URLSearchParams({ state, csrf: csrfMatch![1]! }).toString(),
    redirect: "manual",
  });
  expect(confirm.status).toBe(303);
  const setCookie = confirm.headers.get("set-cookie") ?? "";
  expect(setCookie).toMatch(new RegExp(`${OAUTH_BIND_COOKIE}=`));
  const cookiePair = setCookie
    .split(/,\s*(?=lzg_oauth)/)
    .find((c) => c.startsWith(`${OAUTH_BIND_COOKIE}=`))!
    .split(";")[0]!;
  expect(confirm.headers.get("location")).toMatch(/authorize|example\.com/);
  return fetch(`${gw.publicUrl}/oauth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, {
    headers: { Cookie: cookiePair },
  });
}

beforeAll(async () => {
  as = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url === "/token") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ access_token: "user-access", refresh_token: "r", expires_in: 3600, token_type: "Bearer" }));
      } else res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => as.listen(0, "127.0.0.1", () => r()));
  asPort = (as.address() as { port: number }).port;

  dir = mkdtempSync(join(tmpdir(), "lzg-goa-cfg-"));
  writeFileSync(
    join(dir, "servers.json"),
    JSON.stringify({
      servers: {
        github: {
          description: "GitHub over OAuth",
          keywords: ["github"],
          type: "http",
          url: MCP_URL,
          oauth: true,
          auth: { scope: "user" },
        },
        sharedoauth: {
          description: "Shared OAuth",
          keywords: ["shared"],
          type: "http",
          url: MCP_URL,
          oauth: { clientId: "pre-shared" },
          auth: { scope: "server" },
        },
      },
    })
  );
  writeFileSync(join(dir, "skills.json"), JSON.stringify({ skills: {} }));

  const tokens = new TokenStore(dir);
  alice = tokens.create({ user: "alice", groups: ["eng"] }).token;
  admin = tokens.create({ user: "root", admin: true }).token;

  const registry = loadRegistry(["--config", join(dir, "servers.json")], dir);
  const profiles = new UserProfileStore(dir);
  for (const name of registry.router.listAll()) {
    profiles.installServer("alice", name);
    profiles.installServer("root", name);
  }

  gw = await startGateway({
    registry,
    tokens,
    secrets: new SecretStore(dir, {}),
    vault: new UserVault(dir, {}),
    profiles,
    audit: new AuditLog(join(dir, "audit.log")),
    port: 0,
    idleMs: 60_000,
    maxSessionsPerUser: 50,
  });
});

afterAll(async () => {
  if (PRIOR_ALLOW_STDIO === undefined) delete process.env.LAZYGATE_GATEWAY_ALLOW_STDIO;
  else process.env.LAZYGATE_GATEWAY_ALLOW_STDIO = PRIOR_ALLOW_STDIO;
  await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
  await gw.close();
  await new Promise<void>((r) => as.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  mockDiscover.mockImplementation(async () => ({
    authorizationServerUrl: `http://127.0.0.1:${asPort}`,
    authorizationServerMetadata: {
      issuer: `http://127.0.0.1:${asPort}`,
      authorization_endpoint: `http://127.0.0.1:${asPort}/authorize`,
      token_endpoint: `http://127.0.0.1:${asPort}/token`,
      registration_endpoint: `http://127.0.0.1:${asPort}/register`,
      response_types_supported: ["code"],
    },
    resourceMetadata: { resource: MCP_URL, scopes_supported: ["mcp"] },
  }));
  mockRegister.mockResolvedValue({ client_id: "dyn" });
});

async function connect(token: string) {
  const transport = new StreamableHTTPClientTransport(new URL(gw.url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "t", version: "1" });
  await client.connect(transport);
  clients.push(client);
  return client;
}
const call = (c: Client, name: string, args: Record<string, unknown> = {}) =>
  c.callTool({ name, arguments: args }) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

async function ui(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(`${gw.publicUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = {};
  }
  return { status: res.status, json, text };
}

describe("connect_server / activate without a token", () => {
  it("activate fails with a connect hint; connect_server returns an authorize URL", async () => {
    const client = await connect(alice);
    const refused = await call(client, "activate_server", { server_name: "github" });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/connect_server|OAuth/i);

    const linked = await call(client, "connect_server", { server_name: "github" });
    expect(linked.isError).toBeFalsy();
    const m = linked.content[0].text.match(/https?:\/\/\S+/);
    expect(m).toBeTruthy();
    const startUrl = new URL(m![0]);
    expect(startUrl.pathname).toBe("/oauth/start");
    expect(startUrl.searchParams.get("state")).toBeTruthy();
  });

  it("non-admins cannot connect a shared OAuth server", async () => {
    const client = await connect(alice);
    const r = await call(client, "connect_server", { server_name: "sharedoauth" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/admin/i);
  });
});

describe("UI Connect and /oauth/callback", () => {
  it("lists OAuth servers, completes the callback, and stores a per-user token", async () => {
    const list = await ui("GET", "/ui/api/connections", alice);
    expect(list.status).toBe(200);
    const gh = list.json.connections.find((c: any) => c.server === "github");
    expect(gh).toMatchObject({ oauth: true, oauthConnected: false, oauthShared: false });

    const started = await ui("POST", "/ui/api/connections/github/oauth", alice, {});
    expect(started.status).toBe(200);
    const startUrl = new URL(started.json.authorizationUrl);
    expect(startUrl.pathname).toBe("/oauth/start");
    expect(startUrl.searchParams.get("state")).toBeTruthy();

    const cb = await completeOAuthFromStartUrl(started.json.authorizationUrl, "ui-code");
    expect(cb.status).toBe(200);
    expect(await cb.text()).toMatch(/Connected|connected/i);
    expect(hasStoredToken("github", "alice")).toBe(true);
    // Token lives under the real config dir (homedir mock), not the gateway dir.
    expect(existsSync(tokenPath("github", "alice"))).toBe(true);

    const again = await ui("GET", "/ui/api/connections", alice);
    expect(again.json.connections.find((c: any) => c.server === "github").oauthConnected).toBe(true);

    expect((await ui("DELETE", "/ui/api/connections/github/oauth", alice)).status).toBe(204);
    expect(hasStoredToken("github", "alice")).toBe(false);
  });

  it("rejects a bad state on the callback", async () => {
    const cb = await fetch(`${gw.publicUrl}/oauth/callback?code=x&state=nope`);
    expect(cb.status).toBe(400);
    expect(await cb.text()).toMatch(/invalid or expired/i);
  });

  it("rejects callback without the bind cookie", async () => {
    const started = await ui("POST", "/ui/api/connections/github/oauth", alice, {});
    const state = new URL(started.json.authorizationUrl).searchParams.get("state")!;
    const cb = await fetch(`${gw.publicUrl}/oauth/callback?code=x&state=${encodeURIComponent(state)}`);
    expect(cb.status).toBe(400);
    expect(await cb.text()).toMatch(/same browser/i);
  });

  it("shows connecting-as confirmation on /oauth/start and ignores GET confirm=1", async () => {
    const started = await ui("POST", "/ui/api/connections/github/oauth", alice, {});
    const state = new URL(started.json.authorizationUrl).searchParams.get("state")!;
    const page = await fetch(`${gw.publicUrl}/oauth/start?state=${encodeURIComponent(state)}&confirm=1`, {
      redirect: "manual",
    });
    expect(page.status).toBe(200);
    expect(page.headers.get("set-cookie") ?? "").not.toMatch(new RegExp(`${OAUTH_BIND_COOKIE}=`));
    expect(await page.text()).toMatch(/connecting as[\s\S]*alice/i);
  });

  it("lets an admin connect a shared OAuth server", async () => {
    const started = await ui("POST", "/ui/api/connections/sharedoauth/oauth", admin, {});
    expect(started.status).toBe(200);
    expect((await completeOAuthFromStartUrl(started.json.authorizationUrl, "s")).status).toBe(200);
    expect(hasStoredToken("sharedoauth")).toBe(true);
    expect(hasStoredToken("sharedoauth", "root")).toBe(false);

    expect((await ui("POST", "/ui/api/connections/sharedoauth/oauth", alice, {})).status).toBe(403);
  });
});

describe("disconnect_server", () => {
  it("clears the OAuth token", async () => {
    const client = await connect(alice);
    const linked = await call(client, "connect_server", { server_name: "github" });
    const startUrl = linked.content[0].text.match(/https?:\/\/\S+/)![0];
    expect((await completeOAuthFromStartUrl(startUrl, "d")).status).toBe(200);
    expect(hasStoredToken("github", "alice")).toBe(true);

    const gone = await call(client, "disconnect_server", { server_name: "github" });
    expect(gone.isError).toBeFalsy();
    expect(gone.content[0].text).toMatch(/OAuth token/);
    expect(hasStoredToken("github", "alice")).toBe(false);
  });

  it("non-admin cannot clear a shared OAuth token; admin can", async () => {
    // Ensure a shared token exists (admin Connect).
    const started = await ui("POST", "/ui/api/connections/sharedoauth/oauth", admin, {});
    expect(started.status).toBe(200);
    expect((await completeOAuthFromStartUrl(started.json.authorizationUrl, "shared-d")).status).toBe(200);
    expect(hasStoredToken("sharedoauth")).toBe(true);

    const aliceClient = await connect(alice);
    const refused = await call(aliceClient, "disconnect_server", { server_name: "sharedoauth" });
    expect(refused.isError).toBeFalsy();
    expect(hasStoredToken("sharedoauth")).toBe(true);

    expect((await ui("DELETE", "/ui/api/connections/sharedoauth/oauth", alice)).status).toBe(403);
    expect(hasStoredToken("sharedoauth")).toBe(true);

    const adminClient = await connect(admin);
    const cleared = await call(adminClient, "disconnect_server", { server_name: "sharedoauth" });
    expect(cleared.isError).toBeFalsy();
    expect(cleared.content[0].text).toMatch(/shared OAuth token/i);
    expect(hasStoredToken("sharedoauth")).toBe(false);
  });
});
