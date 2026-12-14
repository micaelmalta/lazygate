// src/ssrf.ts
// Block fetches to private / link-local addresses after DNS resolution.
// Prefer HTTPS; allow plain HTTP only to loopback (local OAuth / MCP).

import { lookup } from "dns/promises";
import { isIP } from "net";
import http from "http";
import https from "https";

export type UnsafeUrlReason = "invalid_url" | "protocol" | "dns" | "loopback" | "metadata" | "private";

export class UnsafeUrlError extends Error {
  readonly reason: UnsafeUrlReason;
  constructor(message: string, reason: UnsafeUrlReason = "private") {
    super(message);
    this.name = "UnsafeUrlError";
    this.reason = reason;
  }
}

function parseIpv6(ip: string): bigint | undefined {
  const v = normalizeIp(ip).split("%")[0]!;
  if (!v.includes(":")) return undefined;
  let normalized = v;
  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1 or ::127.0.0.1)
  const lastColon = normalized.lastIndexOf(":");
  const tail = normalized.slice(lastColon + 1);
  if (tail.includes(".")) {
    if (isIP(tail) !== 4) return undefined;
    const octets = tail.split(".").map(Number);
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] !== undefined ? (halves[1] ? halves[1].split(":") : []) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return undefined;
  const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (groups.length !== 8) return undefined;
  let out = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return undefined;
    out = (out << 16n) | BigInt(parseInt(g, 16));
  }
  return out;
}

function ipv4FromUint32(n: bigint): string {
  return [Number((n >> 24n) & 0xffn), Number((n >> 16n) & 0xffn), Number((n >> 8n) & 0xffn), Number(n & 0xffn)].join(".");
}

function embeddedIpv4(ip: string): string | undefined {
  const v6 = parseIpv6(ip);
  if (v6 === undefined) return undefined;
  const prefix96 = v6 >> 32n;
  // ::ffff:0:0/96 (IPv4-mapped), ::/96 (IPv4-compatible, excluding :: and ::1), ::ffff:0:0:0/96 (IPv4-translated), 64:ff9b::/96 (NAT64)
  if (prefix96 === 0xffffn || (prefix96 === 0n && v6 > 1n) || prefix96 === 0xffff_0000_0000n || prefix96 === 0x0064_ff9b_0000_0000_0000_0000n) {
    return ipv4FromUint32(v6 & 0xffff_ffffn);
  }
  // 2002::/16 (6to4 embeds IPv4 in bits 16..47)
  if ((v6 >> 112n) === 0x2002n) {
    return ipv4FromUint32((v6 >> 80n) & 0xffff_ffffn);
  }
  return undefined;
}

/** True for 127.0.0.0/8 and ::1 (including IPv4-mapped/compatible). */
export function isLoopbackAddress(ip: string): boolean {
  const mapped = embeddedIpv4(ip);
  if (mapped) return isLoopbackAddress(mapped);
  const v = normalizeIp(ip);
  if (v.includes(":")) {
    return parseIpv6(v) === 1n;
  }
  if (isIP(v) !== 4) return false;
  return Number(v.split(".")[0]) === 127;
}

function isMetadataAddress(ip: string): boolean {
  const mapped = embeddedIpv4(ip);
  if (mapped) return isMetadataAddress(mapped);
  const v = normalizeIp(ip);
  if (v.includes(":")) {
    const v6 = parseIpv6(v);
    if (v6 === undefined) return false;
    // fe80::/10 link-local and fd00:ec2::254 (AWS IPv6 metadata)
    if ((v6 >> 118n) === 0x3fan) return true;
    return v6 === 0xfd00_0ec2_0000_0000_0000_0000_0000_0254n;
  }
  if (isIP(v) !== 4) return false;
  const [a, b] = v.split(".").map(Number);
  // 169.254.0.0/16 (AWS/GCP/Azure/ECS metadata & link-local) and 100.100.100.200 (Alibaba metadata)
  return (a === 169 && b === 254) || v === "100.100.100.200";
}

