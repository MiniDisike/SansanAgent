import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  briefComments,
  closeRound,
  classifyText,
  emptyRecord,
  fullTextView,
  ledgerDetailForAgent,
  ledgerForAgent,
  listComments,
  normalizeRecord,
  ownFromDiff,
  projectText,
  reminderText,
  revOf,
  seedLedgerFromSource,
  stripProjectionText,
} from "./comment-core.mjs";
import { PAD_MARK } from "../occupancy/lines.js";

export {
  briefComments,
  closeRound,
  classifyText,
  emptyRecord,
  fullTextView,
  ledgerDetailForAgent,
  ledgerForAgent,
  listComments,
  normalizeRecord,
  ownFromDiff,
  projectText,
  reminderText,
  revOf,
  seedLedgerFromSource,
  stripProjectionText,
};

const here = path.dirname(fileURLToPath(import.meta.url));
export const samplePath = path.join(here, "..", "..", "workspace", "src", "note-gate-sample.ts");

export const RAW_READ_DENIED = [
  "原始 read 不返回文件字节。请改用 read_for_agent。",
  "注释按种类开关，一种开关覆盖这一份文件里该种的全部。禁止时这些行不在读结果里。",
  "基础注释是人类命令，软件只认账本里登记过的 @sansan-base。模型写下的 // 或 /* */ 归施工注释，写上 @sansan-base 也仍是施工注释。",
  "施工注释是全部普通注释。本轮自己写下的，在本轮结束前仍返回给作者；本轮结束后服从施工注释的开关。",
  "强提醒是账本里登记过的 @sansan-alert。",
].join("");

export function sampleLines() {
  return [
    "// @sansan-base 脚手架：alpha 返回 1，beta 返回 2，gamma 返回 3。",
    "export function alpha(): number {",
    "  return 1;",
    "}",
    "",
    "// 门禁甲虫七",
    "export function beta(): number {",
    "  return 2; // 门禁甲虫七续",
    "}",
    "",
    "/* 本轮自写可见句 */",
    "export function gamma(): number {",
    "  return 3;",
    "}",
    "",
    'const label = "keep // this";',
    "// @sansan-base 伪造基础门禁丁",
    "// 旁人施工门禁戊",
    "/* @sansan-alert",
    "门禁乙鱼九",
    "*/",
    "// @sansan-alert 强提醒第二句留在同一种里。",
    "",
  ];
}

export function sampleRecord() {
  return {
    policy: { base: "allow", work: "forbid", alert: "forbid" },
    roundOpen: true,
    human: {
      base: ["脚手架：alpha 返回 1，beta 返回 2，gamma 返回 3。"],
      alert: ["门禁乙鱼九", "强提醒第二句留在同一种里。"],
    },
    own: [
      { agent: "writer-a", text: "本轮自写可见句" },
      { agent: "writer-b", text: "旁人施工门禁戊" },
    ],
  };
}

export const HIDDEN_FROM_A = [
  "门禁甲虫七",
  "门禁甲虫七续",
  "伪造基础门禁丁",
  "旁人施工门禁戊",
  "门禁乙鱼九",
  "强提醒第二句留在同一种里。",
];

export function sampleText() {
  return sampleLines().join("\n") + "\n";
}

export function ledgerPath(file) {
  return `${file}.sansan-notes.json`;
}

export function loadRecord(file) {
  const side = ledgerPath(file);
  if (!fs.existsSync(side)) return emptyRecord();
  return normalizeRecord(JSON.parse(fs.readFileSync(side, "utf8")));
}

