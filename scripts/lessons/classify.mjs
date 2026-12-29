// One policy for the worktree, a conversation delta, pushed trees and CI.
import { createRequire } from "node:module";
import { isDeepStrictEqual as equal } from "node:util";
import { docsOnly } from "./git.mjs";

const require = createRequire(import.meta.url);
const locale = /^src\/i18n\/locales\/(?:en|zh)\/[\w-]+\.json$/;
const source = /^src\/.*\.(?:ts|tsx)$/;
const critical =
  /(?:^src\/(?:types|lib\/(?:engine|background|session))\/|(?:acp|pcc-?remote|remote-desktop|credential|auth|permission|security|ssh|ipc|accountsettings|enginesettings|pi-runtime|release-history))/i;
export const testPatterns = {
  unit: /^(?:src|shared|electron)\/[\w/-]+(?:\.[\w-]+)*\.test\.tsx?$/,
  ui: /^tests\/ui\/[\w/-]+(?:\.[\w-]+)*\.e2e\.ts$/,
};
const mapFile = "shared/contracts/code-review-map.json";
const isDoc = (file) =>
  docsOnly([file]) || /^\.github\/(?:ISSUE_TEMPLATE\/|pull_request_template\.md$)/.test(file);
export const needsParser = (file) => (source.test(file) && !critical.test(file)) || file === "src/index.css";

// A translation edit may reorder placeholders but cannot drop, duplicate or rename them.
function tokens(value) {
  return (value.match(/\{\{[^{}]+\}\}|\$t\([^)]*\)|<\/?[\w-]+[^>]*>|%[sdif]|[{}]/g) || []).sort();
}
function stringsOnly(a, b) {
  if (a === b) return true;
  if (typeof a === "string" && typeof b === "string") return Boolean(b.trim()) && equal(tokens(a), tokens(b));
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b))
    return false;
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every((k) => Object.hasOwn(b, k) && stringsOnly(a[k], b[k]))
  );
}

const paint = /^(?:color|background-color|border(?:-(?:top|bottom|left|right))?-color|fill|stroke)$/;
const space =
  /^(?:border-radius|(?:padding|margin)(?:-(?:top|bottom|left|right|inline|block))?|(?:row-|column-)?gap)$/;
function cosmeticValue(prop, value) {
  if (paint.test(prop))
    return /^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|transparent|currentColor|black|white|var\(--[\w-]+\)|(?:oklch|rgb|rgba|hsl|hsla)\([.\d% /,-]+\))$/i.test(
      value,
    );
  return (
    space.test(prop) &&
    value.split(/\s+/).every((v) => /^(?:0|(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em|%)|var\(--[\w-]+\))$/.test(v))
  );
}
function cssLevel(before, after) {
  // Vite already depends on PostCSS under pnpm's isolated node_modules.
  let postcss;
  try {
    postcss = require("postcss");
  } catch {
    postcss = createRequire(require.resolve("vite"))("postcss");
  }
  const tree = (text) => {
    const root = postcss.parse(text);
    root.walkComments((comment) => {
      if (!/[@!]|stylelint|nosemgrep|prettier/i.test(comment.text)) comment.remove();
    });
    return root;
  };
  const a = tree(before),
    b = tree(after);
  if (a.toString() === b.toString()) return 0;
  const masked = (root) => {
    const props = [];
    root.walkDecls((d) => {
      if (cosmeticValue(d.prop, d.value)) {
        props.push(d.prop);
        d.value = "__paint__";
      }
    });
    return [root.toString(), props];
  };
  if (equal(masked(a), masked(b))) return 1;
  return 3;
}

