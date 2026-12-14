#!/usr/bin/env node
// src/index.ts
// lazygate - exposes meta-tools to MCP clients,
// lazily activates real MCP servers on demand.
//   lazygate                      stdio MCP server (default)
//   lazygate serve [--port N]     HTTP gateway (see docs/design/http-gateway.md)
//   lazygate token|secret ...     gateway administration
//   lazygate oauth login <server> stdio-style loopback OAuth (localhost:port/callback)
//   lazygate migrate|revert|benchmark

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { spawnSync } from "child_process";
import { ProcessManager } from "./process-manager.js";
import { createBroker } from "./broker.js";
import { META_TOOL_NAMES } from "./meta-tools.js";
import { loadRegistry } from "./registry.js";
import { buildManifest } from "./manifest.js";
import { adoptLegacyConfigDir, APP_NAME } from "./paths.js";
import { loadEnvFile } from "./env-file.js";
import { loadTokenizer, parseTokenizerFlag } from "./tokenizers.js";
import { VERSION, LOG_PREFIX } from "./version.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// The package root, not the cwd: MCP clients may start lazygate inside an untrusted workspace,
// whose .env must not be able to set gateway policy (LAZYGATE_GATEWAY_ALLOW_STDIO, …).
const ENV_FILE = resolve(__dirname, "../.env");

// ─── Subcommand dispatch ────────────────────────────────────────────────────

const SCRIPT_SUBCOMMANDS: Record<string, string> = {
  migrate: resolve(__dirname, "../scripts/migrate.mjs"),
  revert: resolve(__dirname, "../scripts/revert-migration.mjs"),
  benchmark: resolve(__dirname, "../scripts/benchmark.mjs"),
};

async function main(): Promise<void> {
  const [, , subcommand, ...rest] = process.argv;

  if (subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    console.log(
      `lazygate v${VERSION} — Lazy-loading MCP broker and OpenAI Responses gateway\n\n` +
        `Usage:\n` +
        `  lazygate [options]                 Run as a stdio MCP server (default)\n` +
        `  lazygate serve [options]           Run the HTTP/LLM gateway & web UI\n` +
        `  lazygate token <create|list|revoke>\n` +
        `  lazygate secret <set|list|delete>\n` +
        `  lazygate oauth <login|logout> <server>\n` +
        `  lazygate migrate [options]         Import servers/skills from Claude/Cursor/OpenCode\n` +
        `  lazygate revert [options]          Revert migration\n` +
        `  lazygate benchmark [options]       Run token-savings & latency benchmarks\n`
    );
    return;
  }
  if (subcommand === "--version" || subcommand === "-v") {
    console.log(VERSION);
    return;
  }

  const loaded = loadEnvFile(ENV_FILE);
  if (loaded.length) console.error(`${LOG_PREFIX} Loaded ${loaded.join(", ")} from ${ENV_FILE}`);

  if (subcommand && SCRIPT_SUBCOMMANDS[subcommand]) {
    const result = spawnSync(process.execPath, [SCRIPT_SUBCOMMANDS[subcommand], ...rest], { stdio: "inherit" });
    process.exit(result.status ?? 1);
  }

  // Pick up a config directory from before the rename (context-broker → lazygate).
  adoptLegacyConfigDir();

  if (subcommand === "serve" || subcommand === "token" || subcommand === "secret") {
    const cli = await import("./gateway/cli.js");
    await cli.run(subcommand, rest);
    return;
  }

  if (subcommand === "oauth") {
    const { runOauth } = await import("./oauth-cli.js");
    await runOauth(rest);
    return;
  }

  await runStdio();
}

// ─── stdio mode ─────────────────────────────────────────────────────────────

async function runStdio(): Promise<void> {
  const { router, skillRouter, toolIndex, skillHashes, serverConfigs } = loadRegistry(process.argv);

  // Signatures of the servers that opt in with `manifest`, from the learned index (starts nothing).
  const manifest = buildManifest(serverConfigs, toolIndex);
  const server = new Server(
    { name: APP_NAME, version: VERSION },
    { capabilities: { tools: { listChanged: true } }, ...(manifest ? { instructions: manifest } : {}) }
  );

  let connected = false;

  /** Tell the client the tool list changed so it re-fetches and can call tools directly. */
  const notifyToolsChanged = (): void => {
    if (!connected) return;
    server.sendToolListChanged().catch(() => {
      /* transport closed during shutdown */
    });
  };

  const manager = new ProcessManager({
    onToolsChanged: notifyToolsChanged,
    onServerRequest: (_serverName, method, params) => {
      if (method === "roots/list") return server.listRoots(params as never);
      if (method === "sampling/createMessage") return server.createMessage(params as never);
      if (method === "elicitation/create") return server.elicitInput(params as never);
      return Promise.reject(new Error(`Unsupported method: ${method}`));
    },
    reservedToolNames: META_TOOL_NAMES,
    // Learn what each server's tools do, so discover_tools can route by them later.
    onServerTools: (name, tools) => {
      const cfg = router.getConfig(name);
      if (cfg) toolIndex.record(name, cfg, tools);
    },
  });

  const tokenizerFlag = process.argv.indexOf("--tokenizer");
  const tokenizer = await loadTokenizer(
    parseTokenizerFlag(tokenizerFlag !== -1 ? process.argv[tokenizerFlag + 1] : undefined)
  );
  const broker = createBroker({ router, manager, skillRouter, skillHashes, tokenizer });

  server.setRequestHandler(ListToolsRequestSchema, async () => broker.listTools());
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    return broker.callTool(name, args as Record<string, unknown> | undefined);
  });

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    connected = false;
    manager.dispose();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  server.onclose = shutdown;

  // Connect first: auto-activation can take minutes (docker build, OAuth) and
  // notifications require a live transport.
  await server.connect(new StdioServerTransport());
  connected = true;
  console.error(`${LOG_PREFIX} Running on stdio`);

  // Auto-activate servers marked autoActivate: true (in the background)
  for (const [name, cfg] of Object.entries(serverConfigs)) {
    if (!cfg.autoActivate || cfg.disabled) continue;
    manager.activate(name, cfg).catch((err) => {
      console.error(`${LOG_PREFIX} Failed to auto-activate "${name}": ${(err as Error).message}`);
    });
  }
}

main().catch((err) => {
  console.error(`${LOG_PREFIX} ${(err as Error).message}`);
  process.exit(1);
});
