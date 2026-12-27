import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { currentProject, load as loadProjects } from "./projects.js";

function formsPathFor(project) {
  return path.join(project.path, ".sansan", "forms.json");
}

function extraId() {
  return `f-${crypto.randomBytes(3).toString("hex")}`;
}

export function rowId() {
  return `r-${crypto.randomBytes(3).toString("hex")}`;
}

export const ROW_KINDS = {
  form1: ["file", "note"],
  form2: ["rule", "action"],
  extra: ["file", "note", "rule", "action"],
};

export function makeRow({ kind, text }) {
  return {
    id: rowId(),
    kind: String(kind || "note"),
    text: String(text || "").trim(),
  };
}

function migrateBlobToRows(form, fallbackKind) {
  if (Array.isArray(form?.rows) && form.rows.length) {
    return form.rows.map((r) => ({
      id: r.id || rowId(),
      kind: r.kind || fallbackKind,
      text: String(r.text || r.body || "").trim(),
    })).filter((r) => r.text);
  }
  const rows = [];
  for (const link of form?.fileLinks || []) {
    if (link) rows.push(makeRow({ kind: "file", text: link }));
  }
  const blob = String(form?.body || "").trim();
  if (blob) {
    for (const line of blob.split(/\n+/)) {
      const t = line.trim();
      if (t) rows.push(makeRow({ kind: fallbackKind, text: t }));
    }
  }
  return rows;
}

export function defaultForms() {
  return {
    form1: {
      id: "form1",
      kind: "required_reading",
      title: "项目任务必读",
      rows: [
        makeRow({ kind: "file", text: "src/hello.ts" }),
        makeRow({ kind: "file", text: "README.md" }),
        makeRow({ kind: "note", text: "本项目只改当前工作区里的文件。不要读其它项目的笔记或源码。" }),
      ],
    },
    form2: {
      id: "form2",
      kind: "standing_rules",
      title: "公开规则 / 必做动作",
      rows: [
        makeRow({ kind: "action", text: "占位写入 occupy → write_unit → commit_unit" }),
        makeRow({ kind: "rule", text: "声称完成须过任务监督闸" }),
        makeRow({ kind: "rule", text: "勾了必达汇报则机械送达" }),
        makeRow({ kind: "rule", text: "表单是需求，不是滚动任务日志" }),
      ],
    },
    extras: [],
    compactAfter: false,
    lastInject: null,
    injectLog: [],
  };
}

function normalizeForm(form, fallbackKind) {
  const base = { id: form?.id, kind: form?.kind, title: form?.title || "" };
  return {
    ...base,
    ...form,
    rows: migrateBlobToRows(form || {}, fallbackKind),
  };
}

export function loadForms(projectId) {
  const st = loadProjects();
  const p = st.projects.find((x) => x.id === (projectId || st.currentId));
  if (!p) return defaultForms();
  const file = formsPathFor(p);
  if (!fs.existsSync(file)) {
    const seeded = defaultForms();
    if (p.id !== "hello") {
      seeded.form1.rows = seeded.form1.rows.filter((r) => !(r.kind === "file" && r.text === "src/hello.ts"));
    }
    saveForms(p, seeded);
    return seeded;
  }
  try {
    const f = JSON.parse(fs.readFileSync(file, "utf8"));
    const base = defaultForms();
    const extras = (Array.isArray(f.extras) ? f.extras : []).map((e) =>
      normalizeForm({ ...e, rows: e.rows }, "note"),
    );
    const result = {
      ...base,
      ...f,
      form1: normalizeForm({ ...base.form1, ...(f.form1 || {}) }, "note"),
      form2: normalizeForm({ ...base.form2, ...(f.form2 || {}) }, "rule"),
      extras,
      compactAfter: Boolean(f.compactAfter),
      injectLog: Array.isArray(f.injectLog) ? f.injectLog : [],
    };
    if (p.id !== "hello" && result.form1 && Array.isArray(result.form1.rows)) {
      const kept = result.form1.rows.filter((r) => !(r && r.kind === "file" && r.text === "src/hello.ts" && !fs.existsSync(path.join(p.path, "src", "hello.ts"))));
      if (kept.length !== result.form1.rows.length) result.form1 = { ...result.form1, rows: kept };
    }
    return result;
  } catch {
    return defaultForms();
  }
}

