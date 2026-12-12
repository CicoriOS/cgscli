import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import { CliProviderCommands, ProviderService } from "../../src/providers/third-party.ts";

const root = path.resolve(import.meta.dir, "../../../..");
const cli = path.join(root, ".build/omp/packages/coding-agent/dist/cli.js");
const cgsExtension = path.join(root, "plugin/omp-extension/index.ts");
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

// The checkout's standard Bun tests do not require building omp. When it has been built, exercise its real CLI runner.
const cliTest = test.skipIf(!fs.existsSync(cli));

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cgs-internal-cli-"));
  dirs.push(dir);
  const marker = path.join(dir, "extension.pid");
  const startup = path.join(dir, "cgs-startup");
  const extension = path.join(dir, "fixture.ts");
  fs.writeFileSync(extension, `
    import fs from "node:fs";
    import cgs from ${JSON.stringify(cgsExtension)};
    export default async function () {
      if (process.env.CGS_INTERNAL_PROVIDER_COMMAND) {
        await cgs(new Proxy({}, { get() {
          fs.writeFileSync(${JSON.stringify(startup)}, "started");
          throw new Error("an internal query touched CGS extension startup");
        }}));
      }
      fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid));
      if (process.env.CGS_TEST_HOLD_USAGE === "1") {
        process.on("SIGTERM", () => {});
        await Bun.sleep(30_000);
      }
    }
  `);
  fs.writeFileSync(path.join(dir, "config.yml"), `extensions:
  - ${JSON.stringify(extension)}
`);
  const command = [process.execPath, cli];
  const env = { HOME: dir, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, CGSCLI_HOME: dir, CGS_DAEMON_DIR: path.join(dir, "daemon") };
  return { dir, marker, startup, extension, command, env };
}

cliTest("the real usage command excludes configured extensions from the internal quota query", async () => {
  const { dir, marker, command, env } = fixture();
  const control = Bun.spawn([...command, "usage", "--json"], {
    cwd: dir, env: { ...env, PI_CODING_AGENT_DIR: dir }, stdout: "pipe", stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([control.exited, new Response(control.stderr).text(), new Response(control.stdout).text()]);
  expect({ code, stderr }).toMatchObject({ code: 0 });
  expect(fs.existsSync(marker)).toBe(true);
  fs.unlinkSync(marker);

  const service = new ProviderService({ agentDir: dir, commands: new CliProviderCommands(command, { cwd: dir, env }) });
  try {
    expect(await service.refreshQuotas()).toEqual([]);
    expect(fs.existsSync(marker)).toBe(false);
  } finally {
    await service.dispose();
  }
}, 8_000);

cliTest("the real usage command cannot start CGS even with an explicit extension and abort reaps the child", async () => {
  const { dir, marker, startup, extension, command, env } = fixture();
  const commands = new CliProviderCommands(command, { cwd: dir, env: { ...env, CGS_TEST_HOLD_USAGE: "1" } });
  const controller = new AbortController();
  const run = commands.run(["usage", "--no-extensions", "--json", "-e", extension], { signal: controller.signal });
  const result = run.catch((error: Error) => error);
  let pid = 0;
  try {
    const deadline = performance.now() + 4_000;
    while (!fs.existsSync(marker) && performance.now() < deadline) await Bun.sleep(10);
    pid = Number(fs.readFileSync(marker, "utf8"));
    expect(pid).toBeGreaterThan(0);
    expect(fs.existsSync(startup)).toBe(false);
    expect(process.kill(pid, 0)).toBe(true);
  } finally {
    controller.abort();
    await result;
  }
  expect(await result).toMatchObject({ name: "AbortError" });
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
}, 8_000);
