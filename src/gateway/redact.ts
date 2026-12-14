// src/gateway/redact.ts
// Keeps credential values out of tool results, errors and logs.

const MIN_SECRET_LENGTH = 6; // shorter values would shred ordinary text
/** Cap registered secrets so long-lived sessions cannot grow without bound. */
export const MAX_REDACT_SECRETS = 1000;

export class Redactor {
  /** Insertion-ordered map used as an LRU (delete + set = touch) for per-request secrets. */
  private values = new Map<string, true>();
  /** Non-evictable server/gateway secrets (never evicted by user-supplied headers). */
  private pinned = new Set<string>();
  private sortedCache: string[] | undefined;

  add(values: Iterable<string | undefined>, opts: { pinned?: boolean } = {}): void {
    let dirty = false;
    for (const v of values) {
      if (!v || v.length < MIN_SECRET_LENGTH) continue;
      if (opts.pinned) {
        if (!this.pinned.has(v)) {
          this.pinned.add(v);
          dirty = true;
          // Also index URL-encoded and Base64-encoded forms of pinned secrets.
          const urlEnc = encodeURIComponent(v);
          if (urlEnc !== v && urlEnc.length >= MIN_SECRET_LENGTH) this.pinned.add(urlEnc);
          const b64 = Buffer.from(v, "utf8").toString("base64");
          if (b64 !== v && b64.length >= MIN_SECRET_LENGTH) this.pinned.add(b64);
        }
        continue;
      }
      if (this.pinned.has(v)) continue;
      if (this.values.has(v)) this.values.delete(v);
      this.values.set(v, true);
      dirty = true;
      while (this.values.size > MAX_REDACT_SECRETS) {
        const oldest = this.values.keys().next().value;
        if (oldest === undefined) break;
        this.values.delete(oldest);
      }
    }
    if (dirty) this.sortedCache = undefined;
  }

  /** Number of registered secret values (for tests). */
  get size(): number {
    return this.values.size + this.pinned.size;
  }

  private sortedSecrets(): string[] {
    if (!this.sortedCache) {
      const all = new Set<string>([...this.pinned, ...this.values.keys()]);
      this.sortedCache = [...all].sort((a, b) => b.length - a.length);
    }
    return this.sortedCache;
  }

  text(input: string): string {
    if (this.size === 0) return input;
    let out = input;
    // Longest first so a secret that contains another is replaced whole.
    for (const v of this.sortedSecrets()) {
      if (out.includes(v)) out = out.split(v).join("[redacted]");
    }
    return out;
  }

  /** Deep-redact strings in an MCP tool result (content, structuredContent, _meta, resources). */
  result<T>(result: T): T {
    if (this.size === 0) return result;
    return this.walk(result) as T;
  }

  private walk(value: unknown): unknown {
    if (typeof value === "string") return this.text(value);
    if (Array.isArray(value)) return value.map((v) => this.walk(v));
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[this.text(k)] = this.walk(v);
      }
      return out;
    }
    return value;
  }
}
