import { docsOnly } from "./git.mjs";

const note = (file) => /^lessons\/.+\.md$/.test(file) && file !== "lessons/README.md";
const sections = ["问题", "决策", "验证"];
const secret =
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{20,}|https?:\/\/[^\s/]+:[^\s/]+@|(?:password|accessToken|api[_-]?key)\s*[:=]\s*["']?[^\s"']{10,}/i;
const placeholder = /\b(?:TODO|TBD|FIXME)\b|待填写|待补充|此处填写/i;

function parse(file, text) {
  const title = text.match(/^# (.+)$/m)?.[1].trim() || "";
  const refs = (key) =>
    [...text.matchAll(new RegExp("^" + key + "：(.+)$", "gm"))].flatMap((match) =>
      match[1]
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
    );
  const body = sections.map(
    (section) =>
      text
        .split("## " + section + "\n")[1]
        ?.split(/^## /m)[0]
        .trim() || "",
  );
  return { file, title, paths: refs("关联"), tests: refs("测试"), removed: refs("移除"), body };
}

export function library(view) {
  return [...view.files]
    .filter(note)
    .sort()
    .map((file) => {
      const text = view.read(file).replaceAll("\r\n", "\n");
      if (secret.test(text)) throw Error("LESSON007 疑似敏感信息 " + file);
      return parse(file, text);
    });
}

function releaseOnly(view) {
  const release = [
    "package.json",
    "shared/contracts/docs-assets.json",
    "src/lib/release-history.ts",
    "src/i18n/locales/en/settings.json",
    "src/i18n/locales/zh/settings.json",
  ];
  if (!view.changed.includes("package.json") || !view.changed.every((f) => release.includes(f) || note(f)))
    return false;
  const old = JSON.parse(view.read("package.json", view.base));
  const next = JSON.parse(view.read("package.json"));
  return (
    old.version !== next.version && JSON.stringify({ ...old, version: next.version }) === JSON.stringify(next)
  );
}

export function check(view) {
  const errors = [];
  const titles = new Set();
  const touched = view.changed.filter(
    (file) => !docsOnly([file]) && !/^\.github\/(?:ISSUE_TEMPLATE\/|pull_request_template\.md$)/.test(file),
  );
  let covered = false;
  for (const item of library(view)) {
    const { file, title, paths, tests, removed, body } = item;
    if (!title || (!paths.length && !removed.length) || body.some((s) => !s))
      errors.push("LESSON002 缺少标题、关联、问题、决策或验证 " + file);
    if ([title, ...body].some((s) => placeholder.test(s) || /^[.。…-]+$/.test(s)))
      errors.push("LESSON003 请完成模板 " + file);
    if (titles.has(title)) errors.push("LESSON006 重复标题 " + file);
    titles.add(title);
    if (!view.changed.includes(file)) continue;
    for (const ref of [...paths, ...tests]) {
      if (!view.files.has(ref)) errors.push("LESSON005 " + file + " 引用了不存在的文件 " + ref);
    }
    for (const ref of removed) {
      if (view.files.has(ref) || (!view.original.has(ref) && !view.original.has(file)))
        errors.push("LESSON005 " + file + " 移除路径无效 " + ref);
    }
    if (!paths.concat(tests, removed).some((f) => touched.includes(f))) continue;
    const old = view.original.has(file)
      ? parse(file, view.read(file, view.base).replaceAll("\r\n", "\n"))
      : null;
    const normalize = (v) => v.join("").replace(/\s/g, "");
    if (!old || normalize(old.body) !== normalize(body)) covered = true;
    else errors.push("LESSON004 需要更新经验正文 " + file);
  }
  if (touched.length && !covered && !releaseOnly(view)) {
    errors.push(
      "LESSON001 请新增或更新 lessons/ 下的经验，关联至少一个本次修改的文件并记录决策和实际验证。\n" +
        touched.slice(0, 8).join("\n") +
        "\n参见 lessons/README.md",
    );
  }
  return errors;
}

function terms(text) {
  const tokens = text.toLowerCase().match(/[a-z0-9]{2,}|[\u4e00-\u9fff]+/g) || [];
  return new Set(
    tokens.flatMap((t) =>
      /^[\u4e00-\u9fff]/.test(t)
        ? Array.from({ length: t.length - 1 }, (_, i) => t.slice(i, i + 2))
        : /^(ts|tsx|src|lib|test|the|and|md|js|mjs|json|tests|scripts|lessons)$/.test(t)
          ? []
          : [t],
    ),
  );
}

export function search(view, query, paths = view.changed) {
  const words = terms(query);
  const pathWords = terms(paths.join(" "));
  return library(view)
    .map((item) => {
      const refs = item.paths.concat(item.tests);
      const keys = terms([item.file, item.title, ...refs].join(" "));
      const matches = [...words].filter((w) => keys.has(w)).length;
      const score =
        matches * 50 +
        (paths.some((p) => refs.includes(p)) ? 20 : 0) +
        Math.min(10, [...pathWords].filter((w) => keys.has(w)).length);
      return { item, score };
    })
    .filter((x) => x.score)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(({ item }) => item.file + " — " + item.title + "\n" + item.body[1].slice(0, 240))
    .join("\n");
}
