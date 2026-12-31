import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { missingComponents } from "../../apps/zcode-cli/tests/optional-components.mjs";

test("Z05 only absent optional directories qualify for a diagnostic skip", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "component-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const component = join(root, "optional-plugin");
  const unexpectedFile = join(root, "invalid-component");
  const reason = missingComponents(root, component);
  assert.equal(reason, `Missing optional component directories: ${component}`);
  await mkdir(component);
  // Empty and partial installs must reach the original manifest and content assertions.
  assert.equal(missingComponents(component), false);
  await writeFile(unexpectedFile, "{}");
  assert.throws(() => missingComponents(unexpectedFile), /Expected component directory/);
});
