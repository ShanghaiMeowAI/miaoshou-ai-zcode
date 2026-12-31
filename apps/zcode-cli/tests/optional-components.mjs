import { statSync } from "node:fs";
import { resolve } from "node:path";

// 公开检出不包含全部可选组件。只在包目录缺席时报告跳过；目录存在就必须
// 运行全部原断言，清单漏发、模块损坏、权限错误等都不能被当作未安装。
export function missingComponents(...roots) {
  const missing = roots.filter((root) => {
    const path = resolve(import.meta.dirname, "../packages", root);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error(`Expected component directory: ${root}`);
    return !stat;
  });
  if (!missing.length) return false;
  const reason = `Missing optional component directories: ${missing.join(", ")}`;
  process.stderr.write(`[test prerequisite] ${reason}\n`);
  return reason;
}