function saveForms(project, forms) {
  const file = formsPathFor(project);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(forms, null, 2));
  fs.renameSync(tmp, file);
}

export function contentHash(forms) {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        form1: { title: forms.form1?.title, rows: forms.form1?.rows },
        form2: { title: forms.form2?.title, rows: forms.form2?.rows },
        extras: (forms.extras || []).map((e) => ({ id: e.id, title: e.title, rows: e.rows })),
        compactAfter: forms.compactAfter,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

function projectOf(projectId) {
  const st = loadProjects();
  const p = st.projects.find((x) => x.id === (projectId || st.currentId));
  if (!p) throw new Error("no current project");
  return p;
}

function targetForm(forms, formKey) {
  if (formKey === "form1") return { owner: forms, key: "form1", form: forms.form1 };
  if (formKey === "form2") return { owner: forms, key: "form2", form: forms.form2 };
  const extra = (forms.extras || []).find((e) => e.id === formKey);
  if (!extra) throw new Error(`unknown form ${formKey}`);
  return { owner: extra, key: "self", form: extra };
}

export function saveStandingForms(patch, projectId) {
  const p = projectOf(projectId);
  const cur = loadForms(p.id);
  if (patch.form1) {
    cur.form1 = normalizeForm({ ...cur.form1, ...patch.form1 }, "note");
  }
  if (patch.form2) {
    cur.form2 = normalizeForm({ ...cur.form2, ...patch.form2 }, "rule");
  }
  if (Array.isArray(patch.extras)) {
    cur.extras = patch.extras.map((e) => normalizeForm(e, "note"));
  }
  if (typeof patch.compactAfter === "boolean") cur.compactAfter = patch.compactAfter;
  saveForms(p, cur);
  return { ...cur, hash: contentHash(cur), projectId: p.id };
}

export function addExtraForm({ title, rows, body, compactAfter }, projectId) {
  const p = projectOf(projectId);
  const cur = loadForms(p.id);
  let list = Array.isArray(rows)
    ? rows.map((r) => makeRow({ kind: r.kind || "note", text: r.text }))
    : [];
  if (!list.length && body) list = [makeRow({ kind: "note", text: body })];
  const extra = {
    id: extraId(),
    title: String(title || "额外表单").trim() || "额外表单",
    compactAfter: Boolean(compactAfter),
    rows: list,
  };
  cur.extras.push(extra);
  saveForms(p, cur);
  return { extra, forms: { ...cur, hash: contentHash(cur), projectId: p.id } };
}

export function appendRow({ form: formKey, kind, text }, projectId) {
  const p = projectOf(projectId);
  const cur = loadForms(p.id);
  const t = targetForm(cur, formKey);
  const row = makeRow({ kind: kind || (formKey === "form1" ? "note" : formKey === "form2" ? "rule" : "note"), text });
  if (!row.text) throw new Error("row text required");
  t.form.rows = t.form.rows || [];
  t.form.rows.push(row);
  saveForms(p, cur);
  return { ok: true, row, form: formKey, forms: { ...cur, hash: contentHash(cur), projectId: p.id } };
}

export function removeRow({ form: formKey, id }, projectId) {
  const p = projectOf(projectId);
  const cur = loadForms(p.id);
  const t = targetForm(cur, formKey);
  const before = (t.form.rows || []).length;
  t.form.rows = (t.form.rows || []).filter((r) => r.id !== id);
  if (t.form.rows.length === before) throw new Error(`unknown row ${id}`);
  saveForms(p, cur);
  return { ok: true, form: formKey, forms: { ...cur, hash: contentHash(cur), projectId: p.id } };
}

export function moveRow({ form: formKey, id, dir }, projectId) {
  const p = projectOf(projectId);
  const cur = loadForms(p.id);
  const t = targetForm(cur, formKey);
  const rows = t.form.rows || [];
  const i = rows.findIndex((r) => r.id === id);
  if (i < 0) throw new Error(`unknown row ${id}`);
  const j = dir === "down" ? i + 1 : i - 1;
  if (j < 0 || j >= rows.length) return { ok: true, form: formKey, forms: { ...cur, hash: contentHash(cur), projectId: p.id } };
  const tmp = rows[i];
  rows[i] = rows[j];
  rows[j] = tmp;
  t.form.rows = rows;
  saveForms(p, cur);
  return { ok: true, form: formKey, forms: { ...cur, hash: contentHash(cur), projectId: p.id } };
}

export function updateRow({ form: formKey, id, text, kind }, projectId) {
  const p = projectOf(projectId);
  const cur = loadForms(p.id);
  const t = targetForm(cur, formKey);
  const row = (t.form.rows || []).find((r) => r.id === id);
  if (!row) throw new Error(`unknown row ${id}`);
  if (typeof text === "string") row.text = text;
  if (kind) row.kind = kind;
  saveForms(p, cur);
  return { ok: true, row, form: formKey, forms: { ...cur, hash: contentHash(cur), projectId: p.id } };
}

export function extrasForCompact(forms) {
  const list = [];
  if (forms.compactAfter) list.push(...(forms.extras || []));
  else {
    for (const e of forms.extras || []) {
      if (e.compactAfter) list.push(e);
    }
  }
  return list;
}



export function shouldInjectForms({ reason, forms }) {
  if (!reason || reason === "every_turn") return { inject: false, includeExtras: false };
  if (reason === "task_start" || reason === "form_change" || reason === "drift") {
    return { inject: true, includeExtras: false };
  }
  if (reason === "compact") {
    const extras = extrasForCompact(forms);
    const on = Boolean(forms.compactAfter) || extras.length > 0;
    return { inject: on, includeExtras: on };
  }
  if (reason === "explicit") return { inject: true, includeExtras: true };
  return { inject: false, includeExtras: false };
}

export function formatRows(rows) {
  return (rows || [])
    .map((r, i) => `${i + 1}. [${r.kind || "note"}] ${r.text || ""}`)
    .join("\n");
}

export function formPromptText(forms, { reason, includeExtras }) {
  const lines = [
    "[SansanCodeAgent · 常驻表单]",
    `原因: ${reason}`,
    "表单是需求行列表，不是滚动任务日志，也不是一整段描述。任务监督闸管交付，不代替重读表单。",
    "",
    "## 表单1 · 项目任务必读（文件链接或笔记，按行）",
    `标题: ${forms.form1?.title || ""}`,
    formatRows(forms.form1?.rows) || "（空）",
    "",
    "## 表单2 · 常驻公开规则（规则/动作，按行）",
    `标题: ${forms.form2?.title || ""}`,
    formatRows(forms.form2?.rows) || "（空）",
  ];
  if (includeExtras) {
    const extras = reason === "compact" ? extrasForCompact(forms) : forms.extras || [];
    if (extras.length) {
      lines.push("", "## 额外表单（本次注入，因压缩后触发或显式请求）");
      for (const e of extras) {
        lines.push(`### ${e.title || e.id}`, formatRows(e.rows) || "（空）");
      }
    }
  } else {
    lines.push("", "额外表单未塞入本提示。用 standing_forms 或 window_roster 读取。");
  }
  return lines.join("\n");
}

export function recordInject(reason, { includeExtras }) {
  const p = currentProject();
  if (!p) return null;
  const forms = loadForms(p.id);
  const row = {
    at: Date.now(),
    reason,
    includeExtras: Boolean(includeExtras),
    hash: contentHash(forms),
  };
  forms.lastInject = row;
  forms.injectLog = [...(forms.injectLog || []), row].slice(-40);
  saveForms(p, forms);
  return row;
}

export function driftNeeded() {
  const p = currentProject();
  if (!p) return false;
  const forms = loadForms(p.id);
  if (!forms.lastInject) return false;
  return forms.lastInject.hash !== contentHash(forms);
}

export function snapshotForms(projectId) {
  const forms = loadForms(projectId);
  return {
    ...forms,
    hash: contentHash(forms),
    projectId: projectId || currentProject()?.id || null,
  };
}
