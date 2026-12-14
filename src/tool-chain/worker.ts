// src/tool-chain/worker.ts
// Worker-thread entry point for QuickJS sandbox execution so synchronous CPU/microtask
// loops never block the main gateway/broker event loop.

import { parentPort, workerData } from "worker_threads";
import { runCodeInProcess, type CodeBinding, type RunLimits } from "./sandbox.js";

interface WorkerInit {
  code: string;
  bindings: CodeBinding[];
  limits?: Partial<RunLimits>;
}

const init = workerData as WorkerInit;
const port = parentPort;
if (!port) {
  throw new Error("tool-chain worker must be started as a worker_threads Worker");
}

let nextCallId = 1;
const pendingCalls = new Map<
  number,
  { resolve: (v: { value: unknown; failed: boolean }) => void; reject: (err: Error) => void }
>();

port.on("message", (msg: { type?: string; id?: number; outcome?: { value: unknown; failed: boolean }; error?: string }) => {
  if (!msg || typeof msg !== "object" || typeof msg.id !== "number") return;
  const entry = pendingCalls.get(msg.id);
  if (!entry) return;
  pendingCalls.delete(msg.id);
  if (msg.type === "callResult" && msg.outcome) {
    entry.resolve(msg.outcome);
  } else {
    entry.reject(new Error(msg.error ?? "host tool call failed"));
  }
});

void runCodeInProcess({
  code: init.code,
  bindings: init.bindings,
  limits: init.limits,
  callTool: (server, tool, args, timeoutMs) =>
    new Promise((resolve, reject) => {
      const id = nextCallId++;
      pendingCalls.set(id, { resolve, reject });
      port.postMessage({ type: "call", id, server, tool, args, timeoutMs });
    }),
}).then(
  (output) => {
    port.postMessage({ type: "done", output });
  },
  (err) => {
    port.postMessage({ type: "fatal", error: (err as Error).message });
  }
);
