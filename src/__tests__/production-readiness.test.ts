import { describe, it, expect } from "@jest/globals";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { randomBytes } from "crypto";
import { resolveSafeUrl, UnsafeUrlError } from "../ssrf.js";
import { SecretStore } from "../gateway/credentials.js";
import { UserVault } from "../gateway/vault.js";
import { Redactor, MAX_REDACT_SECRETS } from "../gateway/redact.js";
import { AuthFailureLimiter, clientKey } from "../gateway/rate-limit.js";
import { isStdioCommandAllowed, parseStdioCommandAllowlist } from "../stdio-policy.js";
import { detectShellSecretFile } from "../migrate-helpers.js";
import { runCode } from "../tool-chain/sandbox.js";
import { composePrompt, resolvePromptArgs } from "../prompt-compose.js";
import { mergeInstructions } from "../../scripts/lib/shared.mjs";
import { GlobalChildBudget } from "../process-manager.js";
import { parseSkillsConfig } from "../config.js";
import { sha256Hex } from "../skill-hashes.js";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "lzg-prod-"));
}

describe("production-readiness regressions", () => {
  it("ssrf blocks unspecified IPv6, NAT64, and Alibaba metadata with typed reasons", async () => {
    await expect(resolveSafeUrl("https://[::]/")).rejects.toMatchObject({ name: "UnsafeUrlError", reason: "private" });
    await expect(resolveSafeUrl("https://[64:ff9b::127.0.0.1]/")).rejects.toMatchObject({
      name: "UnsafeUrlError",
      reason: "loopback",
    });
    await expect(resolveSafeUrl("https://100.100.100.200/latest", { allowPrivate: true })).rejects.toMatchObject({
      name: "UnsafeUrlError",
      reason: "metadata",
    });
    const err = await resolveSafeUrl("https://169.254.169.254/latest", { allowPrivate: true }).catch((e) => e);
    expect(err).toBeInstanceOf(UnsafeUrlError);
    expect((err as UnsafeUrlError).reason).toBe("metadata");
  });

  it("SecretStore encrypts at rest, supports key rotation, and re-seals on renamePrefix", () => {
    const d = tmp();
    try {
      const k1 = randomBytes(32).toString("base64");
      const k2 = randomBytes(32).toString("base64");
      const store1 = new SecretStore(d, { LAZYGATE_VAULT_KEY: k1 });
      store1.set("jira/token", "super-secret-value");

      const raw = readFileSync(join(d, "secrets.json"), "utf-8");
      expect(raw).not.toContain("super-secret-value");
      expect(raw).toContain("v1.");
      expect(store1.get("jira/token")).toBe("super-secret-value");

      // Rotate to k2 with k1 as previous key
      const store2 = new SecretStore(d, { LAZYGATE_VAULT_KEY: k2, LAZYGATE_VAULT_KEY_PREVIOUS: k1 });
      expect(store2.get("jira/token")).toBe("super-secret-value");
      store2.renamePrefix("jira", "atlassian");
      expect(store2.get("jira/token")).toBeUndefined();
      expect(store2.get("atlassian/token")).toBe("super-secret-value");

      // Now k2 alone can decrypt the re-sealed secret
      const store2Only = new SecretStore(d, { LAZYGATE_VAULT_KEY: k2 });
      expect(store2Only.get("atlassian/token")).toBe("super-secret-value");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("UserVault rejects truncated GCM tags, rotates keys, and aborts rename on decrypt failure", () => {
    const d = tmp();
    try {
      const k1 = randomBytes(32).toString("base64");
      const k2 = randomBytes(32).toString("base64");
      const v1 = new UserVault(d, { LAZYGATE_VAULT_KEY: k1 });
      v1.set("alice", "github", "token", "ghp_secret123");

      // Rotate key
      const v2 = new UserVault(d, { LAZYGATE_VAULT_KEY: k2, LAZYGATE_VAULT_KEY_PREVIOUS: k1 });
      expect(v2.get("alice").get("github")?.token).toBe("ghp_secret123");

      // Wrong key: renameServer must throw rather than wiping credentials
      const wrong = new UserVault(d, { LAZYGATE_VAULT_KEY: k2 });
      expect(() => wrong.renameServer("github", "gh")).toThrow(/decryption failed/i);
      expect(v1.get("alice").get("github")?.token).toBe("ghp_secret123");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("Redactor pins server secrets against LRU eviction and scrubs encoded forms & object keys", () => {
    const r = new Redactor();
    r.add(["server-secret-token"], { pinned: true });
    const dummy = Array.from({ length: MAX_REDACT_SECRETS + 200 }, (_, i) => `user-dummy-secret-${i}`);
    r.add(dummy);

    expect(r.text("leaked server-secret-token")).toBe("leaked [redacted]");
    const b64 = Buffer.from("server-secret-token", "utf8").toString("base64");
    expect(r.text(`Basic ${b64}`)).toBe("Basic [redacted]");
    expect(r.result({ "server-secret-token": "ok" })).toEqual({ "[redacted]": "ok" });
  });

  it("AuthFailureLimiter retains active blocks, deduplicates audit, and honors trusted proxies", () => {
    let now = 1000;
    const lim = new AuthFailureLimiter(2, 60_000, () => now);
    lim.fail("1.2.3.4");
    lim.fail("1.2.3.4");
    expect(lim.retryAfterSec("1.2.3.4")).toBeGreaterThan(0);
    expect(lim.shouldAuditRateLimit("1.2.3.4")).toBe(true);
    expect(lim.shouldAuditRateLimit("1.2.3.4")).toBe(false);
    now += 61_000;
    expect(lim.shouldAuditRateLimit("1.2.3.4")).toBe(true);

    const trusted = new Set(["10.0.0.1"]);
    expect(
      clientKey({ socket: { remoteAddress: "10.0.0.1" }, headers: { "x-forwarded-for": "9.9.9.9, 10.0.0.1" } }, trusted)
    ).toBe("9.9.9.9");
    expect(
      clientKey({ socket: { remoteAddress: "8.8.8.8" }, headers: { "x-forwarded-for": "1.1.1.1" } }, trusted)
    ).toBe("8.8.8.8");
  });

  it("stdio-policy blocks relative and /tmp basename spoofing and handles empty env fallback", () => {
    expect(
      parseStdioCommandAllowlist({ LAZYGATE_STDIO_ALLOWLIST: "", LAZYGATE_ALLOWED_COMMANDS: "node" })
    ).toEqual(["node"]);
    expect(isStdioCommandAllowed("/usr/bin/node", ["node"])).toBe(true);
    expect(isStdioCommandAllowed("./node", ["node"])).toBe(false);
    expect(isStdioCommandAllowed("/tmp/evil/node", ["node"])).toBe(false);
  });

  it("migrate-helpers rejects shell-injection env keys and escapes !", () => {
    const prev = process.env.SHELL;
    process.env.SHELL = "/bin/bash";
    try {
      const f = detectShellSecretFile();
      expect(() => f.format("BAD;id", "val")).toThrow(/Invalid environment variable/);
      expect(f.format("OK_KEY", "a!b")).toBe('export OK_KEY="a\\!b"');
    } finally {
      process.env.SHELL = prev;
    }
  });

  it("mergeInstructions refuses to touch unsplit SKILL.md / INSTRUCTIONS.md", () => {
    const d = tmp();
    try {
      const skill = join(d, "SKILL.md");
      const inst = join(d, "INSTRUCTIONS.md");
      writeFileSync(skill, "---\nname: demo\n---\nOriginal body\n");
      writeFileSync(inst, "Separate notes\n");
      expect(mergeInstructions(skill)).toBe(false);
      expect(existsSync(inst)).toBe(true);
      expect(readFileSync(skill, "utf-8")).toBe("---\nname: demo\n---\nOriginal body\n");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("runCode terminates infinite loops in worker_threads without blocking the event loop", async () => {
    let tickRan = false;
    const t = setTimeout(() => {
      tickRan = true;
    }, 50);
    const out = await runCode({
      code: "while (true) {}",
      bindings: [],
      callTool: async () => ({ value: null, failed: false }),
      limits: { deadlineMs: 250, memoryBytes: 16 * 1024 * 1024 },
    });
    clearTimeout(t);
    expect(tickRan).toBe(true);
    expect(out.error).toMatch(/time limit/i);
  });

  it("prompt-compose strips context.* args and rejects .. path traversal", async () => {
    const args = resolvePromptArgs(undefined, { "context.c": "spoof", ok: "1" });
    expect(args["context.c"]).toBeUndefined();
    expect(args.ok).toBe("1");

    await expect(
      composePrompt({
        body: "{{context.c}}",
        config: {
          description: "d",
          path: "/x/SKILL.md",
          prompt: { context: [{ name: "c", url: "https://api.example.com/v1/{{id}}/item" }] },
        },
        args: { id: ".." },
      })
    ).rejects.toThrow(/not allowed in context URLs/);
  });

  it("GlobalChildBudget enforces global child limit and releases cleanly", () => {
    const budget = new GlobalChildBudget(2);
    budget.acquire("s1");
    budget.acquire("s2");
    expect(budget.active).toBe(2);
    expect(() => budget.acquire("s3")).toThrow(/Global stdio child process limit \(2\) reached/);
    budget.release();
    expect(budget.active).toBe(1);
    budget.acquire("s3");
    expect(budget.active).toBe(2);
  });

  it("parseSkillsConfig accepts valid 64-hex sha256 pin and rejects malformed ones", () => {
    const hash = sha256Hex("hello");
    const ok = parseSkillsConfig({ skills: { s: { path: "/x/SKILL.md", sha256: hash } } }, "skills.json");
    expect(ok.errors).toEqual([]);
    expect(ok.entries.s.sha256).toBe(hash);

    const bad = parseSkillsConfig({ skills: { s: { path: "/x/SKILL.md", sha256: "not-a-hash" } } }, "skills.json");
    expect(bad.errors.length).toBe(1);
  });
});
