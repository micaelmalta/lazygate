// src/gateway/http-util.ts
// Small HTTP helpers shared by the MCP endpoint and the web UI.

import type { IncomingMessage, ServerResponse } from "http";

export class PayloadTooLargeError extends Error {
  readonly status = 413;
  constructor(message = "Request body too large") {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

export async function readRawBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<string> {
  const clHeader = req.headers["content-length"];
  const cl = typeof clHeader === "string" ? Number(clHeader) : NaN;
  if (Number.isFinite(cl) && cl > maxBytes) {
    req.destroy();
    throw new PayloadTooLargeError();
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) {
      req.destroy();
      throw new PayloadTooLargeError();
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

export async function readBody(req: IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  const text = await readRawBody(req, maxBytes);
  return text ? JSON.parse(text) : undefined;
}
