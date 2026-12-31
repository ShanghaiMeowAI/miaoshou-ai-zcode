import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tsImport } from "tsx/esm/api";

const { prepareTasksIndexStorage } = await tsImport(
  "../../packages/services/src/project-storage/startup.ts", import.meta.url,
);
for (const cause of [null, undefined, false, 0, new Error("original")]) {
  test(`Z02 lock probe preserves ${String(cause)} across close failure`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "storage-probe-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const { exec, close } = DatabaseSync.prototype;
    t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
      if (sql.includes("journal_mode")) throw cause;
      return exec.call(this, sql);
    });
    const closing = t.mock.method(DatabaseSync.prototype, "close", function () {
      close.call(this);
      throw new Error("secondary");
    });
    const phases = [];
    await assert.rejects(
      prepareTasksIndexStorage(join(dir, "index.sqlite"), (phase) => phases.push(phase)),
      (error) => Object.is(error, cause),
    );
    assert.equal(closing.mock.callCount(), 1);
    assert.deepEqual(phases, ["checking"]);
  });
}
