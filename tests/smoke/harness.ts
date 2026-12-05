// Shared harness for the browser specs: one backend per spec process.
//
// Each spec calls startServer() in its beforeAll; the backend is the real
// app (server/src/app.ts) on a random loopback port against a fresh temp
// SQLite file seeded with the fictional fixtures, serving the built dist/
// bundle. Nothing real is touched: no history.db, no GOWA, no model call.
import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

export const PASSWORD = "synthetic-browser-smoke-pw";

export type SmokeServer = { base: string; child: ChildProcess };

/** Start the backend and resolve once it prints its URL. It does NOT run
 *  first-run setup: a spec that needs an admin password calls setupAdmin(),
 *  a spec that tests the setup form must not.
 *
 *  `extraEnv` lets a spec pin deployment-style environment (e.g. a
 *  DIGEST_* model var) for the spawned backend only. */
export async function startServer(extraEnv: Record<string, string> = {}): Promise<SmokeServer> {
  const script = join(HERE, "server.ts");
  // Named `child`, not `process`: a local `process` would shadow the global
  // and make `process.env` a temporal-dead-zone error before spawn runs.
  const child = spawn("bun", ["run", script], {
    cwd: join(HERE, "..", ".."),
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NODE_ENV: "test", ...extraEnv },
  });
  const base = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("smoke backend did not start in 30s")), 30_000);
    let buffered = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      buffered += chunk.toString();
      const line = buffered.split("\n").find((l) => l.includes('"base"'));
      if (!line) return;
      clearTimeout(timer);
      try {
        resolve((JSON.parse(line) as { base: string }).base);
      } catch (err) {
        reject(err);
      }
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      process.stderr.write(`[smoke-backend] ${chunk.toString()}`);
    });
    child.on("exit", (code) => reject(new Error(`smoke backend exited early (${code})`)));
  });
  return { base, child };
}

/** Create the admin password through the same API the setup form posts to. */
export async function setupAdmin(base: string, password: string): Promise<void> {
  const res = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password }),
  });
  if (!res.ok) throw new Error(`smoke backend setup failed (${res.status})`);
}

export function stopServer(server: SmokeServer): void {
  server.child.kill("SIGTERM");
}
