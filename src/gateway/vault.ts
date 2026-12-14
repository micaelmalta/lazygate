// src/gateway/vault.ts
// Per-user credentials entered through the web UI, encrypted at rest (AES-256-GCM).
//
// Key resolution (never write a new vault.key beside vault.json when serving):
//   1. LAZYGATE_VAULT_KEY (base64, 32 bytes) — preferred; never writes vault.key
//   2. Existing 0600 `vault.key` next to the data — backward compatible (read only)
//   3. Otherwise an ephemeral in-memory key for this process (credentials won't decrypt
//      after restart unless env or an existing vault.key is provided)
//
// Each value is bound to its user/server/field, so a stored value can't be moved to another user.
// Credentials sent as request headers always take precedence over stored ones.

import { createCipheriv, createDecipheriv, randomBytes } from "crypto";
import { existsSync, readFileSync } from "fs";
import { resolve } from "path";
import { fileStamp, readPrivateJson, writePrivateJson } from "./private-file.js";
import type { UserCredentials } from "./credentials.js";

type VaultFile = Record<string, Record<string, Record<string, string>>>;

export type VaultKeySource = "env" | "file" | "ephemeral";

export class UserVault {
  private data: VaultFile = {};
  private stamp = "";
  private key?: Buffer;
  private keySource?: VaultKeySource;
  readonly path: string;
  private readonly keyPath: string;

  constructor(
    private readonly dir: string,
    private readonly env: NodeJS.ProcessEnv = process.env
  ) {
    this.path = resolve(dir, "vault.json");
    this.keyPath = resolve(dir, "vault.key");
  }

  /** How the encryption key was resolved (after first use). */
  getKeySource(): VaultKeySource {
    this.getKey();
    return this.keySource!;
  }

  private getKey(): Buffer {
    if (this.key) return this.key;
    const fromEnv = this.env.LAZYGATE_VAULT_KEY;
    let key: Buffer;
    let source: VaultKeySource;
    if (fromEnv) {
      // Env wins: do not create or touch vault.key beside the ciphertext.
      key = Buffer.from(fromEnv, "base64");
      source = "env";
    } else if (existsSync(this.keyPath)) {
      // Compat only — never write a new vault.key next to the data.
      key = Buffer.from(readFileSync(this.keyPath, "utf-8").trim(), "base64");
      source = "file";
    } else {
      key = randomBytes(32);
      source = "ephemeral";
    }
    if (key.length !== 32) throw new Error("Vault key must be 32 bytes (base64)");
    this.key = key;
    this.keySource = source;
    return key;
  }

  private load(): VaultFile {
    const s = fileStamp(this.path);
    if (s !== this.stamp) {
      this.data = readPrivateJson<VaultFile>(this.path, {}, "credential vault");
      this.stamp = s;
    }
    return this.data;
  }

  private previousKey(): Buffer | undefined {
    const raw = this.env.LAZYGATE_VAULT_KEY_PREVIOUS;
    if (!raw) return undefined;
    const buf = Buffer.from(raw, "base64");
    return buf.length === 32 ? buf : undefined;
  }

  private seal(plain: string, aad: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.getKey(), iv);
    c.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([c.update(plain, "utf-8"), c.final()]);
    return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
  }

  private open(sealed: string, aad: string): string | undefined {
    const parts = sealed.split(".");
    if (parts.length !== 4) return undefined;
    const [v, iv, tag, ct] = parts;
    if (v !== "v1" || !iv || !tag || ct === undefined) return undefined;
    const ivBuf = Buffer.from(iv, "base64url");
    const tagBuf = Buffer.from(tag, "base64url");
    if (ivBuf.length !== 12 || tagBuf.length !== 16) return undefined;
    // A misconfigured key fails closed (credentials are simply not returned), as it did on main.
    let primary: Buffer;
    try {
      primary = this.getKey();
    } catch {
      return undefined;
    }
    const keys = [primary];
    const prev = this.previousKey();
    if (prev) keys.push(prev);
    for (const key of keys) {
      try {
        const d = createDecipheriv("aes-256-gcm", key, ivBuf, { authTagLength: 16 });
        d.setAAD(Buffer.from(aad));
        d.setAuthTag(tagBuf);
        return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf-8");
      } catch {
        /* try next key */
      }
    }
    return undefined; // wrong key or tampered
  }

  private static aad = (user: string, server: string, field: string) => `${user}\0${server}\0${field}`;

  /** All stored credentials for a user, decrypted (field names lower-case). */
  get(user: string): UserCredentials {
    const out: UserCredentials = new Map();
    const all = this.load();
    const mine = Object.hasOwn(all, user) ? all[user] : undefined;
    if (!mine) return out;
    for (const [server, fields] of Object.entries(mine)) {
      const plain: Record<string, string> = {};
      for (const [field, sealed] of Object.entries(fields)) {
        const v = this.open(sealed, UserVault.aad(user, server, field));
        if (v !== undefined) plain[field] = v;
      }
      if (Object.keys(plain).length) out.set(server, plain);
    }
    return out;
  }

  /** Which fields are stored per server — never the values. */
  list(user: string): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    const all = this.load();
    const mine = Object.hasOwn(all, user) ? all[user] : {};
    for (const [server, fields] of Object.entries(mine)) out[server] = Object.keys(fields).sort();
    return out;
  }

  set(user: string, server: string, field: string, value: string): void {
    const f = field.toLowerCase();
    const all = structuredClone(this.load());
    ((all[user] ??= {})[server] ??= {})[f] = this.seal(value, UserVault.aad(user, server, f));
    writePrivateJson(this.path, all);
    this.stamp = "";
  }

  delete(user: string, server: string, field: string): boolean {
    const f = field.toLowerCase();
    const all = structuredClone(this.load());
    if (!all[user]?.[server]?.[f]) return false;
    delete all[user][server][f];
    if (!Object.keys(all[user][server]).length) delete all[user][server];
    if (!Object.keys(all[user]).length) delete all[user];
    writePrivateJson(this.path, all);
    this.stamp = "";
    return true;
  }

  /**
   * Move every user's sealed credentials from `from` → `to` (re-seal with new AAD).
   * No-op when names match. Throws if `to` already has fields for any user.
   */
  renameServer(from: string, to: string): void {
    if (from === to) return;
    const all = structuredClone(this.load());
    let changed = false;
    for (const [user, servers] of Object.entries(all)) {
      const sealed = servers[from];
      if (!sealed) continue;
      if (servers[to] && Object.keys(servers[to]).length) {
        throw new Error(`Vault already has credentials for "${to}" (user ${user})`);
      }
      const moved: Record<string, string> = {};
      for (const [field, blob] of Object.entries(sealed)) {
        const plain = this.open(blob, UserVault.aad(user, from, field));
        if (plain === undefined) {
          throw new Error(`Cannot rename vault credentials for "${from}" (user ${user}): decryption failed (check LAZYGATE_VAULT_KEY)`);
        }
        moved[field] = this.seal(plain, UserVault.aad(user, to, field));
      }
      delete servers[from];
      if (Object.keys(moved).length) servers[to] = moved;
      if (!Object.keys(servers).length) delete all[user];
      changed = true;
    }
    if (!changed) return;
    writePrivateJson(this.path, all);
    this.stamp = "";
  }
}

/** Header-sent credentials win over stored ones, field by field. */
export function mergeCreds(stored: UserCredentials, sent: UserCredentials): UserCredentials {
  const out: UserCredentials = new Map();
  for (const src of [stored, sent]) {
    for (const [server, fields] of src) out.set(server, { ...(out.get(server) ?? {}), ...fields });
  }
  return out;
}