export function saveRecord(file, record) {
  const side = ledgerPath(file);
  fs.mkdirSync(path.dirname(side), { recursive: true });
  const text = JSON.stringify(normalizeRecord(record), null, 2);
  const tmp = `${side}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, side);
}

export function absorbCommittedComments({ file, before, after, agent }) {
  if (!file || !agent) return null;
  const had = fs.existsSync(ledgerPath(file));
  const record = had ? loadRecord(file) : { ...emptyRecord(), roundOpen: true };
  if (!record.roundOpen) return record;
  // 系统补行不是施工注释，不记进账本 own。
  const added = ownFromDiff(before, after, record, agent, path.basename(file)).filter((item) => String(item.text).trim() !== "⟪sansan:pad⟫");
  if (!added.length && !had) return record;
  record.own = record.own.concat(added);
  saveRecord(file, record);
  return record;
}



export function removeOwnFromLedger(file, spec) {
  const side = ledgerPath(file);
  if (!fs.existsSync(side)) return { removed: 0, remaining: 0, existed: false };
  const record = loadRecord(file);
  const before = record.own.length;
  if (spec === "all") record.own = [];
  else if (spec === "pads") record.own = record.own.filter((item) => String(item.text).trim() !== PAD_MARK);
  else if (Array.isArray(spec)) {
    const set = new Set(spec.map((x) => String(x)));
    record.own = record.own.filter((item) => !set.has(item.text));
  } else {
    throw Object.assign(new Error('remove_own 必须是文本数组、"pads" 或 "all"'), {
      code: "invalid_param",
      details: { param: "ledger.remove_own", value: spec ?? null },
      retryable: false,
      nextActions: ['传 ["注释正文"]、"pads" 或 "all"'],
    });
  }
  saveRecord(file, record);
  return { removed: before - record.own.length, remaining: record.own.length, existed: true };
}

export function writeSample(file = samplePath) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, sampleText(), "utf8");
  saveRecord(file, sampleRecord());
  return file;
}

export function readForHuman(file = samplePath) {
  return fs.readFileSync(file, "utf8");
}

export function readForAgent(file = samplePath, options = {}) {
  const agent = options.agent || "";
  const fileName = path.basename(file);
  if (file.endsWith(".sansan-notes.json")) {
    const source = file.slice(0, -".sansan-notes.json".length);
    const sourceText = fs.existsSync(source) ? fs.readFileSync(source, "utf8") : "";
    return `${ledgerDetailForAgent(loadRecord(source), { sourceFile: source, sourceText, fileName: path.basename(source), ledgerFile: file })}\n`;
  }
  const text = readForHuman(file);
  const record = loadRecord(file);
  if (options.comments === "full") return fullTextView(text, record, fileName, { agent, ledgerPath: ledgerPath(file) });
  return reminderText(text, record, fileName, { ledgerPath: ledgerPath(file) });
}

export function endRound(file = samplePath) {
  const record = closeRound(loadRecord(file));
  saveRecord(file, record);
  return record;
}

export function checkSample(file = samplePath) {
  const human = readForHuman(file);
  const record = loadRecord(file);
  const fileName = path.basename(file);
  const agent = projectText(human, record, "writer-a", fileName);
  const other = projectText(human, record, "writer-b", fileName);
  const problems = [];
  const must = (ok, message) => {
    if (!ok) problems.push(message);
  };
  must(human.includes("export function alpha"), "human file lost alpha");
  must(human.includes("export function beta"), "human file lost beta");
  must(human.includes("export function gamma"), "human file lost gamma");
  for (const secret of HIDDEN_FROM_A) must(human.includes(secret), "human file lost " + secret);
  for (const secret of HIDDEN_FROM_A) must(!agent.includes(secret), "writer-a saw " + secret);
  must(agent.includes("脚手架：alpha 返回 1，beta 返回 2，gamma 返回 3。"), "base sentence missing");
  must(agent.includes("本轮自写可见句"), "this-round sentence missing");
  must(agent.includes('const label = "keep // this"'), "string with slashes was stripped");
  must(agent.includes("L8|  return 2;"), "trailing comment was not cut off the code");
  must(!agent.includes("L6|"), "hidden full-line comment stayed");
  must(agent.includes("基础注释") && agent.includes("施工注释") && agent.includes("强提醒"), "preamble missed a kind");
  must(agent.includes("人类命令") && agent.includes("@sansan-base") && agent.includes("@sansan-alert"), "preamble missed the marks");
  must(agent.includes("当前：允许") && agent.includes("当前：禁止"), "preamble missed the switches");
  must(agent.includes("本轮仍返回的行：11"), "own line was not announced");
  must(other.includes("旁人施工门禁戊"), "author lost this-round comment");
  must(!other.includes("本轮自写可见句"), "other author saw writer-a comment");

  const alertOn = normalizeRecord(record);
  alertOn.policy.alert = "allow";
  const alertView = projectText(human, alertOn, "writer-a", fileName);
  must(alertView.includes("门禁乙鱼九") && alertView.includes("强提醒第二句留在同一种里。"), "kind switch did not open every alert");
  must(!alertView.includes("门禁甲虫七"), "opening alerts revealed a work comment");

  const workOn = normalizeRecord(record);
  workOn.policy.base = "forbid";
  workOn.policy.work = "allow";
  const workView = projectText(human, workOn, "writer-a", fileName);
  must(!workView.includes("脚手架：alpha 返回 1"), "closing base left the human command");
  must(workView.includes("伪造基础门禁丁"), "forged base mark was not filed as work");
  must(workView.includes("门禁甲虫七续"), "opening work left a work comment out");

  const closed = normalizeRecord(record);
  closed.roundOpen = false;
  closed.own = [];
  const closedView = projectText(human, closed, "writer-a", fileName);
  must(!closedView.includes("本轮自写可见句"), "closed round still returned own comment");
  must(closedView.includes("export function gamma"), "closed round dropped code");

  const grown = human + "// 新写施工句甲\n";
  const added = ownFromDiff(human, grown, record, "writer-a", fileName);
  must(added.length === 1 && added[0].text === "新写施工句甲", "new comment was not filed as this-round work");
  const grownRecord = normalizeRecord(record);
  grownRecord.own = grownRecord.own.concat(added);
  const grownView = projectText(grown, grownRecord, "writer-a", fileName);
  must(grownView.includes("新写施工句甲"), "author could not read the comment just written");
  must(!projectText(grown, grownRecord, "writer-b", fileName).includes("新写施工句甲"), "another author read the new comment");
  const forged = human + "// @sansan-base 新写伪造句乙\n";
  const forgedAdd = ownFromDiff(human, forged, record, "writer-a", fileName);
  must(forgedAdd.length === 1 && forgedAdd[0].text === "@sansan-base 新写伪造句乙", "forged mark escaped work");

  const ledger = ledgerForAgent(record);
  for (const secret of HIDDEN_FROM_A) must(!ledger.includes(secret), "ledger view leaked " + secret);
  must(!ledger.includes("脚手架：alpha"), "ledger view leaked a base sentence");
  must(!ledger.includes("本轮自写可见句"), "ledger view leaked an own sentence");
  must(!RAW_READ_DENIED.includes("门禁"), "raw-read denial mentions a body");
  const kinds = classifyText(human, record, fileName);
  must(kinds.some((span) => span.kind === "base" && span.body.includes("脚手架")), "base was not recognized");
  must(kinds.some((span) => span.kind === "work" && span.body.includes("伪造基础门禁丁")), "forged line was not work");
  must(kinds.filter((span) => span.kind === "alert").length === 2, "alerts were not one kind");

  must(stripProjectionText("L8|  return 2;\n") === "  return 2;\n", "line prefix was not stripped to the code");
  const strippedHuman = stripProjectionText(human);
  must(strippedHuman.includes("export function alpha"), "stripped source lost alpha");
  must(!strippedHuman.includes("L1|"), "stripped source contains L1|");
  const strippedAgent = stripProjectionText(agent);
  must(!strippedAgent.includes("SANSAN-NOTES"), "stripped projection contains SANSAN-NOTES");
  must(!strippedAgent.includes("L1|"), "stripped projection contains L1|");
  must(strippedAgent.includes("export function alpha"), "stripped projection lost alpha");
  for (const secret of HIDDEN_FROM_A) must(!strippedAgent.includes(secret), "stripped projection revealed " + secret);
  const pySource = "# @sansan-base 脚手架句\nprint(1)\n# 施工句\n";
  const pyRecord = normalizeRecord({
    policy: { base: "allow", work: "forbid" },
    human: { base: ["脚手架句"] },
  });
  const pyView = projectText(pySource, pyRecord, "writer-a", "a.py");
  must(pyView.includes("脚手架句"), "python base sentence missing");
  must(pyView.includes("print(1)"), "python code missing");
  must(!pyView.includes("施工句"), "python work sentence leaked");
  const defaultRead = readForAgent(file, { agent: "writer-a" });
  for (const secret of HIDDEN_FROM_A) must(!defaultRead.includes(secret), "default read leaked " + secret);
  const reminded = reminderText(human, record, fileName, { ledgerPath: ledgerPath(file) });
  for (const secret of HIDDEN_FROM_A) must(!reminded.includes(secret), "reminder leaked " + secret);
  must(reminded.includes("[hidden-comment #c"), "reminder missed markers");
  must(reminded.includes("注释文件：" + ledgerPath(file)), "reminder missed ledger path");
  const fullView = fullTextView(human, record, fileName, { ledgerPath: ledgerPath(file) });
  for (const secret of HIDDEN_FROM_A) must(fullView.includes(secret), "full view lost " + secret);
  const padView = reminderText("const x = 1;\n// ⟪sansan:pad⟫\n", record, fileName);
  must(padView.includes("kind=pad"), "pad reminder missing");
  must(!padView.includes("⟪sansan:pad⟫"), "pad reminder leaked body");
  const detail = ledgerDetailForAgent(record, { sourceFile: file, sourceText: human, fileName });
  must(detail.includes("本轮自写可见句"), "ledger detail missed own text");
  return { ok: problems.length === 0, problems, agent };
}

function main() {
  const cmd = process.argv[2] || "check";
  const agent = process.argv[3] || "writer-a";
  if (cmd === "write") {
    writeSample();
    console.log("wrote sample");
    return;
  }
  if (!fs.existsSync(samplePath)) writeSample();
  if (cmd === "show-agent") {
    process.stdout.write(readForAgent(samplePath, { agent }));
    return;
  }
  if (cmd === "show-human") {
    process.stdout.write(readForHuman());
    return;
  }
  if (cmd === "show-ledger") {
    process.stdout.write(readForAgent(ledgerPath(samplePath), { agent }));
    return;
  }
  if (cmd === "end-round") {
    endRound();
    console.log("round closed");
    return;
  }
  const result = checkSample();
  if (!result.ok) {
    console.error(result.problems.join("\n"));
    process.exit(1);
  }
  console.log("comment-gate check passed");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
