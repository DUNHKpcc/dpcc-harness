import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../../..");

function collectTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "__tests__") {
        continue;
      }
      collectTsFiles(full, out);
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

function collectRegisteredMainChannels(electronSrcDir: string): {
  handleChannels: Set<string>;
  onChannels: Set<string>;
} {
  const handleChannels = new Set<string>();
  const onChannels = new Set<string>();

  for (const file of collectTsFiles(electronSrcDir)) {
    const content = fs.readFileSync(file, "utf8");
    const stringConstants = new Map<string, string>();
    for (const match of content.matchAll(/\bconst\s+([A-Z0-9_]+)\s*=\s*["']([^"']+)["']/g)) {
      stringConstants.set(match[1], match[2]);
    }

    for (const match of content.matchAll(/ipcMain\.handle\(\s*(?:["']([^"']+)["']|([A-Z0-9_]+))/g)) {
      const channel = match[1] ?? (match[2] ? stringConstants.get(match[2]) : undefined);
      if (channel) handleChannels.add(channel);
    }

    for (const match of content.matchAll(/ipcMain\.on\(\s*(?:["']([^"']+)["']|([A-Z0-9_]+))/g)) {
      const channel = match[1] ?? (match[2] ? stringConstants.get(match[2]) : undefined);
      if (channel) onChannels.add(channel);
    }
  }

  return { handleChannels, onChannels };
}

function collectObjectLeafPaths(
  expr: ts.ObjectLiteralExpression,
  prefix: string,
  out: Set<string>,
): void {
  for (const prop of expr.properties) {
    if (
      !(ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop) || ts.isMethodDeclaration(prop))
      || !prop.name
    ) {
      continue;
    }
    const name = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
    if (!name) continue;
    const full = prefix ? `${prefix}.${name}` : name;
    if (ts.isPropertyAssignment(prop) && ts.isObjectLiteralExpression(prop.initializer)) {
      collectObjectLeafPaths(prop.initializer, full, out);
    } else {
      out.add(full);
    }
  }
}

function collectTypeLiteralLeafPaths(
  typeLit: ts.TypeLiteralNode,
  prefix: string,
  out: Set<string>,
): void {
  for (const member of typeLit.members) {
    if (!(ts.isPropertySignature(member) || ts.isMethodSignature(member)) || !member.name) {
      continue;
    }
    const name = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) ? member.name.text : null;
    if (!name) continue;
    const full = prefix ? `${prefix}.${name}` : name;
    if (ts.isPropertySignature(member) && member.type && ts.isTypeLiteralNode(member.type)) {
      collectTypeLiteralLeafPaths(member.type, full, out);
    } else {
      out.add(full);
    }
  }
}

function extractPreloadClaudeApiPaths(filePath: string): Set<string> {
  const content = fs.readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const paths = new Set<string>();

  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "exposeInMainWorld"
      && node.arguments.length >= 2
      && ts.isStringLiteral(node.arguments[0])
      && node.arguments[0].text === "claude"
      && ts.isObjectLiteralExpression(node.arguments[1])
    ) {
      collectObjectLeafPaths(node.arguments[1], "", paths);
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return paths;
}

function extractWindowClaudeApiPaths(filePath: string): Set<string> {
  const content = fs.readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const paths = new Set<string>();

  function visit(node: ts.Node) {
    if (ts.isInterfaceDeclaration(node) && node.name.text === "Window") {
      for (const member of node.members) {
        if (
          ts.isPropertySignature(member)
          && member.name
          && ts.isIdentifier(member.name)
          && member.name.text === "claude"
          && member.type
          && ts.isTypeLiteralNode(member.type)
        ) {
          collectTypeLiteralLeafPaths(member.type, "", paths);
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return paths;
}

describe("Electron preload <-> ipcMain <-> Window.claude contract parity", () => {
  it("registers an ipcMain.handle handler for every ipcRenderer.invoke channel in preload.ts", () => {
    const preload = fs.readFileSync(path.join(REPO_ROOT, "electron/src/preload.ts"), "utf8");
    const invokeChannels = new Set(
      [...preload.matchAll(/ipcRenderer\.invoke\(\s*["']([^"']+)["']/g)].map((m) => m[1]),
    );
    const { handleChannels } = collectRegisteredMainChannels(path.join(REPO_ROOT, "electron/src"));

    const missing = [...invokeChannels].filter((channel) => !handleChannels.has(channel)).sort();
    expect(invokeChannels.size).toBeGreaterThan(100);
    expect(missing, "preload invokes missing ipcMain.handle registrations").toEqual([]);
  });

  it("registers an ipcMain.on handler for every ipcRenderer.send channel in preload.ts", () => {
    const preload = fs.readFileSync(path.join(REPO_ROOT, "electron/src/preload.ts"), "utf8");
    const sendChannels = new Set(
      [...preload.matchAll(/ipcRenderer\.send\(\s*["']([^"']+)["']/g)].map((m) => m[1]),
    );
    const { onChannels } = collectRegisteredMainChannels(path.join(REPO_ROOT, "electron/src"));

    const missing = [...sendChannels].filter((channel) => !onChannels.has(channel)).sort();
    expect(sendChannels.size).toBeGreaterThan(0);
    expect(missing, "preload sends missing ipcMain.on registrations").toEqual([]);
  });

  it("keeps all nested window.claude API paths in sync between preload.ts and src/types/window.d.ts", () => {
    const preloadPaths = extractPreloadClaudeApiPaths(path.join(REPO_ROOT, "electron/src/preload.ts"));
    const windowPaths = extractWindowClaudeApiPaths(path.join(REPO_ROOT, "src/types/window.d.ts"));

    const missingInTypes = [...preloadPaths].filter((k) => !windowPaths.has(k)).sort();
    const missingInPreload = [...windowPaths].filter((k) => !preloadPaths.has(k)).sort();

    expect(preloadPaths.size).toBeGreaterThan(150);
    expect(missingInTypes, "API paths exposed in preload.ts but missing from src/types/window.d.ts").toEqual([]);
    expect(missingInPreload, "API paths declared in src/types/window.d.ts but missing from preload.ts").toEqual([]);
  });

  it("preserves cross-architecture resilience invariants from historical bug regressions", () => {
    const mainTs = fs.readFileSync(path.join(REPO_ROOT, "electron/src/main.ts"), "utf8");
    const appSettingsTs = fs.readFileSync(path.join(REPO_ROOT, "electron/src/lib/app-settings.ts"), "utf8");
    const jsonStoreTs = fs.readFileSync(path.join(REPO_ROOT, "electron/src/lib/json-file-store.ts"), "utf8");

    // B2 invariant: single-instance lock prevents flashing duplicate GUI windows
    expect(mainTs).toContain("requestSingleInstanceLock");
    // B9 invariant: AppSettings cache invalidates when external tools edit settings.json
    expect(appSettingsTs).toMatch(/mtimeMs/);
    // B3 invariant: encrypted JsonFileStore tolerates pre-ready safeStorage unavailability
    expect(jsonStoreTs).toContain("isEncryptionAvailable");
  });
});
