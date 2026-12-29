/**
 * 运行快照同步：把桥接层轮次的状态写进平台 agent_runs 表，让
 * 旧链路的会话运行时接口（active_run_id / active_draft）与前端刷新后的
 * 运行恢复机制（/runs/{id}/stream 读快照）对桥接会话同样生效。
 * 节流写入，避免每个事件都打一次内部接口；失败静默降级（不影响对话）。
 *
 * 修复依据：此前 write 只接受 running | completed，finish() 无条件写 completed，
 * 轮次失败、用户停止都被记成正常完成，运营后台据此算出的成功率永远是 100%
 * （2026-12-28 DeepSeek 402 持续 7 小时无人发现）。终态由调用方按运行时事件判定。
 */
import {
  extractProviderErrorCode,
  reportBridgeModelFailure,
  reportBridgeRunRejected,
  upsertBridgeRun,
  type BridgeRunSnapshot,
} from "./bridge-internal-client.js";

const RUN_SNAPSHOT_THROTTLE_MS = 800;

/**
 * 运行时报出 turn.failed 时的统一处置：打结构化日志、留模型调用失败记录，返回终态所需的错误码与文案。
 * 聊天流与重试/编辑命令流共用，保证两条链路的失败口径一致。
 *
 * 修复依据：此前这个分支一行日志都没有，DeepSeek 402 持续 7 小时 pm2 日志里空无一物；
 * 模型调用表只登记成功且拿到 usage 的调用，运营后台里根本不存在失败的记录。
 */
export function recordTurnFailure(params: {
  runId: string;
  userId: string;
  conversationId?: number;
  turnKey: string;
  mode: string;
  failure: { error?: { message?: string; type?: string; code?: string } };
}): { code: string; message: string } {
  const message = params.failure.error?.message ?? "本轮执行失败";
  const code =
    params.failure.error?.code ?? params.failure.error?.type ?? extractProviderErrorCode(message);
  console.error(
    `[miaoshou-bridge] 轮次失败 run_id=${params.runId} user=${params.userId} mode=${params.mode} code=${code} message=${message}`,
  );
  if (params.conversationId !== undefined) {
    reportBridgeModelFailure({
      userId: params.userId,
      conversationId: params.conversationId,
      runId: params.runId,
      turnKey: params.turnKey,
      errorCode: code,
      errorMessage: message,
    });
  }
  return { code, message };
}

/**
 * 额度闸门在创建 agent_runs 之前就返回 429，此前平台无任何记录。
 * 上报一条 rejected 事实让运营看得到多少人、多少次被挡在门外（fire-and-forget，不阻塞返回 429）。
 */
export function reportQuotaRejected(params: {
  runId: string;
  userId: string;
  conversationId?: number;
  message: string;
}): void {
  reportBridgeRunRejected({
    runId: params.runId,
    userId: params.userId,
    errorCode: "AI_QUOTA_EXCEEDED",
    errorMessage: params.message,
    conversationId: params.conversationId,
  });
}

/** 轮次终态：由流路由按运行时事件判定，finish 时传给快照与平台事实表 */
export interface RunOutcome {
  status: "completed" | "failed" | "interrupted";
  errorCode?: string;
  errorMessage?: string;
  hasEmptyResponse?: boolean;
  hasToolFailure?: boolean;
  toolCallCount?: number;
  failedToolCount?: number;
  lastToolName?: string;
  lastToolErrorCode?: string;
  durationMs?: number;
}

type Block = Record<string, unknown>;

/**
 * 从落库卡片与运行时报出的失败里算出这一轮的终态。
 * 完成但既无助手文本、又无工具结果、又无挂起审批的，按空回答标记（平台归为失败）。
 */
export function buildRunOutcome(params: {
  blocks: Block[];
  turnFailure?: { code: string; message: string };
  interrupted: boolean;
  hasPendingApproval: boolean;
}): RunOutcome {
  const toolBlocks = params.blocks.filter((block) => block.type === "tool");
  const failedToolBlocks = toolBlocks.filter((block) => {
    const result = block.result;
    return typeof result === "object" && result !== null && (result as { ok?: boolean }).ok === false;
  });
  const lastFailed = failedToolBlocks.at(-1);
  const lastFailedResult = (lastFailed?.result ?? {}) as { error_type?: string };
  const hasAssistantText = params.blocks.some(
    (block) => block.type === "text" && typeof block.content === "string" && block.content.trim().length > 0,
  );
  const hasEmptyResponse =
    !params.turnFailure && !params.interrupted && !hasAssistantText && toolBlocks.length === 0 && !params.hasPendingApproval;
  return {
    status: params.interrupted ? "interrupted" : params.turnFailure ? "failed" : "completed",
    errorCode: params.turnFailure?.code,
    errorMessage: params.turnFailure?.message,
    hasEmptyResponse,
    hasToolFailure: failedToolBlocks.length > 0,
    toolCallCount: toolBlocks.length,
    failedToolCount: failedToolBlocks.length,
    lastToolName: lastFailed ? String(lastFailed.tool_name ?? lastFailed.name ?? "") : undefined,
    lastToolErrorCode: lastFailed ? String(lastFailedResult.error_type ?? "TOOL_FAILED") : undefined,
  };
}

export interface RunSnapshotWriter {
  /** 流开始立即写一次 running 快照（不等节流）：轮次开头刷新也要能
   *  拿到 active_run_id。不能用 finish() 代替——它写终态，会被
   *  运行时读取接口判为"无运行"。 */
  start(): void;
  /** 标记内容有更新，节流后写一次 running 快照。 */
  markDirty(): void;
  /** 轮次结束：按真实终态立即写一次快照。省略 outcome 时视为 completed（兼容只有正常收口的调用方）。 */
  finish(outcome?: RunOutcome): Promise<void>;
  dispose(): void;
}

export function createRunSnapshotWriter(params: {
  conversationId: number | undefined;
  runId: string;
  userId: string;
  runKind?: BridgeRunSnapshot["runKind"];
  getBlocks: () => Array<Record<string, unknown>>;
}): RunSnapshotWriter {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const startedAt = Date.now();

  const write = (snapshot: Omit<BridgeRunSnapshot, "conversationId" | "runId" | "userId" | "blocks">): void => {
    if (params.conversationId === undefined) return;
    upsertBridgeRun({
      conversationId: params.conversationId,
      runId: params.runId,
      userId: params.userId,
      blocks: params.getBlocks(),
      ...snapshot,
      ...(params.runKind ? { runKind: params.runKind } : {}),
    });
  };

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  return {
    start() {
      write({ status: "running" });
    },
    markDirty() {
      if (disposed || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (!disposed) write({ status: "running" });
      }, RUN_SNAPSHOT_THROTTLE_MS);
      timer.unref?.();
    },
    async finish(outcome?: RunOutcome) {
      clearTimer();
      const final = outcome ?? { status: "completed" as const };
      write({
        status: final.status,
        errorCode: final.errorCode,
        errorMessage: final.errorMessage,
        hasEmptyResponse: final.hasEmptyResponse,
        hasToolFailure: final.hasToolFailure,
        toolCallCount: final.toolCallCount,
        failedToolCount: final.failedToolCount,
        lastToolName: final.lastToolName,
        lastToolErrorCode: final.lastToolErrorCode,
        durationMs: final.durationMs ?? Date.now() - startedAt,
      });
    },
    dispose() {
      disposed = true;
      clearTimer();
    },
  };
}
