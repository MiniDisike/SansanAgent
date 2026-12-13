#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const home = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.env.SANSAN_HOME = home;
process.env.OPENCLAW_STATE_DIR = process.env.OPENCLAW_STATE_DIR || path.join(home, "state");

const runtime = path.join(home, "runtime", "openclaw.mjs");
if (!fs.existsSync(runtime)) {
  console.error("SansanCodeAgent: missing embedded runtime at runtime/openclaw.mjs");
  process.exit(1);
}

const nm = path.join(home, "runtime", "node_modules");
if (!fs.existsSync(nm)) {
  console.error("SansanCodeAgent: first run — install runtime deps:");
  console.error("  Windows:  setup.cmd");
  console.error("  macOS/Linux: ./setup.sh");
  process.exit(1);
}

await import("./ensure-config.mjs");

const extra = process.argv.slice(2);
const args =
  extra.length > 0
    ? extra
    : ["gateway", "run", "--port", "18789", "--bind", "loopback"];

const child = spawn(process.execPath, [runtime, ...args], {
  env: process.env,
  stdio: "inherit",
  cwd: home,
  windowsHide: true,
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
