// src/gateway/private-file.ts
// Small helpers for gateway state files: 0700 directories, 0600 files, atomic writes.

import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "fs";
import { randomBytes } from "crypto";
import { dirname } from "path";

export function writePrivateJson(path: string, data: unknown): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const payload = JSON.stringify(data, null, 2) + "\n";
  const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, payload, 0, "utf-8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* best effort */
    }
    throw err;
  }
}

/** Read JSON; returns `fallback` for a missing or unreadable file. Warns when the file is group/world accessible. */
export function readPrivateJson<T>(path: string, fallback: T, label: string): T {
  if (!existsSync(path)) return fallback;
  try {
    const lst = lstatSync(path);
    if (lst.isSymbolicLink()) {
      console.error(`[lazygate] warning: refusing symlinked ${label} (${path})`);
      return fallback;
    }
    if (process.platform !== "win32" && (lst.mode & 0o077) !== 0) {
      console.error(`[lazygate] warning: ${label} (${path}) is accessible by other users — run: chmod 600 ${path}`);
    }
    const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      return JSON.parse(readFileSync(fd, "utf-8")) as T;
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    console.error(`[lazygate] could not read ${label} (${path}): ${(err as Error).message}`);
    return fallback;
  }
}

export function fileMtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

export function fileStamp(path: string): string {
  try {
    const st = statSync(path);
    return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
  } catch {
    return "";
  }
}

export function ensurePrivateMode(path: string): void {
  try {
    if (process.platform !== "win32") chmodSync(path, 0o600);
  } catch {
    /* best effort */
  }
}
