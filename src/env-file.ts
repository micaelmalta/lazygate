// src/env-file.ts
// Load a dotenv file into the environment at startup.

import { readFileSync, statSync } from "fs";
import { parseEnv } from "util";

/**
 * Copy variables from a dotenv file into `env`. Variables already set (even to "") win over the
 * file. A missing file is not an error. Returns the names that were set.
 */
export function loadEnvFile(path: string, env: NodeJS.ProcessEnv = process.env): string[] {
  let text: string;
  try {
    if (process.platform !== "win32") {
      const mode = statSync(path).mode & 0o077;
      if (mode !== 0) {
        console.error(`[lazygate] warning: ${path} is accessible by other users — run: chmod 600 ${path}`);
      }
    }
    text = readFileSync(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const loaded: string[] = [];
  for (const [name, value] of Object.entries(parseEnv(text))) {
    if (Object.hasOwn(env, name) || value === undefined) continue;
    env[name] = value;
    loaded.push(name);
  }
  return loaded;
}
