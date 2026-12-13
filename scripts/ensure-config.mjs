#!/usr/bin/env node
/**
 * First-run: write SansanCodeAgent state config with this folder's absolute paths.
 * Product name is SansanCodeAgent. Do not treat this as a separate 龙虾 install.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const home = process.env.SANSAN_HOME
  ? path.resolve(process.env.SANSAN_HOME)
  : path.resolve(here, "..");
const stateDir = process.env.OPENCLAW_STATE_DIR
  ? path.resolve(process.env.OPENCLAW_STATE_DIR)
  : path.join(home, "state");
const cfgPath = path.join(stateDir, "openclaw.json");
const workspace = path.join(home, "workspace");
const occupancy = path.join(home, "product", "occupancy");
const warden = path.join(home, "product", "task-warden");
const roles = path.join(home, "product", "roles");

fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(workspace, { recursive: true });

function token() {
  if (fs.existsSync(cfgPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      const t = prev?.gateway?.auth?.token;
      if (typeof t === "string" && t.length >= 16) return t;
    } catch {
      /* replace */
    }
  }
  return crypto.randomBytes(24).toString("hex");
}

const cfg = {
  agents: {
    defaults: {
      authInheritance: { agentId: "coordinator" },
      systemAgent: { agentId: "coordinator" },
      workspace,
    },
    ownership: "explicit",
    entries: {
      coordinator: {
        name: "coordinator",
        workspace,
        agentDir: path.join(stateDir, "agents", "coordinator", "agent"),
        identity: { name: "总调度", theme: "calm, accountable coordination" },
        subagents: { allowAgents: ["researcher", "writer", "reviewer"], delegationMode: "prefer" },
      },
      researcher: {
        name: "researcher",
        workspace,
        agentDir: path.join(stateDir, "agents", "researcher", "agent"),
        identity: { name: "研究员", theme: "curious, evidence-led research" },
        subagents: { allowAgents: [] },
      },
      writer: {
        name: "writer",
        workspace,
        agentDir: path.join(stateDir, "agents", "writer", "agent"),
        identity: { name: "写作者", theme: "clear, audience-aware writing" },
        subagents: { allowAgents: [] },
      },
      reviewer: {
        name: "reviewer",
        workspace,
        agentDir: path.join(stateDir, "agents", "reviewer", "agent"),
        identity: { name: "审查", theme: "careful, independent review" },
        subagents: { allowAgents: [] },
      },
    },
  },
  plugins: {
    entries: {
      occupancy: { enabled: true },
      "task-warden": { enabled: true },
      "sansan-roles": { enabled: true, hooks: { allowConversationAccess: true } },
    },
    load: { paths: [occupancy, warden, roles] },
  },
  talk: { agentId: "coordinator" },
  gateway: {
    mode: "local",
    auth: { mode: "token", token: token() },
    port: 18789,
    bind: "loopback",
    tailscale: { mode: "off" },
  },
  tools: {
    profile: "full",
    deny: ["write", "edit", "apply_patch"],
    alsoAllow: [
      "occupy",
      "write_unit",
      "commit_unit",
      "read_for_agent",
      "warden_check",
      "warden_record",
      "warden_present",
      "warden_results",
      "warden_voice",
      "warden_handover",
      "patch_pipeline",
      "warden_brain",
      "window_roster",
      "standing_forms",
      "append_form_row",
      "form_row",
      "open_role_picker",
      "assign_task",
      "window_report",
    ],
  },
  meta: { lastTouchedVersion: "2026.12.8" },
};

fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
const marker = path.join(stateDir, "SANSAN.txt");
if (!fs.existsSync(marker)) {
  fs.writeFileSync(
    marker,
    "This state folder belongs to SansanCodeAgent.\n打开的是 SansanCodeAgent，不是单独的龙虾安装。\n",
  );
}
console.log(`SansanCodeAgent ready. UI: http://127.0.0.1:18789/sansan`);
