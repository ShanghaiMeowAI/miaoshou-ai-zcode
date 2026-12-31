import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const cliPackage = resolve(root, "packages/cli");
const cli = resolve(cliPackage, "dist/zcode.cjs");
// 构建器从 CLI 工作区读取发布版本，子包版本仅用于工作区依赖。
const packageJson = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));

const runCli = async (args) =>
  execFileAsync(process.execPath, [cli, ...args]);

test("prints version", async () => {
  const { stdout } = await runCli(["--version"]);
  assert.equal(stdout.trim(), packageJson.version);
});

test("rejects removed hello command", async () => {
  await assert.rejects(
    runCli(["hello"]),
    (error) => error.code === 1 && /Unknown command: hello/.test(error.stderr),
  );
});

test("prints JSON doctor payload", async () => {
  const { stdout } = await runCli(["doctor", "--json"]);
  const payload = JSON.parse(stdout);
  assert.equal(payload.cli.name, "zcode");
  assert.equal(payload.cli.processName, "zcode-cli");
  assert.equal(payload.runtime.processTitle, "zcode-cli");
  assert.equal(payload.packaging.default, "node-bundle");
  assert.equal(payload.packaging.sea, "optional");
});

// Regression R5: simulate a partial checkout in a child process without touching real packages.
test("R5 missing documents cannot hide a browser manifest version mismatch", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mixed-components-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hook = join(dir, "mixed.cjs");
  await writeFile(
    hook,
    `
    const fs = require("node:fs");
    const asyncFs = require("node:fs/promises");
    const { normalize, sep } = require("node:path");
    const stat = fs.statSync, read = asyncFs.readFile;
    const pathOf = (p) => normalize(String(p)).split(sep).join("/");
    fs.statSync = function(p, options) {
      if (options?.throwIfNoEntry === false) {
        if (pathOf(p).endsWith("/packages/documents-plugin")) return undefined;
        if (pathOf(p).endsWith("/packages/browser-use-plugin")) return { isDirectory: () => true };
      }
      return stat.apply(this, arguments);
    };
    asyncFs.readFile = async function(p, options) {
      const path = pathOf(p);
      if (path.endsWith("/packages/browser-use-plugin/package.json")) return '{"version":"0.5.1"}';
      if (path.endsWith("/packages/browser-use-plugin/.zcode-plugin/plugin.json"))
        return '{"version":"99.99.99"}';
      return read.apply(this, arguments);
    };
    require("node:module").syncBuiltinESMExports();
  `,
  );
  const packages = join(root, "packages");
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  for (const [owner, args] of [
    [
      "bootstrap",
      [
        "../../node_modules/vitest/vitest.mjs",
        "run",
        "--maxWorkers=1",
        "tests/plugins.test.ts",
        "-t",
        "keeps every bundled plugin package, manifest, and seed version aligned",
      ],
    ],
    [
      "cli",
      [
        "--test",
        "--test-name-pattern=keeps SEA official plugin versions aligned",
        "tests/build-sea.test.mjs",
      ],
    ],
  ]) {
    await t.test(owner, async () => {
      await assert.rejects(
        execFileAsync(process.execPath, args, {
          cwd: join(packages, owner),
          env: { ...childEnv, NODE_OPTIONS: `--require="${hook}"`, NO_COLOR: "1" },
          timeout: 60000,
        }),
        (error) => {
          assert.equal(error.code, 1);
          assert.match(error.stdout + error.stderr, /99\.99\.99/);
          return true;
        },
      );
    });
  }
});

// 3B-07：在隔离工作区跑实际的部分安装检查，不能只验证收集器支持严格模式。
test("3B-07 partial SEA installs reject missing browser recording documentation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "partial-sea-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = join(dir, "apps/zcode-cli");
  const command = join(workspace, "packages/cli/tests/build-sea.test.mjs");
  await mkdir(dirname(command), { recursive: true });
  await mkdir(join(workspace, "tests"));
  await copyFile(join(cliPackage, "tests/build-sea.test.mjs"), command);
  await copyFile(join(root, "tests/optional-components.mjs"), join(workspace, "tests/optional-components.mjs"));
  await symlink(resolve(root, "../../node_modules"), join(dir, "node_modules"), "junction");
  await symlink(resolve(root, "../../scripts"), join(dir, "scripts"), "junction");
  await symlink(join(cliPackage, "scripts"), join(workspace, "packages/cli/scripts"), "junction");
  const browser = join(workspace, "packages/browser-use-plugin");
  for (const path of [
    ".zcode-plugin/plugin.json", "scripts/browser-client.mjs", "docs/api.json",
    "docs/documents.json", "docs/overview.md", "docs/workflow.md",
    "skills/control-browser/SKILL.md", "skills/web-gui-tester/SKILL.md",
  ]) {
    await mkdir(dirname(join(browser, path)), { recursive: true });
    await writeFile(join(browser, path), "{}");
  }
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const run = () => execFileAsync(process.execPath, [
    "--test", "--test-reporter=tap",
    "--test-name-pattern=includes bundled official plugin assets — browser-use", command,
  ], { env: childEnv, timeout: 60000 });
  await assert.rejects(run(), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stdout + error.stderr, /Missing browser-use runtime asset .*recording\.md/);
    return true;
  });
  await writeFile(join(browser, "docs/recording.md"), "Recording");
  assert.match((await run()).stdout, /# pass 1\b/);
});
