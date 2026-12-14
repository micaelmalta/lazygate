// src/tool-index.ts
// Persistent index of each server's tool names/descriptions, learned on first activation.
// Lets discover_tools route by what a server's tools actually do — including for servers
// whose configured description is generic (e.g. migrated ones) and that are not running.

import { randomBytes } from "crypto";
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, statSync } from "fs";
import { dirname } from "path";
import type { ServerConfig } from "./router.js";
import { LOG_PREFIX } from "./version.js";
import { compactSignature } from "./tool-chain/stubs.js";

export interface IndexedTool {
  name: string;
  description: string;
  /** Compact argument signature learned from the tool's input schema (bounded; may end in "…"). */
  signature?: string;
}

interface Entry {
  /** Hash of the spawn/connect inputs; a changed server invalidates its index. */
  sig: string;
  tools: IndexedTool[];
}

const MAX_TOOLS_PER_SERVER = 200;
const MAX_DESCRIPTION_CHARS = 200;

function fileStamp(path: string): string {
  try {
    const st = statSync(path);
    return st ? `${st.ino ?? 0}:${st.size ?? 0}:${st.mtimeMs}:${st.ctimeMs ?? 0}` : "";
  } catch {
    return "";
  }
}

export function serverSignature(cfg: ServerConfig): string {
  return JSON.stringify([cfg.command ?? null, cfg.args ?? [], cfg.url ?? null]);
}

/** Searchable text for one server: tool names (split on _ and -) plus descriptions. */
export function toolText(tools: IndexedTool[]): string {
  return tools
    .map((t) => `${t.name.replace(/[_-]+/g, " ")} ${t.description}`)
    .join(" ");
}

export class ToolIndex {
  private data: Record<string, Entry> = {};
  private fileStampStr = "__init__";
  /** Bumped when the file is re-read from disk (another process may have changed anything). */
  private epoch = 0;
  /** Per-server change stamp from one global counter, so stamps never repeat; see {@link revision}. */
  private readonly revisions = new Map<string, number>();
  private stamp = 0;

  /** @param path JSON file to persist to; omit for a purely in-memory index. */
  constructor(private readonly path?: string) {
    this.ensureLoaded();
  }

  /**
   * Re-read when the on-disk file changed (another process wrote tool-index.json).
   * Avoids last-writer-wins blind overwrite of external updates.
   */
  private ensureLoaded(): void {
    if (!this.path) return;
    const s = fileStamp(this.path);
    if (s === this.fileStampStr) return;
    this.epoch += 1;
    if (!existsSync(this.path)) {
      this.data = {};
      this.fileStampStr = s;
      return;
    }
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf-8")) as Record<string, Entry>;
      this.data = raw && typeof raw === "object" ? raw : {};
    } catch {
      /* corrupt cache — rebuilt as servers are activated */
      this.data = {};
    }
    this.fileStampStr = s;
  }

  /**
   * Opaque version of a server's indexed tools. It changes whenever `record` stores different tools,
   * the server is renamed, or the file was re-read after an outside write, so a cache keyed on it
   * stays correct even if a tool object were edited in place (no per-query hashing of descriptions).
   */
  revision(name: string): string {
    this.ensureLoaded();
    return `${this.epoch}.${this.revisions.get(name) ?? 0}`;
  }

  private bump(name: string): void {
    this.revisions.set(name, (this.stamp += 1));
  }

  /** Indexed tools for a server, or [] if unknown or stale (config changed). */
  get(name: string, cfg: ServerConfig): IndexedTool[] {
    this.ensureLoaded();
    const e = Object.hasOwn(this.data, name) ? this.data[name] : undefined;
    return e && e.sig === serverSignature(cfg) ? e.tools : [];
  }

  /**
   * Servers whose (fresh) index contains an exact tool name.
   * Used for auto-activation when the client calls a known tool by name.
   */
  findServersWithTool(toolName: string, servers: Record<string, ServerConfig>): string[] {
    this.ensureLoaded();
    const hits: string[] = [];
    for (const [name, cfg] of Object.entries(servers)) {
      if (this.get(name, cfg).some((t) => t.name === toolName)) hits.push(name);
    }
    return hits;
  }

  /** Move a cached entry when a catalog server is renamed. */
  rename(from: string, to: string): void {
    if (from === to) return;
    this.ensureLoaded();
    if (!Object.hasOwn(this.data, from)) return;
    if (Object.hasOwn(this.data, to)) delete this.data[to];
    this.data[to] = this.data[from]!;
    delete this.data[from];
    this.bump(from);
    this.bump(to);
    this.save();
  }

  /** Remember a server's tools. Returns true when the stored index changed. */
  record(
    name: string,
    cfg: ServerConfig,
    tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown>; signature?: string }>
  ): boolean {
    this.ensureLoaded();
    const entry: Entry = {
      sig: serverSignature(cfg),
      tools: tools.slice(0, MAX_TOOLS_PER_SERVER).map((t) => {
        const signature = t.signature ?? (t.inputSchema ? compactSignature({ name: t.name, inputSchema: t.inputSchema }) : undefined);
        return {
          name: t.name,
          description: (t.description ?? "").slice(0, MAX_DESCRIPTION_CHARS),
          ...(signature ? { signature } : {}),
        };
      }),
    };
    if (JSON.stringify(this.data[name]) === JSON.stringify(entry)) return false;
    this.data[name] = entry;
    this.bump(name);
    this.save();
    return true;
  }

  private save(): void {
    if (!this.path) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.data, null, 2) + "\n");
      renameSync(tmp, this.path);
      this.fileStampStr = fileStamp(this.path);
    } catch (err) {
      console.error(`${LOG_PREFIX} could not write tool index: ${(err as Error).message}`);
    }
  }
}
