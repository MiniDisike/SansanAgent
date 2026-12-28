#!/usr/bin/env node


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
const collabBus = path.join(home, "product", "collab-bus");
const builtinSkills = path.join(home, "product", "skills");

fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(workspace, { recursive: true });

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

const prev = fs.existsSync(cfgPath) ? readJson(cfgPath) : null;

function token() {
  const t = prev?.gateway?.auth?.token;
  if (typeof t === "string" && t.length >= 16) return t;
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
      "task-warden": { enabled: true, hooks: { allowConversationAccess: true } },
      "sansan-roles": { enabled: true, hooks: { allowConversationAccess: true } },
      "sansan-collab-bus": { enabled: true, hooks: { allowConversationAccess: true } },
    },
    load: { paths: [occupancy, warden, roles, collabBus] },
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
      "seal_unit",
      "takeover_unit",
      "warden_check",
      "warden_claim",
      "warden_require",
      "warden_record",
      "verify_run",
      "warden_review",
      "warden_present",
      "warden_voice",
      "warden_handover",
      "warden_brief",
      "patch_pipeline",
      "window_roster",
      "standing_forms",
      "append_form_row",
      "form_row",
      "open_role_picker",
      "assign_task",
      "window_report",
      "collab_peers",
      "collab_send",
      "collab_inbox",
      "collab_rooms",
    ],
  },
  meta: { lastTouchedVersion: "2026.12.8" },
};

const extensions = readJson(path.join(stateDir, "sansan-extensions.json"));
if (extensions && typeof extensions === "object") {
  for (const [id, p] of Object.entries(extensions.plugins || {})) {
    if (!p || typeof p.path !== "string" || !fs.existsSync(p.path) || cfg.plugins.entries[id]) continue;
    cfg.plugins.load.paths.push(p.path);
    cfg.plugins.entries[id] = { enabled: p.enabled !== false };
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/*
 * 启动脚本每次都会重写 openclaw.json 来刷新产品插件的绝对路径。
 * 不能把用户配置一起冲掉：模型与 API Key、默认模型、权限开关、插件启用状态、
 * 技能目录以及其它 OpenClaw 顶层配置都必须从上一份配置继承。
 */
if (isObject(prev)) {
  if (isObject(prev.models)) cfg.models = prev.models;
  if (isObject(prev.auth)) cfg.auth = prev.auth;

  if (isObject(prev.agents)) {
    if (isObject(prev.agents.defaults)) {
      cfg.agents.defaults = {
        ...prev.agents.defaults,
        ...cfg.agents.defaults,
        workspace,
      };
    }
    if (isObject(prev.agents.entries)) {
      for (const [id, entry] of Object.entries(prev.agents.entries)) {
        if (!isObject(entry)) continue;
        if (isObject(cfg.agents.entries[id])) {
          const baseEntry = cfg.agents.entries[id];
          const merged = { ...entry, ...baseEntry };
          merged.workspace = baseEntry.workspace || entry.workspace || workspace;
          merged.agentDir = baseEntry.agentDir || entry.agentDir;
          cfg.agents.entries[id] = merged;
        } else {
          cfg.agents.entries[id] = entry;
        }
      }
    }
  }

  if (isObject(prev.tools)) {
    // alsoAllow 取并集：升级新增的内置工具不能因为旧配置而消失；其余工具设置沿用用户配置。
    const alsoAllow = Array.from(new Set([
      ...(Array.isArray(cfg.tools.alsoAllow) ? cfg.tools.alsoAllow : []),
      ...(Array.isArray(prev.tools.alsoAllow) ? prev.tools.alsoAllow : []),
    ]));
    cfg.tools = { ...cfg.tools, ...prev.tools, alsoAllow };
  }

  if (isObject(prev.plugins)) {
    if (isObject(prev.plugins.entries)) {
      for (const [id, entry] of Object.entries(prev.plugins.entries)) {
        if (!isObject(entry)) continue;
        cfg.plugins.entries[id] = isObject(cfg.plugins.entries[id])
          ? { ...cfg.plugins.entries[id], ...entry }
          : entry;
      }
    }
    for (const [key, value] of Object.entries(prev.plugins)) {
      if (key === "entries" || key === "load") continue;
      cfg.plugins[key] = value;
    }
    const prevPaths = Array.isArray(prev.plugins.load?.paths) ? prev.plugins.load.paths : [];
    for (const p of prevPaths) {
      if (typeof p === "string" && p && fs.existsSync(p) && !cfg.plugins.load.paths.includes(p)) {
        cfg.plugins.load.paths.push(p);
      }
    }
  }

  for (const [key, value] of Object.entries(prev)) {
    if (["agents", "plugins", "talk", "gateway", "tools", "meta", "skills", "models", "auth"].includes(key)) continue;
    if (!(key in cfg)) cfg[key] = value;
  }
}

// 扩展注册表（插件页启用/停用、安装/卸载）优先级最高：不能被 openclaw.json 里的旧 entries.enabled 反覆盖。
if (extensions && typeof extensions === "object") {
  for (const [id, p] of Object.entries(extensions.plugins || {})) {
    if (!p || typeof p.path !== "string" || !fs.existsSync(p.path)) continue;
    if (!isObject(cfg.plugins.entries[id])) cfg.plugins.entries[id] = { enabled: p.enabled !== false };
    cfg.plugins.entries[id].enabled = p.enabled !== false;
  }
}

const prevSkills = isObject(prev?.skills) ? prev.skills : {};
const skillDirs = [
  builtinSkills,
  ...(Array.isArray(prevSkills.load?.extraDirs) ? prevSkills.load.extraDirs : []),
  ...(Array.isArray(extensions?.skillDirs) ? extensions.skillDirs : []),
].filter((d, i, all) => typeof d === "string" && d && all.indexOf(d) === i && fs.existsSync(d));
if (skillDirs.length) {
  cfg.skills = {
    ...prevSkills,
    load: {
      ...(isObject(prevSkills.load) ? prevSkills.load : {}),
      extraDirs: skillDirs,
    },
  };
}

const nextText = JSON.stringify(cfg, null, 2);
let currentText = "";
try {
  currentText = fs.readFileSync(cfgPath, "utf8");
} catch {
  currentText = "";
}
if (currentText !== nextText) {
  const tmpPath = cfgPath + ".tmp-" + process.pid;
  fs.writeFileSync(tmpPath, nextText, "utf8");
  try {
    fs.renameSync(tmpPath, cfgPath);
  } catch {
    fs.rmSync(cfgPath, { force: true });
    fs.renameSync(tmpPath, cfgPath);
  }
}
const marker = path.join(stateDir, "SANSAN.txt");
if (!fs.existsSync(marker)) {
  fs.writeFileSync(
    marker,
    "This state folder belongs to SansanCodeAgent.\n打开的是 SansanCodeAgent，不是单独的龙虾安装。\n",
  );
}
console.log(`SansanCodeAgent ready. UI: http://127.0.0.1:18789/sansan`);
