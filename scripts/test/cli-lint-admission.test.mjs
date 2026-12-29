import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  classifyLintDiagnostics,
  listCliLintPackages,
  parseLintCommand,
} from "../cli-lint-admission.mjs";

test("只接纳原样上游的行数诊断，其他错误与修改过的文件仍阻断", () => {
  const diagnostics = [
    { filename: "src/original.ts", code: "eslint(max-lines)", severity: "error" },
    { filename: "src/edited.ts", code: "eslint(max-lines)", severity: "error" },
    { filename: "src/original.ts", code: "typescript(no-explicit-any)", severity: "error" },
    { filename: "src/original.ts", code: "eslint(no-unused-vars)", severity: "warning" },
  ];
  const result = classifyLintDiagnostics(diagnostics, {
    relativeDirectory: "apps/zcode-cli/packages/example",
    pristine: new Set(["apps/zcode-cli/packages/example/src/original.ts"]),
  });
  assert.deepEqual(result.accepted, [diagnostics[0]]);
  assert.deepEqual(result.errors, diagnostics.slice(1, 3));
  assert.deepEqual(result.warnings, [diagnostics[3]]);
});

test("保留包原有参数；不默默绕过未知或复合命令", () => {
  assert.deepEqual(parseLintCommand("oxlint src tests --no-ignore"), [
    "src",
    "tests",
    "--no-ignore",
  ]);
  for (const command of [
    "tsc --noEmit",
    "oxlint src && echo done",
    "oxlint 'src path'",
    "oxlint --format text src",
  ])
    assert.throws(() => parseLintCommand(command), /不支持/);
});

test("干净检出允许没有 tools，存在时必须扫描，packages 和读取错误仍阻断", async (t) => {
  const cli = await mkdtemp(join(tmpdir(), "cli-lint-"));
  t.after(() => rm(cli, { recursive: true, force: true }));
  await assert.rejects(listCliLintPackages(cli), { code: "ENOENT" });
  const core = join(cli, "packages", "core");
  await mkdir(core, { recursive: true });
  await writeFile(join(cli, "packages", "README.md"), "");
  assert.deepEqual(await listCliLintPackages(cli), [core]);
  const tools = join(cli, "tools");
  await writeFile(tools, "");
  await assert.rejects(listCliLintPackages(cli), { code: "ENOTDIR" });
  await rm(tools);
  const tool = join(tools, "example");
  await mkdir(tool, { recursive: true });
  assert.deepEqual(await listCliLintPackages(cli), [core, tool]);
});