const utility =
  /^(?:(?:dark|hover|focus|active|sm|md|lg|xl):)*(?:(?:m[trblxyse]?|p[trblxyse]?|gap(?:-[xy])?|size|w|h)-(?:px|\d+(?:\.\d+)?|\[\d+(?:px|rem)\])|rounded(?:-(?:none|sm|md|lg|xl|[2-4]xl|full|\[\d+px\]))?|(?:text|bg|border|fill|stroke)-(?:black|white|transparent|primary|secondary|accent|muted|foreground|muted-foreground|background|destructive|[a-z]+-\d{2,3}|\[#[\da-fA-F]{3,8}\])(?:\/\d+)?)$/;
function tsLevel(file, before, after) {
  const ts = require("typescript");
  // Preserve compiler, bundler and static-analysis directives even though they are comments.
  const directives = (text) =>
    text
      .split("\n")
      .flatMap((line, index) =>
        /@ts-|@jsx|@vite|@__PURE__|#__PURE__|\/\/\/|nosemgrep|eslint-|istanbul|@preserve/i.test(line)
          ? [[index, line]]
          : [],
      );
  if (!equal(directives(before), directives(after))) return 3;
  function shape(text) {
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    if (tree.parseDiagnostics.length) throw Error("TypeScript syntax");
    const structure = [],
      visible = [];
    function walk(node) {
      structure.push(node.kind);
      const children = node.getChildren(tree);
      if (children.length) children.forEach(walk);
      else {
        const attr =
          ts.isJsxAttribute(node.parent) && node.parent.initializer === node && ts.isStringLiteral(node)
            ? node.parent.name.getText(tree)
            : "";
        if (attr === "className") {
          visible.push(node.text);
          structure.push(node.text.split(/\s+/).filter((c) => c && !utility.test(c)));
        } else if (ts.isJsxText(node) || ["placeholder", "title", "aria-label", "alt"].includes(attr)) {
          visible.push(node.text);
          structure.push(tokens(node.text));
        } else structure.push(node.getText(tree));
      }
      structure.push(-1);
    }
    walk(tree);
    return { structure, visible };
  }
  const a = shape(before),
    b = shape(after);
  if (!equal(a.structure, b.structure)) return 2;
  return equal(a.visible, b.visible) ? 0 : 1;
}

function fileLevel(view, file) {
  if (isDoc(file)) return [0, "文档"];
  if (!view.original.has(file) || !view.files.has(file)) return [3, "新增或删除文件"];
  if (/^(?:public\/icon|src\/assets\/contact\/(?:qq|tg)-icon)\.png$/.test(file)) {
    const old = view.readBytes(file, view.base),
      next = view.readBytes(file);
    // Same PNG signature, IHDR size and dimensions, with a complete end marker.
    if (
      next.length > 45 &&
      next.subarray(0, 24).equals(old.subarray(0, 24)) &&
      next.subarray(-12).toString("hex") === "0000000049454e44ae426082" &&
      !old.equals(next)
    )
      return [1, "同尺寸 PNG 图标"];
    return [3, "图标尺寸或格式变化"];
  }
  if (critical.test(file)) return [3, "关键模块"];
  if (!locale.test(file) && !needsParser(file)) return [3, "基础设施或未知影响"];
  const before = view.read(file, view.base),
    after = view.read(file);
  if (before === after) return [3, "文件属性变化"];
  if (locale.test(file)) {
    const old = JSON.parse(before),
      next = JSON.parse(after);
    if (equal(old, next)) return [0, "翻译格式"];
    if (stringsOnly(old, next)) return [1, "仅翻译值，键与占位符不变"];
    return [3, "翻译结构或占位符变化"];
  }
  try {
    const level = file === "src/index.css" ? cssLevel(before, after) : tsLevel(file, before, after);
    return [level, ["注释或格式", "展示内容或样式", "组件逻辑", "非白名单改动"][level]];
  } catch {
    // An unavailable parser must never grant a lightweight exemption.
    return [3, "无法安全解析"];
  }
}

export function classify(view, { forceFull = false } = {}) {
  const entries = view.changed.map((file) => {
    const [level, reason] = fileLevel(view, file);
    return { file, level, reason };
  });
  const touched = entries.filter((e) => e.level >= 2).map((e) => e.file);
  let level = Math.max(0, ...entries.map((e) => e.level));
  const reasons = new Set(entries.map((e) => e.reason));
  const map = touched.length && view.files.has(mapFile) ? JSON.parse(view.read(mapFile)).relationships : [];
  const matching = map.filter((r) => touched.some((f) => r.sources.includes(f) || r.tests.includes(f)));
  const tests = [...new Set(matching.flatMap((r) => r.tests))];
  const unit = tests.filter((f) => testPatterns.unit.test(f));
  const ui = tests.filter((f) => testPatterns.ui.test(f));
  if (
    level === 2 &&
    (!unit.length ||
      !touched.every(
        (f) =>
          /^src\/components\//.test(f) && matching.some((r) => r.sources.includes(f) || r.tests.includes(f)),
      ) ||
      tests.some((f) => !view.files.has(f)) ||
      tests.length !== unit.length + ui.length)
  ) {
    level = 3;
    reasons.add("映射不完整或涉及运行时");
  }
  if (forceFull) {
    level = 3;
    reasons.add("完整回归");
  }
  return { level: "L" + level, touched, unit, ui, reasons: [...reasons] };
}

export function describe(plan) {
  return "Change classification: " + plan.level + " — " + (plan.reasons.join("、") || "无变更");
}
