// src/meta-tools.ts
// Meta-tool definitions the broker advertises (13 total), plus their argument schemas.
// Stdio lists 11; gateway-only connect/disconnect are filtered when access.connect is absent.
// Prefer describe_tool / call_tool when the client ignores notifications/tools/list_changed.

import { z } from "zod";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

export const META_TOOLS: Tool[] = [
  {
    name: "discover_tools",
    description:
      "Find which tool servers are available and relevant for a task. " +
      "Call this first when you need a capability you don't have yet. " +
      "A clear match lists call signatures, so call_tool can follow directly.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Describe what you want to do" },
      },
      required: ["query"],
    },
  },
  {
    name: "activate_server",
    description:
      "Load and connect a tool server. Its tools stay off tools/list by default — " +
      "use describe_tool for a schema and call_tool to invoke (or set expose in servers.json).",
    inputSchema: {
      type: "object",
      properties: {
        server_name: { type: "string", description: "Name of the server to activate" },
      },
      required: ["server_name"],
    },
  },
  {
    name: "deactivate_server",
    description: "Shut down a tool server to free resources.",
    inputSchema: {
      type: "object",
      properties: {
        server_name: { type: "string", description: "Name of the server to deactivate" },
      },
      required: ["server_name"],
    },
  },
  {
    name: "list_active_servers",
    description: "Show which servers are currently active and their tools.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "describe_tool",
    description:
      "Return one tool's full schema (name, description, inputSchema) from an active server. " +
      "Activates the server if needed. Omit tool to get TypeScript stubs for the server's tool-chain tools.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Server name (from discover_tools / activate_server)" },
        tool: { type: "string", description: "Tool name on that server (omit for tool-chain stubs)" },
      },
      required: ["server"],
    },
  },
  {
    name: "run_chain",
    description:
      "Run a short JavaScript workflow that calls tool-chain tools as servers.<name>.<tool>(args). " +
      "Prefer it for deterministic multi-step work: two or more dependent calls, loops over a list, " +
      "filtering or totalling results. Intermediate results stay in the script; only logs and the " +
      "return value come back, so return just the answer. Use call_tool instead for one lookup, " +
      "an unknown argument shape, or any destructive call. Write the body only: use await and return " +
      "(no imports, require, fetch or fs). Each run is a fresh scope.",
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "JavaScript function body. The value you return is sent back to the model.",
        },
      },
      required: ["code"],
    },
  },
  {
    name: "call_tool",
    description:
      "Call one tool on a server without adding its schema to tools/list. " +
      "Best for a single lookup or action. Activates the server if needed. Use the signature from " +
      "discover_tools (or describe_tool) for the argument shape; an argument error returns the input schema. " +
      "For several dependent calls over the same data, use run_chain.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Server name" },
        tool: { type: "string", description: "Tool name on that server" },
        args: {
          type: "object",
          description: "Arguments for the tool (object; default {})",
        },
        fields: {
          type: "array",
          minItems: 1,
          maxItems: 100,
          items: { type: "string" },
          description:
            "Optional: return only these dot-separated JSON fields (e.g. items.id). The full result stays retrievable via get_result.",
        },
      },
      required: ["server", "tool"],
    },
  },
  {
    name: "get_result",
    description:
      "Retrieve more of an incomplete result returned by call_tool or run_chain. " +
      "Pass the handle from responseOptimization.resultHandle with dot-separated fields (structured results) " +
      "or an offset (text results; continue from nextOffset). Handles are private to this session and expire after a short time.",
    inputSchema: {
      type: "object",
      properties: {
        handle: { type: "string", description: "Opaque handle from responseOptimization.resultHandle" },
        fields: {
          type: "array",
          minItems: 1,
          maxItems: 100,
          items: { type: "string", description: "A dot-separated field path, such as issues.id" },
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Character offset for text handles (default 0)",
        },
        maxTokens: {
          type: "integer",
          minimum: 1,
          maximum: 16000,
          default: 4000,
          description: "Approximate output token limit (default 4000)",
        },
      },
      required: ["handle"],
    },
  },
  {
    name: "discover_skill",
    description:
      "Find the right skill for a task before executing it. " +
      "Call this at the start of any task that produces a file or " +
      "requires specialist knowledge.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What you are trying to do" },
      },
      required: ["query"],
    },
  },
  {
    name: "load_skill",
    description:
      "Load a skill's full instructions into context. " +
      "Pass args when the skill declares prompt.arguments ({{name}} placeholders). " +
      "Also lists bundled files (scripts, templates, references) as skill:// URIs — " +
      "use read_skill_file or resources/read to fetch them.",
    inputSchema: {
      type: "object",
      properties: {
        skill_name: { type: "string", description: "Name returned by discover_skill" },
        args: {
          type: "object",
          description:
            "Optional string arguments for parameterized skills (same as MCP prompts/get). " +
            "Keys match prompt.arguments[].name; values are substituted for {{name}} and context URLs.",
          additionalProperties: { type: "string" },
        },
      },
      required: ["skill_name"],
    },
  },
  {
    name: "read_skill_file",
    description:
      "Read a file bundled with a skill (script, template, reference). " +
      "Paths are relative to the skill directory; prefer URIs from load_skill " +
      "(skill://<name>/<path>). Fallback when the client has no MCP resources support.",
    inputSchema: {
      type: "object",
      properties: {
        skill_name: { type: "string", description: "Skill name" },
        path: {
          type: "string",
          description: "Relative path within the skill (e.g. scripts/helper.py), or a skill:// URI",
        },
      },
      required: ["skill_name", "path"],
    },
  },
  {
    name: "connect_server",
    description:
      "Get a link to connect your account to a server that needs OAuth or an API key " +
      "(gateway mode). Open the link, finish authorizing, then call activate_server.",
    inputSchema: {
      type: "object",
      properties: {
        server_name: { type: "string", description: "Name of the server to connect" },
      },
      required: ["server_name"],
    },
  },
  {
    name: "disconnect_server",
    description:
      "Remove your stored credentials (API key and/or OAuth token) for a server (gateway mode).",
    inputSchema: {
      type: "object",
      properties: {
        server_name: { type: "string", description: "Name of the server to disconnect" },
      },
      required: ["server_name"],
    },
  },
];

