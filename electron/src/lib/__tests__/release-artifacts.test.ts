import fs from "fs";
import { createRequire } from "module";
import path from "path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(__dirname, "../../../..");
const requireFromTest = createRequire(import.meta.url);
const {
  normalizeAsarEntry,
  toAsarLookupEntry,
} = requireFromTest(path.join(repoRoot, "scripts/lib/asar-entry-path.js")) as {
  normalizeAsarEntry: (entry: string) => string;
  toAsarLookupEntry: (
    entry: string,
    pathApi?: { join: (...paths: string[]) => string },
  ) => string;
};

describe("release artifact configuration", () => {
  it("uses native separators when looking up normalized ASAR entries", () => {
    const listedEntry = "\\dist\\assets\\ImageAnnotationEditor-D9S_tWj1.js";

    expect(normalizeAsarEntry(listedEntry)).toBe(
      "dist/assets/ImageAnnotationEditor-D9S_tWj1.js",
    );
    expect(toAsarLookupEntry(listedEntry, path.win32)).toBe(
      "dist\\assets\\ImageAnnotationEditor-D9S_tWj1.js",
    );
    expect(toAsarLookupEntry(listedEntry, path.posix)).toBe(
      "dist/assets/ImageAnnotationEditor-D9S_tWj1.js",
    );
  });

  it("uses explicit platform and architecture names for downloadable installers", () => {
    const config = requireFromTest(path.join(repoRoot, "electron-builder.config.js"));

    expect(config.mac.artifactName).toBe("${productName}-${version}-mac-${arch}.${ext}");
    expect(config.dmg.artifactName).toBe("${productName}-${version}-mac-${arch}.${ext}");
    expect(config.nsis.artifactName).toBe("${productName}-${version}-windows-${arch}-setup.${ext}");
    expect(config.appx.artifactName).toBe("${productName}-${version}-windows-${arch}-store.${ext}");
  });

  it("publishes only selected release assets from CI", () => {
    const workflow = fs.readFileSync(path.join(repoRoot, ".github/workflows/build.yml"), "utf8");
    const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };

    expect(workflow).not.toContain("--publish ${{ startsWith(github.ref, 'refs/tags/v') && 'always' || 'never' }}");
    expect(workflow).toContain("--publish never");
    expect(workflow).toContain("--win appx");
    expect(workflow).toContain("name: PccAgent-Microsoft-Store");
    expect(workflow).toContain("path: release/**/*.appx");
    expect(workflow).toContain("default: false");
    expect(workflow).toContain("github.event_name == 'workflow_dispatch' && inputs.diagnostic_build == true");
    expect(workflow).toContain('PCC_DIAGNOSTIC_BUILD: "1"');
    expect(workflow).toContain("name: PccAgent-Windows-Diagnostic");
    expect(workflow).not.toContain("aarch64-pc-windows-msvc");
    expect(packageJson.scripts["dist:win:store"]).not.toContain("--arm64");
    expect(packageJson.scripts["dist:win:store"]).not.toContain("aarch64-pc-windows-msvc");
    expect(workflow).toContain("bash scripts/publish-assets.sh dist-assets");
    expect(workflow).toContain("needs: [build-mac, build-win, build-linux]");
    expect(workflow).not.toContain("delete-asset");
  });

  it("checks assets and creates a draft before uploading and publishing", () => {
    const script = fs.readFileSync(path.join(repoRoot, "scripts/publish-assets.sh"), "utf8");
    expect(script).toMatch(/Incomplete platform artifacts[\s\S]*gh release create.*--draft[\s\S]*gh release upload[\s\S]*gh release edit/);
    expect(script).not.toMatch(/delete-asset|upload.*\|\| true/);
  });

  it("keeps the full Pi quality workflow required and reused by releases", () => {
    const qualityWorkflow = fs.readFileSync(
      path.join(repoRoot, ".github/workflows/quality.yml"),
      "utf8",
    );
    const releaseWorkflow = fs.readFileSync(
      path.join(repoRoot, ".github/workflows/build.yml"),
      "utf8",
    );

    expect(qualityWorkflow).toContain("name: quality");
    expect(qualityWorkflow).toContain("workflow_call:");
    expect(qualityWorkflow).toContain("pull_request:");
    expect(qualityWorkflow).toContain("node-version: 22.19.0");
    expect(qualityWorkflow).toContain("pnpm install --frozen-lockfile");
    expect(qualityWorkflow).toContain("review.sh --ci");
    expect(qualityWorkflow).toContain("node scripts/lessons/cli.mjs ci");
    expect(qualityWorkflow).toContain("node scripts/check-release-docs.mjs");
    expect(qualityWorkflow).toContain("node scripts/check-test-map.mjs");
    expect(qualityWorkflow).toContain("pnpm test:ui");
    expect(qualityWorkflow).toContain("needs: [lessons, regression, ui]");
    const review = fs.readFileSync(path.join(repoRoot, "scripts/agent-workflow/review.sh"), "utf8");
    for (const command of [
      "pnpm test",
      "pnpm typecheck",
      "pnpm build",
      "pnpm test:pi-integration",
      "pnpm test:electron-recovery",
      "pnpm pi:runtime:check",
      "electron-builder --config electron-builder.config.js",
      "pnpm package:smoke",
    ]) {
      expect(review).toContain(command);
    }
    expect(qualityWorkflow).not.toMatch(/continue-on-error:\s*true/);
    expect(releaseWorkflow).toContain("uses: ./.github/workflows/quality.yml");
  });
});
