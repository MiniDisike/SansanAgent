import fs from "node:fs";
import path from "node:path";

export const PROJECTS_ROOT = process.env.SAND_PROJECTS_ROOT || "/agent/sand/projects";

export function statePath() {
  return path.join(
    process.env.OPENCLAW_STATE_DIR || `${process.env.HOME}/.openclaw`,
    "sansan-roles",
    "projects.json",
  );
}

function empty() {
  return { currentId: "hello", projects: [] };
}

function save(st) {
  const file = statePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
  fs.renameSync(tmp, file);
}

export function load() {
  const file = statePath();
  if (!fs.existsSync(file)) return empty();
  try {
    const st = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!st.projects) st.projects = [];
    if (!st.currentId) st.currentId = "hello";
    return st;
  } catch {
    return empty();
  }
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function copyIfMissing(src, dest) {
  if (fs.existsSync(dest)) return;
  if (fs.existsSync(src)) fs.copyFileSync(src, dest);
}

export function seedDefaults() {
  ensureDir(PROJECTS_ROOT);
  const hello = path.join(PROJECTS_ROOT, "hello");
  const demob = path.join(PROJECTS_ROOT, "demo-b");
  ensureDir(path.join(hello, "src"));
  ensureDir(demob);
  copyIfMissing("/agent/sand/shared-workspace/src/hello.ts", path.join(hello, "src", "hello.ts"));
  const helloTs = path.join(hello, "src", "hello.ts");
  if (!fs.existsSync(helloTs)) {
    fs.writeFileSync(
      helloTs,
      "export function greet(name: string) {\n  return `hello ${name}`;\n}\nexport function farewell(name: string) {\n  return `bye ${name}`;\n}\n",
    );
  }
  const readme = path.join(hello, "README.md");
  if (!fs.existsSync(readme)) fs.writeFileSync(readme, "# hello\n本项目文件。窗口只应看见这一棵树。\n");
  const secret = path.join(demob, "secret-other.txt");
  if (!fs.existsSync(secret)) fs.writeFileSync(secret, "other-project-only\n");
  const demoNote = path.join(demob, "README.md");
  if (!fs.existsSync(demoNote)) fs.writeFileSync(demoNote, "# demo-b\n隔离项目。hello 窗口不得读取。\n");

  const st = load();
  if (!st.projects.find((p) => p.id === "hello")) {
    st.projects.push({ id: "hello", name: "hello", path: hello, createdAt: Date.now() });
  }
  if (!st.projects.find((p) => p.id === "demo-b")) {
    st.projects.push({ id: "demo-b", name: "demo-b", path: demob, createdAt: Date.now() });
  }
  for (const p of st.projects) {
    if (!p.path) p.path = path.join(PROJECTS_ROOT, p.id);
    ensureDir(p.path);
  }
  if (!st.projects.find((p) => p.id === st.currentId)) st.currentId = "hello";
  save(st);
  return snapshot();
}

export function currentProject() {
  const st = load();
  return st.projects.find((p) => p.id === st.currentId) || null;
}

export function currentProjectRoot() {
  return currentProject()?.path || null;
}

export function listFiles(projectId, rel = "") {
  const st = load();
  const p = st.projects.find((x) => x.id === (projectId || st.currentId));
  if (!p) return [];
  const root = p.path;
  const start = rel ? path.join(root, rel) : root;
  const out = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      if (name === ".sansan" || name === "node_modules") continue;
      const full = path.join(dir, name);
      const stt = fs.statSync(full);
      const relPath = path.relative(root, full);
      if (stt.isDirectory()) walk(full);
      else out.push(relPath);
    }
  }
  walk(start);
  return out.sort();
}

export function assertInProject(absFile, projectId) {
  const st = load();
  const p = st.projects.find((x) => x.id === (projectId || st.currentId));
  if (!p) throw new Error("no current project");
  const root = path.resolve(p.path);
  const n = path.resolve(absFile);
  if (n !== root && !n.startsWith(root + path.sep)) {
    throw new Error(`file outside current project (${p.id}): ${absFile}`);
  }
  return n;
}

export function setCurrent(id) {
  const st = load();
  const p = st.projects.find((x) => x.id === id);
  if (!p) throw new Error(`unknown project ${id}`);
  st.currentId = id;
  save(st);
  return snapshot();
}

export function createProject({ id, name, path: dirPath }) {
  const rid = String(id || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!rid) throw new Error("project id required");
  const st = load();
  if (st.projects.some((p) => p.id === rid)) throw new Error(`project ${rid} already exists`);
  let dir;
  if (dirPath !== undefined && dirPath !== null && String(dirPath).trim()) {
    if (typeof dirPath !== "string") throw new Error("path must be a string");
    dir = path.resolve(dirPath.trim());
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error("path is not an existing directory: " + dir);
    const dup = st.projects.find((p) => p.path && path.resolve(p.path).toLowerCase() === dir.toLowerCase());
    if (dup) throw new Error("directory already registered as project " + dup.id + ": " + dir);
  } else {
    dir = path.join(PROJECTS_ROOT, rid);
    ensureDir(dir);
    fs.writeFileSync(path.join(dir, "README.md"), `# ${name || rid}\n`);
  }
  st.projects.push({
    id: rid,
    name: String(name || rid).trim() || rid,
    path: dir,
    createdAt: Date.now(),
  });
  save(st);
  return snapshot();
}


export function snapshot() {
  const st = load();
  const current = st.projects.find((p) => p.id === st.currentId) || null;
  return {
    currentId: st.currentId,
    current,
    projects: st.projects,
    files: current ? listFiles(current.id) : [],
  };
}
