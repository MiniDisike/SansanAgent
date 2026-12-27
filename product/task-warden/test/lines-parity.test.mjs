import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { conserveLines, padStyle } from "../kernel/lines.js";

const here = path.dirname(fileURLToPath(import.meta.url));

test("occupancy 自带的 lines.js 与内核 lines.js 必须逐字一致（防止两份行数守恒逻辑分叉）", () => {
  const a = fs.readFileSync(path.join(here, "..", "kernel", "lines.js"), "utf8");
  const b = fs.readFileSync(path.join(here, "..", "..", "occupancy", "lines.js"), "utf8");
  assert.equal(a, b);
});

test("占位行：各语言注释格式；缩进跟随块内；闭合行保持最后", () => {
  assert.equal(conserveLines("def f():\n    return 1", 4, "a.py").text.split("\n")[3], "    # ⟪sansan:pad⟫");
  assert.equal(conserveLines("<div>\n</div>", 3, "a.html").text.split("\n")[1], "<!-- ⟪sansan:pad⟫ -->");
  const js = conserveLines("function a() {\n  return 1;\n}", 5, "a.ts").text.split("\n");
  assert.equal(js[4], "}");
  assert.equal(js[2], "  // ⟪sansan:pad⟫");
  assert.equal(padStyle("x.json"), null);
});
