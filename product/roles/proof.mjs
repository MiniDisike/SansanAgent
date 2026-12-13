#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { ingestSessions, snapshot, setReportTo, assignTask, openPicker, addCustomRole, bySerial } from "./roster.js";
import { deliverHardReport } from "./inject.js";

function gatewayCall(method, params) {
  const result = spawnSync(
    "openclaw",
    ["gateway", "call", method, "--params", JSON.stringify(params ?? {}), "--json", "--timeout", "30000"],
    { encoding: "utf8", env: process.env },
  );
  let json;
  try {
    json = JSON.parse(result.stdout || "{}");
  } catch {
    json = { raw: result.stdout, stderr: result.stderr };
  }
  return json;
}

const listed = gatewayCall("sessions.list", { limit: 50 });
const sessions = listed.sessions || [];
const ingested = ingestSessions(sessions);
const rosterBefore = snapshot();

let customOk = true;
try {
  addCustomRole({ id: "auditor", label: "Auditor" });
} catch (err) {
  if (!String(err.message).includes("already")) customOk = false;
}

const w1 = bySerial("W1");
const w2 = bySerial("W2");
const w3 = bySerial("W3");

const rolesW1 = gatewayCall("sansan.setRoles", { serial: "W1", roles: ["coordinator"] });
const rolesW2 = gatewayCall("sansan.setRoles", { serial: "W2", roles: ["researcher", "auditor"] });
const rt = gatewayCall("sansan.setReportTo", {
  serial: "W2",
  reportTo: [{ kind: "window", serial: "W1" }, { kind: "assigner" }],
});
const assigned = assignTask({ fromSerial: "W1", toSerial: "W2", note: "proof: researcher reports to coordinator" });
const picker = gatewayCall("sansan.openPicker", { serial: "W2" });

const historyBefore = gatewayCall("chat.history", { sessionKey: w1?.sessionKey, limit: 30 });
const beforeTexts = JSON.stringify(historyBefore);

const delivered = gatewayCall("sansan.turnComplete", {
  serial: "W2",
  summary: "Proof: researcher (W2) finished; mechanical report to W1.",
  reason: "proof.mjs",
});

let historyAfter = {};
let appeared = false;
for (let i = 0; i < 20; i++) {
  spawnSync("sleep", ["0.5"]);
  historyAfter = gatewayCall("chat.history", { sessionKey: w1?.sessionKey, limit: 40 });
  const afterDump = JSON.stringify(historyAfter);
  appeared =
    afterDump.includes("SansanCodeAgent · hard report-to") &&
    afterDump.includes("W2") &&
    afterDump.includes("mechanical");
  if (appeared) break;
}

const skippedUnset = deliverHardReport({ serial: "W3", summary: "should skip", reason: "proof-unset" });

const occupyStill = gatewayCall("tools.invoke", {
  name: "occupy",
  agentId: "writer",
  args: { file: "src/hello.ts", start_anchor: "export function farewell(" },
});
const wardenStill = gatewayCall("tools.invoke", {
  name: "warden_check",
  agentId: "coordinator",
  args: {},
});

const out = {
  product: "SansanCodeAgent",
  sessionCount: sessions.length,
  serials: rosterBefore.windows.map((w) => ({ serial: w.serial, agentId: w.agentId, label: w.label })),
  w1: w1?.sessionKey,
  w2: w2?.sessionKey,
  w3: w3?.sessionKey,
  customOk,
  rolesW1: rolesW1.window?.roles || rolesW1,
  rolesW2: rolesW2.window?.roles || rolesW2,
  reportTo: rt.window?.reportTo || rt,
  assignedBy: assigned.window?.assignedBy,
  pickerOpen: picker.window?.pickerOpen,
  delivered,
  appearedInW1: appeared,
  skippedUnset: skippedUnset.skipped === true,
  occupyStillOk: occupyStill.ok === true,
  wardenStillOk: wardenStill.ok === true,
  historyBeforeCount: (historyBefore.messages || historyBefore.history || []).length,
};

console.log(JSON.stringify(out, null, 2));
if (!appeared) process.exitCode = 1;
