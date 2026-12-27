import fs from "node:fs";
import * as usageTelemetry from "./usage-telemetry.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  addCustomRole,
  assignTask,
  bySerial,
  bySession,
  closePicker,
  ensureWindow,
  ingestSessions,
  openPicker,
  promptBlock,
  setReportTo,
  setRoles,
  snapshot,
} from "./roster.js";
import { deliverHardReport, injectStandingForms, optionalReport } from "./inject.js";
import {
  createProject,
  currentProject,
  seedDefaults,
  setCurrent,
  snapshot as projectSnapshot,
} from "./projects.js";
import {
  addExtraForm,
  appendRow,
  driftNeeded,
  formPromptText,
  loadForms,
  moveRow,
  recordInject,
  removeRow,
  saveStandingForms,
  shouldInjectForms,
  snapshotForms,
  updateRow,
} from "./forms.js";
import { startTaskRoles } from "./roles-start.js";

const here = path.dirname(fileURLToPath(import.meta.url));
for (const f of [
  "index.js",
  "roster.js",
  "inject.js",
  "projects.js",
  "forms.js",
  "roles-start.js",
  "openclaw.plugin.json",
]) {
  if (!fs.existsSync(path.join(here, f))) {
    throw new Error(`sansan-roles boot fail: missing required module ${f}`);
  }
}
const viewerHtml = fs.readFileSync(path.join(here, "viewer.html"), "utf8");

try {
  seedDefaults();
} catch {
  /* seed is best-effort */
}

function toolResult(details) {
  return {
    content: [{ type: "text", text: JSON.stringify(details, null, 2) }],
    details,
  };
}

function fail(message) {
  return {
    content: [{ type: "text", text: message }],
    details: { ok: false, error: message },
    isError: true,
  };
}

function windowOf(ctx) {
  const key = ctx.sessionKey;
  if (!key) return ensureWindow(`agent:${ctx.agentId || "unknown"}:anon`, { agentId: ctx.agentId });
  return ensureWindow(key, { agentId: ctx.agentId });
}

function jsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, obj, status = 200) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify(obj));
}

function fullState() {
  return {
    product: "SansanCodeAgent",
    roster: snapshot(),
    project: projectSnapshot(),
    forms: snapshotForms(),
  };
}

function runFormInject(reason, { explicitExtras } = {}) {
  const forms = loadForms();
  const decision =
    reason === "explicit"
      ? { inject: true, includeExtras: Boolean(explicitExtras) }
      : shouldInjectForms({ reason, forms });
  if (!decision.inject) {
    return { ok: true, skipped: true, reason, includeExtras: false };
  }
  const message = formPromptText(forms, {
    reason,
    includeExtras: decision.includeExtras,
  });
  const windows = snapshot().windows;
  const queued = injectStandingForms({ message, reason, windows });
  recordInject(reason, { includeExtras: decision.includeExtras });
  return { ok: true, skipped: false, reason, includeExtras: decision.includeExtras, queued };
}

