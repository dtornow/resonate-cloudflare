import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = await mkdtemp(join(tmpdir(), "resonate-e2e-"));
const server = spawn(process.execPath, [
  "node_modules/wrangler/bin/wrangler.js", "dev",
  "-c", "src/resonate/test/wrangler.e2e.jsonc",
  "--port", "0", "--ip", "127.0.0.1", "--persist-to", state,
], { env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, detached: process.platform !== "win32" });
const exited = once(server, "exit");
let log = "";
server.stderr.on("data", (chunk) => { log += chunk; });

try {
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Wrangler startup timed out\n${log}`)), 60_000);
    const finish = (error, url) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(url);
    };
    server.on("error", (error) => finish(error));
    server.on("exit", (code) => finish(new Error(`Wrangler exited (${code})\n${log}`)));
    server.stdout.on("data", (chunk) => {
      log += chunk;
      const match = log.match(/Ready on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) finish(null, match[1]);
    });
  });
  const test = spawn(process.execPath, ["src/resonate/test/e2e.mjs"], {
    stdio: "inherit", env: { ...process.env, E2E_BASE_URL: base },
  });
  const [code] = await once(test, "exit");
  process.exitCode = code ?? 1;
  if (process.exitCode) console.error(log);
} finally {
  if (server.exitCode === null) {
    if (process.platform === "win32") server.kill("SIGTERM");
    else process.kill(-server.pid, "SIGTERM");
  }
  await exited;
  await rm(state, { recursive: true, force: true });
}
