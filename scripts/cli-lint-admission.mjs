import { readdir } from "node:fs/promises";
import { posix, resolve } from "node:path";

/** 仓库可能没有独立的 tools 包。只允许目录缺席，已有目录的读取错误仍需上报。 */
export async function listCliLintPackages(cli) {
  const parents = ["packages"];
  if ((await readdir(cli)).includes("tools")) parents.push("tools");
  const packages = [];
  for (const parent of parents) {
    const entries = await readdir(resolve(cli, parent), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) packages.push(resolve(cli, parent, entry.name));
    }
  }
  return packages;
}

/** 当前各包都是直接 oxlint；未知脚本必须显式接入，不能被枚举器悄悄漏过。 */
export function parseLintCommand(command) {
  if (!/^oxlint(?: [\w./*-]+)*$/u.test(command) || /(?:--format| -f)(?: |$)/u.test(command))
    throw new Error(`不支持的 CLI lint 命令：${command}`);
  return command.split(" ").slice(1);
}

export function classifyLintDiagnostics(diagnostics, { relativeDirectory, pristine }) {
  const accepted = [],
    errors = [],
    warnings = [];
  for (const diagnostic of diagnostics) {
    const path = posix.normalize(
      posix.join(relativeDirectory, diagnostic.filename.replaceAll("\\", "/")),
    );
    if (diagnostic.severity !== "error") warnings.push(diagnostic);
    else if (diagnostic.code === "eslint(max-lines)" && pristine.has(path))
      accepted.push(diagnostic);
    else errors.push(diagnostic);
  }
  return { accepted, errors, warnings };
}
