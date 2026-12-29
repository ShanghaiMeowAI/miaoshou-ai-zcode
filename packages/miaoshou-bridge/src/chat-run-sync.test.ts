import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const upsertBridgeRun = vi.fn();

vi.mock("./bridge-internal-client.js", () => ({
  upsertBridgeRun: (...args: unknown[]) => upsertBridgeRun(...args),
}));

describe("createRunSnapshotWriter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    upsertBridgeRun.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("节流写入 running 快照，finish 写 completed", async () => {
    const { createRunSnapshotWriter } = await import("./chat-run-sync.js");
    const blocks = [{ type: "text", content: "生成中" }];
    const writer = createRunSnapshotWriter({
      conversationId: 9,
      runId: "run_9",
      userId: "42",
      getBlocks: () => blocks,
    });
    writer.markDirty();
    writer.markDirty();
    expect(upsertBridgeRun).not.toHaveBeenCalled();
    vi.advanceTimersByTime(800);
    expect(upsertBridgeRun).toHaveBeenCalledTimes(1);
    expect(upsertBridgeRun.mock.calls[0]?.[0]).toMatchObject({
      conversationId: 9,
      runId: "run_9",
      status: "running",
      blocks,
    });
    await writer.finish();
    expect(upsertBridgeRun.mock.calls.at(-1)?.[0]).toMatchObject({
      status: "completed",
      blocks,
    });
  });

  // 修复依据：此前 finish() 无条件写 completed，轮次失败被记成正常完成
  it("finish 按真实终态写 failed / interrupted，并带上错误码与监控字段", async () => {
    const { createRunSnapshotWriter } = await import("./chat-run-sync.js");
    const writer = createRunSnapshotWriter({
      conversationId: 9,
      runId: "run_402",
      userId: "42",
      runKind: "chat",
      getBlocks: () => [{ type: "text", content: "本轮执行失败：Insufficient Balance" }],
    });
    await writer.finish({
      status: "failed",
      errorCode: "insufficient_balance",
      errorMessage: "Insufficient Balance",
      hasToolFailure: true,
      toolCallCount: 2,
      failedToolCount: 1,
      lastToolName: "backtest_run",
      lastToolErrorCode: "SERVICE_UNREACHABLE",
    });
    expect(upsertBridgeRun.mock.calls.at(-1)?.[0]).toMatchObject({
      status: "failed",
      errorCode: "insufficient_balance",
      errorMessage: "Insufficient Balance",
      runKind: "chat",
      hasToolFailure: true,
      toolCallCount: 2,
      failedToolCount: 1,
      lastToolName: "backtest_run",
      lastToolErrorCode: "SERVICE_UNREACHABLE",
    });

    const interrupted = createRunSnapshotWriter({
      conversationId: 9,
      runId: "run_stop",
      userId: "42",
      getBlocks: () => [],
    });
    await interrupted.finish({ status: "interrupted" });
    expect(upsertBridgeRun.mock.calls.at(-1)?.[0]).toMatchObject({ status: "interrupted" });
  });

  it("没有会话编号时不写（回写降级）", async () => {
    const { createRunSnapshotWriter } = await import("./chat-run-sync.js");
    const writer = createRunSnapshotWriter({
      conversationId: undefined,
      runId: "run_x",
      userId: "42",
      getBlocks: () => [],
    });
    writer.markDirty();
    vi.advanceTimersByTime(800);
    await writer.finish();
    expect(upsertBridgeRun).not.toHaveBeenCalled();
  });

  it("dispose 后不再写快照", async () => {
    const { createRunSnapshotWriter } = await import("./chat-run-sync.js");
    const writer = createRunSnapshotWriter({
      conversationId: 3,
      runId: "run_3",
      userId: "42",
      getBlocks: () => [],
    });
    writer.markDirty();
    writer.dispose();
    vi.advanceTimersByTime(2000);
    expect(upsertBridgeRun).not.toHaveBeenCalled();
  });
});