/** Private, link-local, unspecified, multicast, or special-purpose (not loopback). */
export function isPrivateOrLinkLocal(ip: string): boolean {
  const mapped = embeddedIpv4(ip);
  if (mapped) return isPrivateOrLinkLocal(mapped);
  const v = normalizeIp(ip);
  if (v.includes(":")) {
    const v6 = parseIpv6(v);
    if (v6 === undefined) return true;
    if (v6 === 0n) return true; // :: unspecified
    if ((v6 >> 118n) === 0x3fan) return true; // fe80::/10 link-local
    if ((v6 >> 121n) === 0x7en) return true; // fc00::/7 unique-local
    if ((v6 >> 118n) === 0x3fbn) return true; // fec0::/10 deprecated site-local
    if ((v6 >> 120n) === 0xffn) return true; // ff00::/8 multicast
    if ((v6 >> 96n) === 0x2001_0000n) return true; // 2001::/32 Teredo
    if ((v6 >> 80n) === 0x0064_ff9b_0001n) return true; // 64:ff9b:1::/48 local-use NAT64
    return false;
  }
  if (isIP(v) !== 4) return true;
  const [a, b] = v.split(".").map(Number);
  if (isPrivateIPv4(v)) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 0) return true; // 0.0.0.0/8 this-network
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast (224.0.0.0/4) & reserved/broadcast (240.0.0.0/4)
  return false;
}

function isPrivateIPv4(ip: string): boolean {
  if (isIP(ip) !== 4) return false;
  const [first, second] = ip.split(".").map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

function normalizeIp(ip: string): string {
  return ip.toLowerCase().replace(/^\[|\]$/g, "");
}

export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "127.0.0.1" || h === "::1";
}

export interface SafeUrlOptions {
  /**
   * Allow https targets that resolve to private (RFC 1918 / ULA / CGNAT) or link-local
   * addresses. Cloud metadata (169.254.0.0/16, fe80::/10) stays blocked unless this is set,
   * and 169.254.169.254 / fd00:ec2::254 stay blocked always.
   */
  allowPrivate?: boolean;
  privateOrigins?: readonly string[];
}

export interface ResolvedTarget {
  url: URL;
  /** The address the connection must use (DNS answer already validated). */
  address: string;
  family: 4 | 6;
}

const ALWAYS_BLOCKED = new Set(["169.254.169.254", "fd00:ec2::254"]);

/**
 * Parse, resolve and validate a URL for outbound fetch.
 * - Prefer https; http only for loopback hostnames.
 * - After DNS, block private/link-local unless the hostname was already loopback
 *   (or `allowPrivate` is set for that caller).
 * Returns the validated address so the caller can pin the connection to it.
 */