/** Meta-tools only useful when BrokerAccess.connect is present (HTTP gateway). */
export const GATEWAY_ONLY_META_TOOL_NAMES = new Set(["connect_server", "disconnect_server"]);

/** Meta-tools advertised in tools/list for this session. */
export function listedMetaTools(includeGateway: boolean): Tool[] {
  if (includeGateway) return META_TOOLS;
  return META_TOOLS.filter((t) => !GATEWAY_ONLY_META_TOOL_NAMES.has(t.name));
}

export const META_TOOL_NAMES = META_TOOLS.map((t) => t.name);

export const QuerySchema = z.object({ query: z.string().min(1, "`query` must be a non-empty string").max(1000, "`query` is too long") });
export const ServerNameSchema = z.object({
  server_name: z.string().min(1, "`server_name` must be a non-empty string"),
});
export const SkillNameSchema = z.object({
  skill_name: z.string().min(1, "`skill_name` must be a non-empty string"),
});
export const LoadSkillSchema = z.object({
  skill_name: z.string().min(1, "`skill_name` must be a non-empty string"),
  args: z.record(z.string(), z.string()).optional(),
});
export const ReadSkillFileSchema = z.object({
  skill_name: z.string().min(1, "`skill_name` must be a non-empty string"),
  path: z.string().min(1, "`path` must be a non-empty string"),
});
export const DescribeToolSchema = z.object({
  server: z.string().min(1, "`server` must be a non-empty string"),
  tool: z.string().min(1, "`tool` must be a non-empty string").optional(),
});
/** Max source size for run_chain (bytes of UTF-8 are checked in the broker as well). */
export const MAX_CODE_BYTES = 64 * 1024;
export const RunChainSchema = z.object({
  code: z
    .string()
    .min(1, "`code` must be a non-empty string")
    .refine((c) => Buffer.byteLength(c, "utf-8") <= MAX_CODE_BYTES, {
      message: `\`code\` exceeds the ${MAX_CODE_BYTES / 1024} KiB limit`,
    }),
});
export const CallToolSchema = z.object({
  server: z.string().min(1, "`server` must be a non-empty string"),
  tool: z.string().min(1, "`tool` must be a non-empty string"),
  args: z.record(z.string(), z.unknown()).optional().default({}),
  fields: z.array(z.string().min(1).max(256)).min(1).max(100).optional(),
});
export const GetResultSchema = z.object({
  handle: z.string().min(1).max(128),
  fields: z.array(z.string().min(1).max(256)).min(1).max(100).optional(),
  offset: z.number().int().min(0).max(1_000_000_000).optional(),
  maxTokens: z.number().int().positive().max(16_000).default(4_000),
});
