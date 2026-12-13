import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { releaseDefines, bundleDependencies, ENTRY_SHELLS, PREBUILT_ENTRIES, setBundleVersion, stageExtension } from "../pack-release.ts";

const manifest = {
  version: "19.2.1",
  files: ["dist/cli.js"],
  engines: { bun: ">=1.4.4" },
  dependencies: {
    "@oh-my-pi/pi-natives": "catalog:",
    "@babel/parser": "catalog:",
    "puppeteer-core": "catalog:",
    "@oh-my-pi/pi-utils": "catalog:",
  },
};

test("release dependencies include only imported externals at their checkout pins", () => {
  const source = `import "node:fs";
    import "./defaults.json-12345678.zst";
    import "@oh-my-pi/pi-natives/path";
    import "@oh-my-pi/pi-natives";
    export const browser = () => import("puppeteer-core/internal/revisions.js");
    export const parser = () => import("@babel/parser");`;
  const catalog = {
    "@oh-my-pi/pi-natives": "19.2.1",
    "@babel/parser": "^7.29.7",
    "puppeteer-core": "25.3.0",
    "@oh-my-pi/pi-utils": "19.2.1",
  };
  const lock = {
    "@oh-my-pi/pi-natives": ["@oh-my-pi/pi-natives@workspace:packages/natives"],
    "@babel/parser": ["@babel/parser@7.29.9"],
    "puppeteer-core": ["puppeteer-core@25.3.0"],
    "@oh-my-pi/pi-utils": ["@oh-my-pi/pi-utils@workspace:packages/utils"],
  } as const;
  expect(bundleDependencies(source, manifest, catalog, lock)).toEqual({
    "@babel/parser": "7.29.9",
    "@oh-my-pi/pi-natives": "19.2.1",
    "puppeteer-core": "25.3.0",
  });
  expect(() => bundleDependencies('import "unlocked";', manifest, catalog, lock)).toThrow("No exact omp runtime dependency version for unlocked");
});

test("release VERSION changes without changing stock workspace metadata", () => {
  const bundled = 'var $v="19.2.1",engines;var metadata={version:"19.2.1"};a=[],version=$v,ua=`omp/${version}`;';
  expect(setBundleVersion(bundled, "19.2.1", "19.2.1-cgs.3"))
    .toBe('var $v="19.2.1",engines;var metadata={version:"19.2.1"};a=[],version="19.2.1-cgs.3",ua=`omp/${version}`;');
  expect(() => setBundleVersion(bundled, "19.2.2", "19.2.2-cgs.1")).toThrow("omp VERSION is not the expected 19.2.2");
});

test("release stages compiled entries behind stable TS shells", async () => {
  const stage = await mkdtemp(path.join(os.tmpdir(), "cgs-pack-test-"));
  try {
    await stageExtension(stage);

    // Every runtime entry is compiled beside its source, and the checkout's TS tree is not shipped.
    for (const entry of PREBUILT_ENTRIES) {
      expect(await Bun.file(path.join(stage, entry.replace(/\.ts$/, ".js"))).exists()).toBe(true);
    }
    expect(await Bun.file(path.join(stage, "packages/connect/src/remote/daemon/unit.ts")).exists()).toBe(false);
    expect([...new Bun.Glob("**/*.ts").scanSync({ cwd: stage })].sort()).toEqual(Object.keys(ENTRY_SHELLS).sort());
    for (const [file, text] of Object.entries(ENTRY_SHELLS)) {
      expect(await Bun.file(path.join(stage, file)).text()).toBe(text);
    }

    expect([...new Bun.Glob("dist/cgs/*.js").scanSync({ cwd: stage })].length).toBeGreaterThan(0);
    if (process.platform !== "win32") expect((await stat(path.join(stage, "scripts/cgs.ts"))).mode & 0o777).toBe(0o755);

    // Relative `import.meta.url` lookups resolve at exactly the source depth.
    const sidecar = await readFile(path.join(stage, "packages/connect/src/desktop/sidecar.js"), "utf8");
    expect(sidecar).toContain('"../remote/daemon/module.ts"');
    expect(sidecar).toContain('"../../../../package.json"');
    const launcher = await readFile(path.join(stage, "scripts/release-launcher.js"), "utf8");
    expect(launcher).toContain("import.meta.dir");
    expect(launcher).toMatch(/from "\.\.\/dist\/cgs\/[^"]+\.js"/);

    // The bundled yaml and @noble/* still ship their licenses.
    expect(await Bun.file(path.join(stage, "vendor/yaml.LICENSE")).exists()).toBe(true);
    expect(await Bun.file(path.join(stage, "vendor/-noble-hashes.LICENSE")).exists()).toBe(true);
    expect(await Bun.file(path.join(stage, "packages/connect/src/bench/extension.js")).exists()).toBe(false);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
});

test("release stages optional --bench extension only when benchDir is provided", async () => {
  const stage = await mkdtemp(path.join(os.tmpdir(), "cgs-pack-bench-stage-"));
  const benchDir = await mkdtemp(path.join(os.tmpdir(), "cgs-pack-bench-src-"));
  try {
    await mkdir(path.join(benchDir, "src/extension"), { recursive: true });
    await writeFile(
      path.join(benchDir, "src/extension/index.ts"),
      'export const apiVersion = 1;\nexport function mountBenchExtension(host) { host.register("bench.status", () => ({ state: "idle" })); return { dispose() {} }; }\n',
    );
    await stageExtension(stage, { benchDir });
    const compiled = path.join(stage, "packages/connect/src/bench/extension.js");
    expect(await Bun.file(compiled).exists()).toBe(true);
    expect(await readFile(compiled, "utf8")).toContain("mountBenchExtension");
   } finally {
     await rm(stage, { recursive: true, force: true });
    await rm(benchDir, { recursive: true, force: true });
   }
 });

test("compiled API binding ignores both runtime variables and only accepts an explicit build origin", async () => {
  const buildOrigin = "http://127.0.0.1:43210";
  const runtime = { CGS_BASE_URL: "http://127.0.0.1:9999", CGS_BUILD_BASE_URL: "https://unused.invalid" };
  const stage = await mkdtemp(path.join(os.tmpdir(), "cgs-binding-"));
  try {
    for (const origin of ["", buildOrigin]) {
      const result = await Bun.build({
        entrypoints: [path.resolve(import.meta.dir, "../../packages/connect/src/defaults.ts")],
        target: "bun", outdir: stage, naming: origin ? "test.js" : "official.js",
        define: releaseDefines({ CGS_BASE_URL: runtime.CGS_BASE_URL, CGS_BUILD_BASE_URL: origin && origin + "/" }),
      });
      const api = await import(result.outputs[0]!.path);
      expect(api.logicalOrigin(runtime)).toBe(origin || "https://ai.cicori.com");
      expect(api.candidatesFrom(runtime)).toEqual(origin ? [origin] : api.DEFAULT_CANDIDATES);
      expect(api.candidatesFrom(runtime)).not.toContain(runtime.CGS_BASE_URL);
      expect(api.hasCustomBaseUrl(runtime)).toBe(Boolean(origin));
    }
    for (const invalid of ["invalid", "ftp://localhost", "https://example.org/path"]) {
      expect(() => releaseDefines({ CGS_BUILD_BASE_URL: invalid })).toThrow("CGS_BUILD_BASE_URL");
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
});