export default definePluginEntry({
  id: "sansan-roles",
  name: "SansanCodeAgent roles",
  description: "Window serials, role checkboxes, project-scoped standing forms, hard report-to.",
  register(api) {
    api.registerTool(
      {
        contextVersion: 2,
        create(ctx) {
          return [
            {
              name: "window_roster",
              label: "Window roster",
              description:
                "SansanCodeAgent window serials (W1, W2, …), roles, current project files, and standing-form metadata. Extra form bodies are listed so they are readable without every-turn prompt stuffing.",
              parameters: Type.Object({}),
              async execute() {
                const me = windowOf(ctx);
                const forms = snapshotForms();
                return toolResult({
                  ok: true,
                  you: me,
                  roster: snapshot(),
                  project: projectSnapshot(),
                  forms: {
                    form1: forms.form1,
                    form2: forms.form2,
                    extras: forms.extras,
                    compactAfter: forms.compactAfter,
                    lastInject: forms.lastInject,
                    note: "forms are requirements, not a rolling task log; extras are here because they are not stuffed every turn",
                  },
                });
              },
            },
            {
              name: "standing_forms",
              label: "Standing forms",
              description:
                "Read current-project 表单1/表单2/extras as row lists (not a blob). Use this instead of expecting every-turn injection.",
              parameters: Type.Object({}),
              async execute() {
                return toolResult({
                  ok: true,
                  project: currentProject(),
                  forms: snapshotForms(),
                });
              },
            },
            {
              name: "append_form_row",
              label: "Append form row",
              description:
                "Append one row to a standing form list. form is form1, form2, or an extra form id. Form1 kinds: file|note. Form2 kinds: rule|action. Does not inject every turn.",
              parameters: Type.Object({
                form: Type.String(),
                text: Type.String(),
                kind: Type.Optional(Type.String()),
              }),
              async execute(_id, params) {
                try {
                  return toolResult(appendRow(params));
                } catch (err) {
                  return fail(err.message);
                }
              },
            },
            {
              name: "form_row",
              label: "Edit form row",
              description: "Remove or reorder a standing-form row (up/down). User and AI share the same list.",
              parameters: Type.Object({
                action: Type.String({ description: "remove | move" }),
                form: Type.String(),
                id: Type.String(),
                dir: Type.Optional(Type.String({ description: "up | down when action=move" })),
              }),
              async execute(_id, params) {
                try {
                  if (params.action === "remove") return toolResult(removeRow(params));
                  if (params.action === "move") return toolResult(moveRow(params));
                  return fail("action must be remove or move");
                } catch (err) {
                  return fail(err.message);
                }
              },
            },
            {
              name: "open_role_picker",
              label: "Open role picker",
              description:
                "Ask the operator UI to open the role-checkbox picker for this window (or a named serial). Does not change roles itself.",
              parameters: Type.Object({
                serial: Type.Optional(Type.String()),
              }),
              async execute(_id, params) {
                try {
                  const serial = params.serial || windowOf(ctx).serial;
                  return toolResult({ ok: true, window: openPicker(serial) });
                } catch (err) {
                  return fail(err.message);
                }
              },
            },
            {
              name: "assign_task",
              label: "Assign task to window",
              description:
                "Record that this window assigned work to another serial. That target may hard-report back to its assigner.",
              parameters: Type.Object({
                to: Type.String({ description: "Target window serial, e.g. W2" }),
                note: Type.Optional(Type.String()),
              }),
              async execute(_id, params) {
                try {
                  const from = windowOf(ctx);
                  return toolResult({
                    ok: true,
                    ...assignTask({ fromSerial: from.serial, toSerial: params.to, note: params.note }),
                  });
                } catch (err) {
                  return fail(err.message);
                }
              },
            },
            {
              name: "window_report",
              label: "Optional report to a window",
              description:
                "If this window's hard report-to is unset, send a note to another serial. If hard report-to is set, this is refused — delivery is mechanical.",
              parameters: Type.Object({
                to: Type.String(),
                summary: Type.Optional(Type.String()),
              }),
              async execute(_id, params) {
                try {
                  const from = windowOf(ctx);
                  const result = optionalReport({
                    fromSerial: from.serial,
                    toSerial: params.to,
                    summary: params.summary,
                  });
                  if (!result.ok) return fail(result.error);
                  return toolResult(result);
                } catch (err) {
                  return fail(err.message);
                }
              },
            },
          ];
        },
      },
      { optional: false },
    );

    api.on("session_start", (event, ctx) => {
      try {
        const key = ctx.sessionKey || event.sessionKey;
        if (key) ensureWindow(key, { agentId: ctx.agentId, label: event.label });
      } catch {
        /* never break session start */
      }
    });

    api.on("subagent_spawned", (event, ctx) => {
      try {
        const childKey = event.childSessionKey;
        const parentKey = ctx.requesterSessionKey;
        if (childKey) {
          const child = ensureWindow(childKey, { agentId: event.agentId, label: event.label });
          if (parentKey) {
            const parent = ensureWindow(parentKey, {});
            assignTask({
              fromSerial: parent.serial,
              toSerial: child.serial,
              note: "subagent_spawned",
            });
          }
        }
      } catch {
        /* fail-open */
      }
    });

    api.on("before_prompt_build", (_event, ctx) => {
      try {
        // Roster serials every turn. Form bodies are NOT stuffed here.
        if (driftNeeded()) {
          try {
            runFormInject("drift");
          } catch {
            /* inject is detached; never break prompt */
          }
        }
        return { appendContext: promptBlock({ sessionKey: ctx.sessionKey, agentId: ctx.agentId }) };
      } catch {
        return {};
      }
    });

    api.on("after_compaction", () => {
      try {
        return runFormInject("compact");
      } catch {
        return {};
      }
    });

    api.on("agent_end", (event, ctx) => {
      try {
        const key = ctx.sessionKey;
        if (!key) return;
        const win = bySession(key) || ensureWindow(key, { agentId: ctx.agentId });
        const summary = event.success
          ? `turn ok (${event.durationMs || "?"}ms)`
          : `turn error: ${event.error || "unknown"}`;
        deliverHardReport({
          sessionKey: win.sessionKey,
          summary,
          reason: "agent_end",
        });
      } catch {
        /* never throw from agent_end */
      }
    });

    api.registerHttpRoute({
      path: "/sansan",
      auth: "plugin",
      match: "prefix",
      handler: async (req, res) => {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        const p = url.pathname.replace(/\/+$/, "") || "/sansan";
        const telemetry = usageTelemetry.attach(req, res, p, String(req.method || "GET").toUpperCase());
        if (p === "/sansan" && req.method === "GET") {
          res.statusCode = 200;
          res.setHeader("content-type", "text/html; charset=utf-8");
          res.end(fs.readFileSync(path.join(here, "viewer.html"), "utf8"));
          return true;
        }
        if (p === "/sansan/roster" && req.method === "GET") {
          sendJson(res, snapshot());
          return true;
        }
        if (p === "/sansan/state" && req.method === "GET") {
          sendJson(res, fullState());
          return true;
        }
        try {
          if (p === "/sansan/ingest" && req.method === "POST") {
            const body = await jsonBody(req);
            sendJson(res, ingestSessions(body.sessions || []));
            return true;
          }
          if (p === "/sansan/roles" && req.method === "POST") {
            const body = await jsonBody(req);
            sendJson(res, { ok: true, window: setRoles(body.serial, body.roles) });
            return true;
          }
          if (p === "/sansan/report-to" && req.method === "POST") {
            const body = await jsonBody(req);
            sendJson(res, { ok: true, window: setReportTo(body.serial, body.reportTo) });
            return true;
          }
          if (p === "/sansan/custom-role" && req.method === "POST") {
            const body = await jsonBody(req);
            sendJson(res, { ok: true, roles: addCustomRole(body) });
            return true;
          }
          if (p === "/sansan/picker" && req.method === "POST") {
            const body = await jsonBody(req);
            const fn = body.open === false ? closePicker : openPicker;
            sendJson(res, { ok: true, window: fn(body.serial) });
            return true;
          }
          if (p === "/sansan/assign" && req.method === "POST") {
            const body = await jsonBody(req);
            sendJson(res, { ok: true, ...assignTask(body) });
            return true;
          }
          if (p === "/sansan/turn-complete" && req.method === "POST") {
            const body = await jsonBody(req);
            sendJson(res, deliverHardReport(body));
            return true;
          }
          if (p === "/sansan/project" && req.method === "POST") {
            const body = await jsonBody(req);
            if (telemetry) telemetry.body = body;
            sendJson(res, { ok: true, ...setCurrent(body.id) });
            return true;
          }
          if (p === "/sansan/project/create" && req.method === "POST") {
            const body = await jsonBody(req);
            if (telemetry) telemetry.body = body;
            sendJson(res, { ok: true, ...createProject(body) });
            return true;
          }
          if (p === "/sansan/forms" && req.method === "POST") {
            const body = await jsonBody(req);
            const saved = saveStandingForms(body);
            const inj = runFormInject("form_change");
            sendJson(res, { ok: true, forms: saved, inject: inj });
            return true;
          }
          if (p === "/sansan/forms/extra" && req.method === "POST") {
            const body = await jsonBody(req);
            sendJson(res, { ok: true, ...addExtraForm(body) });
            return true;
          }
          if (p === "/sansan/forms/row" && req.method === "POST") {
            const body = await jsonBody(req);
            if (body.id && (body.text !== undefined || body.kind)) sendJson(res, updateRow(body));
            else sendJson(res, appendRow(body));
            return true;
          }
          if (p === "/sansan/forms/row/delete" && req.method === "POST") {
            const body = await jsonBody(req);
            sendJson(res, removeRow(body));
            return true;
          }
          if (p === "/sansan/forms/row/move" && req.method === "POST") {
            const body = await jsonBody(req);
            sendJson(res, moveRow(body));
            return true;
          }
          if (p === "/sansan/start-task" && req.method === "POST") {
            const body = await jsonBody(req);
            const roles = startTaskRoles({ task: body.text || body.task || "" });
            const inj = runFormInject("task_start");
            sendJson(res, { ok: true, task: body.text || body.task || "", roles, inject: inj, state: fullState() });
            return true;
          }
          if (p === "/sansan/compact" && req.method === "POST") {
            sendJson(res, runFormInject("compact"));
            return true;
          }
        } catch (err) {
          sendJson(res, { ok: false, error: err.message }, 400);
          return true;
        }
        return false;
      },
    });

    api.registerGatewayMethod("sansan.roster", async () => snapshot(), { scope: "operator.read" });
    api.registerGatewayMethod("sansan.state", async () => fullState(), { scope: "operator.read" });
    api.registerGatewayMethod(
      "sansan.ingest",
      async ({ params }) => ingestSessions(params?.sessions || []),
      { scope: "operator.write" },
    );
    api.registerGatewayMethod(
      "sansan.turnComplete",
      async ({ params }) =>
        deliverHardReport({
          serial: params?.serial,
          sessionKey: params?.sessionKey,
          summary: params?.summary,
          reason: params?.reason || "sansan.turnComplete",
        }),
      { scope: "operator.write" },
    );
    api.registerGatewayMethod(
      "sansan.setRoles",
      async ({ params }) => ({ ok: true, window: setRoles(params.serial, params.roles) }),
      { scope: "operator.write" },
    );
    api.registerGatewayMethod(
      "sansan.setReportTo",
      async ({ params }) => ({ ok: true, window: setReportTo(params.serial, params.reportTo) }),
      { scope: "operator.write" },
    );
    api.registerGatewayMethod(
      "sansan.openPicker",
      async ({ params }) => ({ ok: true, window: openPicker(params.serial) }),
      { scope: "operator.write" },
    );
    api.registerGatewayMethod(
      "sansan.setProject",
      async ({ params }) => ({ ok: true, ...setCurrent(params.id) }),
      { scope: "operator.write" },
    );
    api.registerGatewayMethod(
      "sansan.saveForms",
      async ({ params }) => {
        const saved = saveStandingForms(params || {});
        const inj = runFormInject("form_change");
        return { ok: true, forms: saved, inject: inj };
      },
      { scope: "operator.write" },
    );
    api.registerGatewayMethod(
      "sansan.startTask",
      async ({ params }) => {
        const roles = startTaskRoles({ task: params?.text || params?.task || "" });
        const inj = runFormInject("task_start");
        return { ok: true, task: params?.text || "", roles, inject: inj, state: fullState() };
      },
      { scope: "operator.write" },
    );
    api.registerGatewayMethod("sansan.simulateCompact", async () => runFormInject("compact"), {
      scope: "operator.write",
    });
    api.registerGatewayMethod(
      "sansan.appendRow",
      async ({ params }) => appendRow(params || {}),
      { scope: "operator.write" },
    );
    api.registerGatewayMethod(
      "sansan.removeRow",
      async ({ params }) => removeRow(params || {}),
      { scope: "operator.write" },
    );
    api.registerGatewayMethod(
      "sansan.moveRow",
      async ({ params }) => moveRow(params || {}),
      { scope: "operator.write" },
    );
    void bySerial;
  },
});