export async function resolveSafeUrl(urlString: string, opts: SafeUrlOptions = {}): Promise<ResolvedTarget> {
  let url: URL;
  try {
    url = new URL(urlString);
  } catch {
    throw new UnsafeUrlError(`Invalid URL: ${urlString}`, "invalid_url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UnsafeUrlError(`Refusing non-HTTP(S) URL (${url.protocol})`, "protocol");
  }

  const loopbackHost = isLoopbackHostname(url.hostname);
  if (url.protocol === "http:" && !loopbackHost) {
    throw new UnsafeUrlError(`Refusing non-HTTPS URL to ${url.hostname} (use https)`, "protocol");
  }

  const host = url.hostname.replace(/^\[|\]$/g, "");
  let records: { address: string; family: number }[];
  if (isIP(host)) {
    records = [{ address: host, family: isIP(host) }];
  } else {
    try {
      records = await lookup(host, { all: true, verbatim: true });
      if (!records.length) throw new Error("empty DNS answer");
    } catch (err) {
      throw new UnsafeUrlError(`DNS lookup failed for ${host}: ${(err as Error).message}`, "dns");
    }
  }

  for (const r of records) {
    const address = r.address;
    if (loopbackHost) {
      if (!isLoopbackAddress(address)) {
        throw new UnsafeUrlError(`Loopback host ${host} resolved to non-loopback ${address}`, "loopback");
      }
      continue;
    }

    const bare = embeddedIpv4(address) ?? normalizeIp(address);
    if (isMetadataAddress(bare)) {
      throw new UnsafeUrlError(`Refusing URL resolving to cloud metadata address (${address})`, "metadata");
    }
    if (isLoopbackAddress(address)) {
      throw new UnsafeUrlError(`Refusing URL resolving to loopback address (${address})`, "loopback");
    }
    const trustedPrivateOrigin = url.protocol === "https:" &&
      opts.privateOrigins?.includes(url.origin) && isPrivateIPv4(bare);
    if (isPrivateOrLinkLocal(bare) && !opts.allowPrivate && !trustedPrivateOrigin) {
      throw new UnsafeUrlError(`Refusing URL resolving to private/link-local address (${address})`, "private");
    }
  }

  const first = records[0]!;
  return { url, address: first.address, family: isIP(first.address) === 6 ? 6 : 4 };
}

export async function assertSafeUrl(urlString: string, opts: SafeUrlOptions = {}): Promise<URL> {
  return (await resolveSafeUrl(urlString, opts)).url;
}

/**
 * Require token_endpoint to share origin with the authorization server / issuer,
 * or with the authorization_endpoint when the AS hosts authorize+token on a
 * different site than the issuer (Slack: issuer mcp.slack.com, token slack.com).
 */
export function assertTokenEndpointMatchesIssuer(
  tokenEndpoint: string,
  issuerOrAsUrl: string,
  authorizationEndpoint?: string
): void {
  let token: URL;
  let issuer: URL;
  try {
    token = new URL(tokenEndpoint);
    issuer = new URL(issuerOrAsUrl);
  } catch {
    throw new UnsafeUrlError("Invalid token_endpoint or issuer URL");
  }
  if (token.origin === issuer.origin) return;
  if (authorizationEndpoint) {
    try {
      const auth = new URL(authorizationEndpoint);
      if (token.origin === auth.origin) return;
    } catch {
      throw new UnsafeUrlError("Invalid authorization_endpoint URL");
    }
  }
  throw new UnsafeUrlError(
    `token_endpoint origin (${token.origin}) must match authorization server (${issuer.origin})` +
      (authorizationEndpoint ? ` or authorization_endpoint` : "")
  );
}

/**
 * fetch with redirect: "manual" and SSRF checks on the request URL.
 * Callers that need redirects must re-validate Location and call again.
 */
export async function safeFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const href = typeof input === "string" ? input : input.href;
  const headers: Record<string, string> = {};
  if (init?.headers) {
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
  }
  let body: string | Buffer | undefined;
  if (typeof init?.body === "string" || Buffer.isBuffer(init?.body)) {
    body = init.body;
  } else if (init?.body instanceof Uint8Array) {
    body = Buffer.from(init.body);
  } else if (init?.body != null) {
    body = String(init.body);
  }
  return pinnedFetch(href, {
    method: init?.method,
    headers,
    body,
    signal: init?.signal ?? undefined,
  });
}

const PINNED_MAX_BYTES = 4 * 1024 * 1024;

/**
 * fetch-like request that connects to the address validated by {@link resolveSafeUrl} instead of
 * resolving the hostname a second time (closes the DNS-rebinding window). The Host header and
 * TLS SNI/certificate checks still use the original hostname. Redirects are never followed.
 */
export async function pinnedFetch(
  urlString: string,
  init: { method?: string; headers?: Record<string, string>; body?: string | Buffer; signal?: AbortSignal } = {},
  opts: SafeUrlOptions & { maxBytes?: number } = {}
): Promise<Response> {
  const target = await resolveSafeUrl(urlString, opts);
  const { url, address, family } = target;
  const mod = url.protocol === "https:" ? https : http;
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const signal = init.signal ?? AbortSignal.timeout(30_000);
  const maxBytes = opts.maxBytes ?? PINNED_MAX_BYTES;

  return new Promise<Response>((resolve, reject) => {
    const req = mod.request(
      {
        protocol: url.protocol,
        hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method: init.method ?? "GET",
        agent: false,
        headers: init.headers,
        signal,
        // Pin: every connection attempt uses the validated address.
        lookup: ((_host: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) => {
          if (options?.all) cb(null, [{ address, family }]);
          else cb(null, address, family);
        }) as never,
        ...(url.protocol === "https:" && !isIP(hostname) ? { servername: hostname } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > maxBytes) {
            req.destroy(new Error("Response body too large"));
            return;
          }
          chunks.push(c);
        });
        res.on("error", reject);
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
            else if (v !== undefined) headers.set(k, v);
          }
          const noBody = status === 204 || status === 205 || status === 304 || (status >= 100 && status < 200);
          resolve(new Response(noBody ? null : Buffer.concat(chunks), { status: status < 200 ? 200 : status, headers }));
        });
      }
    );
    req.on("error", reject);
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}
