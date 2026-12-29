import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { IZCodeAgentService, IProjectService, type ServiceCollection } from "@zcode/services";
import {
  applyIdentityToMcpServers,
  clearSessionOwner,
  extractMiaoshouIdentity,
  registerSessionOwner,
  rememberUserToken,
} from "./index.js";
import {
  acquireConversationTurnSlot,
  emitDeniedResumeToolResult,
  registerUserTokenRoute,
  streamLegacyConversationNotice,
} from "./chat-session-gate.js";

import {
  DEFAULT_WORKSPACE_PATH,
  HEARTBEAT_INTERVAL_MS,
  MAX_CONCURRENT_STREAMS_PER_USER,
  MAX_RUNS_PER_USER,
  MAX_TRACKED_PER_USER,
  PENDING_PERMISSION_TTL_MS,
  SESSION_TOOL_DENYLIST,
  applySyntheticToolResult,
  consumeSessionEventId,
  conversationSessionMap,
  createProjectIdResolver,
  pendingPermissions,
  occupyStreamSlot,
  recordDeniedToolResult,
  rememberTracked,
  runExecutionRegistry,
  runRegistry,
  runCancelHandlers,
  type PendingPermission,
} from "./chat-shared.js";
import { primeQuantToolTitles } from "./quant-tool-titles.js";
import { startSessionIdleSweep } from "./chat-idle-sweep.js";
import { createRowServiceCache, resolveTurnEntityId } from "./chat-row-query.js";
import { attachTurnHub } from "./chat-turn-hub.js";
import { registerChatGuard } from "./chat-registration.js";
import { registerRunReconnectRoutes } from "./chat-run-reconnect.js";
import {
  handlePermissionRequestedEvent,
  parsePendingResume,
  registerApprovalRoutes,
  resolvePermissionWith,
  sweepExpiredPendingWith,
} from "./approval-routes.js";
import {
  dropDeltaWhenOverflow,
  handleSessionEvent,
  type StreamAccumulator,
} from "./chat-stream-events.js";
import { registerHistoryCommandRoutes } from "./chat-command-ops.js";
import { resolveRequestedModel, switchSessionModel } from "./chat-model-selection.js";
import {
  bootstrapTurnPersistence,
  persistChatTurn,
  persistResumeUserAction,
  replayDeniedToolResults,
} from "./chat-persistence.js";
import { buildRunOutcome, recordTurnFailure, reportQuotaRejected } from "./chat-run-sync.js";
import {
  fetchBridgeQuota,
  mapZcodeTurnUsageToQuotaUsage,
  reportBridgeUsage,
  resolveBridgeConversation,
  saveBridgeConversationSession,
  type ZcodeTurnUsage,
} from "./bridge-internal-client.js";
import { recoverTrackedConversation, createTrackedRecovery } from "./chat-session-recovery.js";
import {
  executeGoalCommand,
  goalCommandUsesModel,
  parseGoalCommand,
} from "./goal-commands.js";

// 对话 token 额度闸门开关：与 miaoshou-api-agent 的同名开关保持同一状态
// （CONTRACT.md 已知缺口二期），一条链路开一条链路关会让配额口径分裂
const QUOTA_ENFORCEMENT_ENABLED = ["1", "true", "yes", "on"].includes(
  (process.env.AGENT_QUOTA_ENFORCEMENT_ENABLED ?? "").trim().toLowerCase(),
);

export function registerMiaoshouChatRoutes(app: Hono, services: ServiceCollection): void {
  const workspacePath = process.env.ZCODE_SERVER_WORKSPACE?.trim() || DEFAULT_WORKSPACE_PATH;
  // 注册守卫（令牌/密钥检查、healthz 探针、quant 模板装配）拆在 chat-registration；
  // 未通过守卫时业务路由不注册，探针仍可观测真实原因
  const registration = registerChatGuard(app);
  if (!registration) return;
  const { quantServerTemplate } = registration;

  const rawAgentService = services.get(IZCodeAgentService);
  const projectService = services.getOptional(IProjectService);
  // 落库映射用的可信行查询连接：失败不阻断落库，映射缺席只影响后续重试定位
  const rowService = createRowServiceCache(rawAgentService);

  /** 统一的挂起审批过期清扫：超 TTL 的审批一律自动拒绝并删除。 */
  const sweepExpiredPending = (): void => {
    sweepExpiredPendingWith({ workspacePath, rawAgentService });
  };

  /** 每用户在飞 SSE 流计数：防止单用户开无限并发流耗尽共享服务。 */
  const activeStreams = new Map<string, number>();
  /** 正在流式输出的会话集合：空闲清扫据此判断会话是否真的在途。 */
  const liveStreamSessions = new Set<string>();

  // 会话空闲清扫：长期未用的会话显式关闭，防止映射与运行时随用户数无界累积；
  // 有在途流的会话跳过；顺带回收过期的运行登记与归属登记
  startSessionIdleSweep({
    rawAgentService,
    workspacePath,
    liveStreamSessions,
    sweepExpiredPending,
  });

  /**
   * 确保工作区拥有 projectId（ZCode Server 远程客户端创建会话必需）。
   * 结果按 workspacePath 缓存，避免每条消息重复扫描项目库。
   */
  const ensureProjectId = createProjectIdResolver(projectService, workspacePath);

  const resolvePermission = (
    permission: PendingPermission,
    wantAllow: boolean,
    answers?: Record<string, string>,
  ): Promise<{ ok: boolean; error?: string }> =>
    resolvePermissionWith({ workspacePath, rawAgentService }, permission, wantAllow, answers);

  // ── 核心流式对话接口：POST /api/agent/chat ─────────────────────────────
  // 兼顾带 /agent 网关前缀（前端实际请求基地址）与不带前缀两种路径
  const handleChat = async (c: any) => {
    // 平台惯例：Kong jwt-auth 验签并注入 X-User-ID，Bridge 信任网关身份头
    const identity = extractMiaoshouIdentity(c.req.raw.headers);
    if (!identity) {
      return c.json({ detail: "未登录或缺少身份凭证（需网关注入的 X-User-ID）" }, 401);
    }
    if (identity.authorization) {
      rememberUserToken(Number(identity.userId), identity.authorization);
    }
    // 工具标题预热：从 quant MCP 的 tools/list 拉取中文名（缓存为空时才拉），
    // 保证首个 tool_call 事件下发时标题已就绪
    primeQuantToolTitles(identity.userId);

    const body = await c.req.json().catch(() => null);
    if (!body) {
      return c.json({ detail: "请求体无效" }, 400);
    }
    const message = typeof body.message === "string" ? body.message : "";
    // 带附件轮次：message 是文档上下文（给模型），display_message 是用户
    // 可见文本（给落库与标题）；旧链路同名字段的语义，前端零适配
    const displayMessage =
      typeof body.display_message === "string" && body.display_message.trim()
        ? body.display_message
        : message;
    const { conversation_id } = body;
    const resumePayload = body.resume;
    let isResume = Boolean(resumePayload && typeof resumePayload === "object");
    const runId =
      typeof body.run_id === "string" && body.run_id ? body.run_id : `run_${Date.now()}`;
    // 前端选中的供应商模型标识（如 deepseek-v4-pro）：命中已启用清单就用它；
    // 未命中回退清单第一个模型并记日志（新会话没有模型会立即失败）
    const resolvedModel = resolveRequestedModel(body.model_id, body.reasoning_effort);
    const requestedModel = resolvedModel?.selection;
    if (resolvedModel && !resolvedModel.matched) {
      console.error(
        `[miaoshou-bridge] 请求的模型 ${String(body.model_id)} 不在 ZCode 已启用清单中，回退 ${requestedModel?.modelId}`,
      );
    }

    if (!isResume && !message.trim()) {
      return c.json({ detail: "message 不能为空" }, 400);
    }

    const streamSlot = occupyStreamSlot(
      identity.userId,
      MAX_CONCURRENT_STREAMS_PER_USER,
      activeStreams,
    );
    if (!streamSlot.ok) {
      return c.json({ detail: "并发会话过多，请稍后再试" }, 429);
    }
    const releaseStreamSlot = streamSlot.release;

    // 会话落库与标识解析（设计文档第六章：新会话与历史会话同表记录）：
    // conv 事件优先下发数字 id（旧前端只接受整数）与 thread_id（路由与列表依赖）；
    // 回写失败时降级为临时标识——前端忽略非整数 id，对话继续、列表缺项
    const bridgeConversation = await resolveBridgeConversation(
      identity.userId,
      conversation_id,
      displayMessage,
      isResume,
    );
    const clientConvId = bridgeConversation
      ? bridgeConversation.threadId
      : conversation_id
        ? String(conversation_id)
        : String(Date.now());
    const convKey = `${identity.userId}:${clientConvId}`;
    let releaseTurnGate: (() => void) | undefined;
    try {
      releaseTurnGate = await acquireConversationTurnSlot(convKey, c.req.raw.signal);
    } catch {
      releaseStreamSlot();
      return c.json({ detail: "请求已取消" }, 499);
    }
    let tracked = conversationSessionMap.get(convKey);

    // 服务重启后内存映射丢失：平台会话表持久化了运行时标识时，冷恢复原会话，
    // 续聊不丢上下文，后续编辑/重试也还能定位到原来的行投影
    if (!tracked && bridgeConversation?.zcodeSessionId) {
      tracked = await recoverTrackedConversation({
        rawAgentService,
        workspacePath,
        quantServerTemplate,
        identity,
        conversation: bridgeConversation,
      });
    }

    if (!tracked && bridgeConversation?.hasLegacyHistory && !isResume) {
      releaseTurnGate();
      releaseStreamSlot();
      return streamLegacyConversationNotice(
        c,
        bridgeConversation.id,
        bridgeConversation.threadId,
        runId,
      );
    }

    // 兼容旧前端的中断恢复契约：审批选项以 resume 字段随下一条消息回传。
    // 解析逻辑拆在 approval-routes（parsePendingResume）；回执动作延迟到
    // 观察流订阅建立之后执行，避免"回执后、订阅前"的事件间隙丢失终态。
    let pendingResolution:
      | {
          requestId: string;
          permission: PendingPermission;
          wantAllow: boolean;
          answers?: Record<string, string>;
        }
      | undefined;
    if (isResume) {
      const resolution = parsePendingResume(
        identity.userId,
        tracked?.sessionId,
        resumePayload,
        sweepExpiredPending,
      );
      if (resolution.kind === "none") {
        if (message.trim()) {
          // 前端界面残留旧选项卡片导致请求带了 resume，但后端无挂起审批：
          // 用户输入了新文本，平滑降级为普通对话轮次，不以 409 阻断
          isResume = false;
        } else {
          releaseTurnGate();
          releaseStreamSlot();
          return c.json({ detail: "当前没有待处理的审批" }, 409);
        }
      }
      if (resolution.kind === "invalid_value") {
        // 审批挂起时用户输入文本 → 旧前端把文本塞进 resume.value：按"隐式取消"处理，
        // 自动拒绝挂起审批（带待回放终态），文本降级为新指令继续对话，
        // 不再 400 静默吞掉输入（用户会误以为卡死）。文本为空时仍显式拒绝。
        if (!message.trim()) {
          releaseTurnGate();
          releaseStreamSlot();
          return c.json(
            {
              detail: "审批回执的 value 只接受 allow 或 deny；文本追问请在审批完成后再发送",
            },
            400,
          );
        }
        void resolvePermission(resolution.permission, false).catch(() => {});
        recordDeniedToolResult(
          resolution.permission.sessionId,
          resolution.permission.toolCallId,
          resolution.permission.toolName,
        );
        pendingPermissions.delete(resolution.requestId);
        isResume = false;
      }
      if (resolution.kind === "resolved") {
        pendingResolution = resolution;
        // 不发新 prompt：被批准的工具在原轮次内继续执行，
        // 下方观察流把它的执行结果与终态继续推给前端。
      }
    }

    // /goal 系命令本地执行（zcode 命令中心范式：命令不进模型）。纯查询/记录
    // 类命令不消耗模型额度，不过配额闸门；创建/恢复后的续跑仍走模型，照常过闸
    const goalCommand = !pendingResolution && !isResume ? parseGoalCommand(message) : undefined;

    // 轮前配额校验：必须在 resume 解析之后判定，伪造 resume 载荷降级成的
    // 普通对话轮同样要过闸。只有 pendingResolution（经后端核实的真实审批
    // 回执，放行的是已启动的工具调用，回测额度由 api-ast 侧执行）跳过。
    // 校验服务不可达时放行并记错误：计费依赖故障不应阻断全部对话，
    // 宁可漏记不可全拦。
    if (
      QUOTA_ENFORCEMENT_ENABLED &&
      !pendingResolution &&
      !(goalCommand && !goalCommandUsesModel(goalCommand))
    ) {
      const quota = await fetchBridgeQuota(identity.userId);
      if (quota === undefined) {
        console.error(
          "[miaoshou-bridge] 配额校验服务不可达，本轮放行（fail-open）",
        );
      } else if (!quota.allowed) {
        const period = quota.blocked_period === "weekly" ? "weekly" : "daily";
        const resetAt =
          (quota[period] as { resets_at?: string } | undefined)?.resets_at ?? "";
        const messageText =
          period === "weekly"
            ? "本周 AI 额度已用完，下周重置后再试"
            : "今日 AI 额度已用完，明日重置后再试";
        reportQuotaRejected({
          runId,
          userId: identity.userId,
          conversationId: tracked?.conversationId ?? bridgeConversation?.id,
          message: messageText,
        });
        releaseTurnGate();
        releaseStreamSlot();
        return c.json(
          {
            detail: {
              code: "AI_QUOTA_EXCEEDED",
              message: messageText,
              period,
              reset_at: resetAt,
              quota,
            },
          },
          429,
        );
      }
    }

    let sessionId: string;
    let projectId: string | undefined;
    try {
      if (tracked) {
        sessionId = tracked.sessionId;
        tracked.lastUsedAt = Date.now();
        // 前端切换了模型：同一会话内用 sessionSetModel 生效；
        // 未指定模型时保持会话现有模型，不主动切回默认
        await switchSessionModel({
          set: (model) => rawAgentService.setModel({ workspacePath, sessionId, model }),
          tracked,
          requestedModel,
        });
      } else {
        projectId = await ensureProjectId();
        // 服务端受信路径直接用原始服务创建会话（不经 /ws 包装器——那里对
        // 平台身份默认拒绝）；身份头注入、工具面收口与归属登记都在此处完成。
        // 注意不能用 toolAllowlist:[]——它是全局白名单，会连量化 MCP 工具一起
        // 过滤掉（registerMcpTools 对空集合全跳过）；内置工具收口完全由
        // SESSION_TOOL_DENYLIST 黑名单承担（已覆盖 ReadSessionContext 等免审批工具）
        // 模型不放进 session/create:上游 runtime 会把它转成字符串丢档位
        // ("Reasoning level is required")。官方 UI 切模型走 setModel 对象入口
        // (保留档位),这里创建后立即切换,同一无档位丢失路径。
        const snapshot = await rawAgentService.createSession({
          workspacePath,
          projectId,
          mode: "build",
          toolDenylist: SESSION_TOOL_DENYLIST,
          mcpServers:
            applyIdentityToMcpServers([structuredClone(quantServerTemplate)], identity) ?? [],
        });
        sessionId = snapshot.session.sessionId;
        registerSessionOwner(sessionId, identity.userId);
        // 运行时标识持久化到平台会话表：桥接层重启后恢复会话的唯一依据
        if (bridgeConversation) {
          await saveBridgeConversationSession(
            bridgeConversation.id,
            Number(identity.userId),
            sessionId,
          );
        }
        // 新会话立即切到请求的模型(setModel 对象入口保留档位;
        // runtime 默认模型不可控,不切则新会话可能无模型直接失败)
        if (requestedModel) {
          await rawAgentService.setModel({
            workspacePath,
            sessionId,
            model: requestedModel,
          });
        }
        tracked = {
          userId: identity.userId,
          sessionId,
          lastUsedAt: Date.now(),
          // 数字会话编号：轮次结束时用它把对话回写进平台的会话消息表
          conversationId: bridgeConversation?.id,
          modelId: requestedModel?.modelId,
        };
        rememberTracked(
          conversationSessionMap,
          convKey,
          tracked,
          (evicted) => {
            // 淘汰的会话显式关闭：旧订阅面会钉住常驻池回收，只删映射会留孤儿
            clearSessionOwner(evicted.sessionId);
            void rawAgentService
              .closeSession({ workspacePath, sessionId: evicted.sessionId })
              .catch(() => {});
          },
          MAX_TRACKED_PER_USER,
        );
      }
    } catch (error) {
      releaseTurnGate();
      releaseStreamSlot();
      return c.json({ detail: error instanceof Error ? error.message : "会话准备失败" }, 500);
    }
    const runKey = `${identity.userId}:${runId}`;
    rememberTracked(runRegistry, runKey, tracked, undefined, MAX_RUNS_PER_USER);
    liveStreamSessions.add(sessionId);

    return streamSSE(c, async (stream) => {
      // 整个流回调置于 try/finally：无论事件处理还是收尾异常，
      // 定时器、订阅与并发流槽位都会释放，避免泄漏拖住进程
      const cleanupFns: Array<() => void> = [];
      try {
        let settled = false;
        let writeChain: Promise<void> = Promise.resolve();
        const finishSignal = { resolve: () => {} };
        const finished = new Promise<void>((resolve) => {
          finishSignal.resolve = resolve;
        });
        // 已发出 tool_call 卡片的登记（幂等用）与流事件携带的工具名登记分开：
        // 名字登记不能替代卡片发出，否则 scheduled 会被误判为已发
        const emittedToolCalls = new Set<string | undefined>();
        const registeredToolNames = new Map<string | undefined, string>();
        let foregroundExecutionId: string | undefined;
        let interruptedEnd = false;
        // 运行时报出的失败：turn.failed 或 resultType 非 success；finish 时据此写 failed
        let turnFailure: { code: string; message: string } | undefined;
        // 正常/异常收尾的 done 终态延后到回写落库之后再发：前端收到 done 会立刻
        // 从数据库重拉消息，回写若未完成，审批卡片与工具卡片会被旧数据覆盖回退
        let finalDoneEvent: Record<string, unknown> | undefined;

        const writeEvent = (payload: unknown, isDelta = false): void => {
          if (settled) return;
          let serialized: string | undefined;
          if (isDelta && dropDeltaWhenOverflow({ accumulator, publish: hub.publish, payload })) {
            return;
          }
          if (isDelta) {
            serialized = JSON.stringify(payload);
            accumulator.queuedDeltaBytes += Buffer.byteLength(serialized, "utf8");
          }
          hub.publish(payload);
          if (isDelta && serialized) {
            const deltaBytes = Buffer.byteLength(serialized, "utf8");
            writeChain = writeChain.then(() => {
              accumulator.queuedDeltaBytes -= deltaBytes;
            });
          }
        };
        // 终态专用写入：绕过 settled 检查——done 延后到回写落库后的收尾段才发，
        // 那时 settled 已置位，普通 writeEvent 会把终态丢弃
        const writeFinalEvent = (payload: unknown): void => {
          hub.publish(payload);
        };

        const heartbeat = setInterval(() => {
          if (!settled) void stream.write(": ping\n\n").catch(() => {});
        }, HEARTBEAT_INTERVAL_MS);
        // 定时器、订阅与超时句柄全部登记进 cleanupFns：try 块中段抛异常时
        // finally 仍能释放，不再依赖正常收尾路径逐一清理
        cleanupFns.push(() => clearInterval(heartbeat));

        // assistant 全文累计与结构化 blocks 收集（回写平台消息表用，防止刷新后工具卡片丢失）
        const recordedBlocks: Array<Record<string, unknown>> = [];
        const accumulator: StreamAccumulator = {
          assistantText: "",
          truncated: false,
          stickyTruncated: false,
          queuedDeltaBytes: 0,
        };
        // 轮次引导：初始 running 快照与用户消息即时落库，细节拆在 chat-persistence
        const { runWriter, userMessagePersisted } = bootstrapTurnPersistence({
          conversationId: tracked.conversationId,
          runId,
          userId: identity.userId,
          getBlocks: () => recordedBlocks,
          message,
          displayMessage,
          isResume,
          runKind: isResume ? "resume" : "chat",
        });
        cleanupFns.push(() => runWriter.dispose());
        runWriter.markDirty();
        // 轮次事件总线挂载：重连页面经重连端点共享同一总线
        const hub = attachTurnHub({
          runId,
          userId: identity.userId,
          snapshot: () => ({
            type: "run_snapshot",
            run_id: runId,
            status: "running",
            blocks: recordedBlocks,
          }),
          cleanupFns,
          onEvent: (payload) => {
            writeChain = writeChain
              .then(() => stream.writeSSE({ data: JSON.stringify(payload) }))
              .catch(() => {});
          },
        });

        // 注册取消熔断回调：当外部 /runs/:id/cancel 到达时，立即由桥接层
        // 本地切断后续字流并落库终态，不再受制于底层运行时何时确认
        const handleStop = (): void => {
          if (settled) return;
          settled = true;
          finalDoneEvent = { type: "done", run_id: runId, interrupted: true };
          finishSignal.resolve();
        };
        runCancelHandlers.set(runKey, handleStop);
        cleanupFns.push(() => runCancelHandlers.delete(runKey));

        stream.onAbort(() => {
          // 与 ZCode 官方语义一致：执行属于运行时不依赖客户端连接。
          // 断线只释放并发槽位，本轮继续执行、继续收集事件，
          // 结束时照常落库并更新运行快照；前端刷新后凭快照恢复。
          releaseStreamSlot();
        });

        writeEvent({
          type: "conv",
          // 数字编号优先（旧前端 Number(id) 非整数直接丢弃，会话路由就断了）；
          // 回写降级时下发临时标识，前端不采纳但对话仍继续
          id: bridgeConversation ? String(bridgeConversation.id) : clientConvId,
          thread_id: bridgeConversation ? bridgeConversation.threadId : sessionId,
          run_id: runId,
        });

        const subscription = rawAgentService.onDynamicSessionEvent({
          workspacePath,
          sessionId,
          deliveryKind: "web-remote-replayable",
        });
        // 审批挂起处置：登记挂起、记录卡片、下发 interrupt 并终态化本流
        const suspendStream = (permission: PendingPermission, interruptPayload: unknown): void => {
          // 幂等防御：同一 requestId 已有挂起审批时不重复登记与下发
          // （顶层 permission.requested 形态无 eventId，不经过回放去重闸）
          if (pendingPermissions.has(permission.requestId)) return;
          pendingPermissions.set(permission.requestId, permission);
          // 主动过期：用户不回来操作时到点自动拒绝，避免权限请求永久悬挂卡死会话
          const expiryTimer = setTimeout(() => {
            if (pendingPermissions.delete(permission.requestId)) {
              void resolvePermission(permission, false).catch(() => {});
            }
          }, PENDING_PERMISSION_TTL_MS);
          expiryTimer.unref?.();
          // 旧前端契约：审批按钮在流式期间禁用，选项以 resume 字段随下一条
          // 消息回传——因此 interrupt 之后必须给本流发终态，前端才能交互。
          const payload = interruptPayload as {
            question: string;
            options: Array<{ label: string; value: string; description?: string }>;
            allow_custom?: boolean;
            questions?: Array<{
              question: string;
              header?: string;
              options: Array<{ label: string; value: string; description?: string }>;
              allow_custom: boolean;
            }>;
          };
          recordedBlocks.push({
            type: "interrupt",
            interruptId: permission.requestId,
            question: payload.question,
            options: payload.options,
            allowCustom: Boolean(payload.allow_custom ?? false),
            ...(payload.questions?.length ? { questions: payload.questions } : {}),
          });
          writeEvent(interruptPayload, false);
          // done 同样延后到回写落库之后：interrupt 卡片已记入 blocks，
          // 提前发 done 会让前端的重拉拿不到审批卡片
          finalDoneEvent = {
            type: "done",
            run_id: runId,
            interrupted: true,
          };
          settled = true;
          interruptedEnd = true;
          runRegistry.delete(runKey);
          runExecutionRegistry.delete(runKey);
          finishSignal.resolve();
        };
        const disposable = subscription(
          (serviceEvent: { type?: string } & Record<string, unknown>) => {
            try {
              // 临时诊断日志：定位生产事件形态后删除
              console.error(
                `[miaoshou-bridge][diag] type=${serviceEvent.type} inner=${(serviceEvent.event as any)?.type ?? "-"} eventId=${String((serviceEvent.event as any)?.eventId ?? "-").slice(0, 16)}`,
              );
              // 回放去重闸（必须在一切处理之前）：resume/重连流的订阅会收到
              // 历史事件回放，上一轮已处理的审批、工具卡片、文本与终态一律
              // 不再处理，否则审批卡片复活、工具卡片与文本重复下发
              if (serviceEvent.type === "session.event") {
                const probe = serviceEvent.event as
                  | { eventId?: unknown; type?: unknown }
                  | undefined;
                if (!probe || typeof probe.type !== "string") return;
                if (!consumeSessionEventId(probe.eventId)) return;
              }
              // 审批事件处理拆在 approval-routes(handlePermissionRequestedEvent):
              // 兼容 permission.request 与核心协议 permission.requested、
              // 顶层与嵌套 session.event 两种载荷形态
              const handled = handlePermissionRequestedEvent({
                serviceEvent,
                userId: identity.userId,
                sessionId,
                workspacePath,
                runId,
                executionId: foregroundExecutionId,
                resolve: resolvePermission,
                hooks: {
                  writeEvent,
                  setFinalDone: (done) => {
                    finalDoneEvent = done;
                  },
                  recordSyntheticResult: (toolCallId, toolName, content) =>
                    applySyntheticToolResult(recordedBlocks, toolCallId, toolName, content),
                  suspendStream,
                  onAutoApproveError: (toolName, error) => {
                    writeEvent(
                      {
                        type: "error",
                        message: `只读工具 ${toolName} 自动放行失败：${error ?? "未知错误"}`,
                        error: error ?? "auto-approve failed",
                        run_id: runId,
                      },
                      false,
                    );
                  },
                },
              });
              if (handled) {
                runWriter.markDirty();
                return;
              }

              if (serviceEvent.type !== "session.event") return;
              const event = serviceEvent.event as
                | {
                    type: string;
                    payload?: Record<string, unknown>;
                    eventId?: unknown;
                  }
                | undefined;
              if (!event) return;

              // 文本增量、工具名登记与工具卡片生命周期拆在 chat-stream-events
              if (
                handleSessionEvent({
                  event,
                  accumulator,
                  runId,
                  recordedBlocks,
                  emittedToolCalls,
                  registeredToolNames,
                  resumedToolCallId: pendingResolution?.permission.toolCallId,
                  writeEvent,
                })
              ) {
                runWriter.markDirty();
                return;
              }

              if (event.type === "turn.started") {
                const executionId = (event.payload ?? {}).foregroundExecutionId;
                if (typeof executionId === "string" && executionId) {
                  foregroundExecutionId = executionId;
                  runExecutionRegistry.set(runKey, executionId);
                }
                return;
              }

              if (event.type === "turn.completed") {
                const completion = (event.payload ?? {}) as {
                  resultType?: string;
                  response?: string;
                  usage?: ZcodeTurnUsage;
                  inputId?: string;
                };
                // 轮次 token 用量回写：ModelUsageSummary 汇总按轮次幂等键
                // 落进平台计费表；缺会话编号或用量缺席时跳过（不虚记）。
                // 幂等键只取服务端可控的会话与执行标识——run_id 由请求体
                // 携带，仅作记录字段，绝不能参与去重（重放即可免计费）
                const usageConversationId =
                  tracked?.conversationId ?? bridgeConversation?.id;
                if (completion.usage && usageConversationId) {
                  const serverTurnId =
                    foregroundExecutionId ?? completion.inputId ?? "";
                  if (serverTurnId) {
                    reportBridgeUsage({
                      userId: identity.userId,
                      conversationId: usageConversationId,
                      runId,
                      turnKey: `${sessionId}:${serverTurnId}`,
                      usage: mapZcodeTurnUsageToQuotaUsage(completion.usage),
                    });
                  } else {
                    console.error(
                      "[miaoshou-bridge] 本轮缺少运行时执行标识，用量未回写（防重放计费）",
                    );
                  }
                }
                const abnormal =
                  completion.resultType !== undefined &&
                  completion.resultType !== "success" &&
                  completion.resultType !== "cancelled";
                if (abnormal) {
                  const reason = `本轮未正常结束：${completion.resultType ?? "unknown"}`;
                  turnFailure = {
                    code: `RESULT_${String(completion.resultType ?? "UNKNOWN").toUpperCase()}`,
                    message: reason,
                  };
                  writeEvent({ type: "error", message: reason, error: completion.resultType ?? "abnormal_termination", run_id: runId }, false);
                }
                finalDoneEvent = {
                  type: "done",
                  run_id: runId,
                  truncated: accumulator.truncated,
                };
                settled = true;
                runRegistry.delete(runKey);
                runExecutionRegistry.delete(runKey);
                finishSignal.resolve();
              } else if (event.type === "turn.failed") {
                const failure = (event.payload ?? {}) as { error?: { message?: string } };
                turnFailure = recordTurnFailure({ runId, userId: identity.userId, conversationId: tracked?.conversationId ?? bridgeConversation?.id, turnKey: `${sessionId}:${foregroundExecutionId ?? "unknown"}`, mode: isResume ? "resume" : "chat", failure });
                // 失败原因以文本块落库:前端无 error 块类型,文本块可正常回显,
                // 历史里能查到失败原因
                recordedBlocks.push({
                  type: "text",
                  content: `本轮执行失败：${turnFailure.message}`,
                });
                runWriter.markDirty();
                writeEvent(
                  {
                    type: "error",
                    message: turnFailure.message,
                    error: turnFailure.message,
                    run_id: runId,
                  },
                  false,
                );
                finalDoneEvent = {
                  type: "done",
                  run_id: runId,
                  truncated: accumulator.truncated,
                };
                settled = true;
                runRegistry.delete(runKey);
                runExecutionRegistry.delete(runKey);
                finishSignal.resolve();
              }
            } catch {
              // 单条事件处理失败不中断整个流
            }
          },
        );

        cleanupFns.push(() => {
          try {
            disposable.dispose?.();
          } catch {}
        });

        // resume 轮的用户动作（批准执行/取消操作）立即落库：前端以
        // "审批卡片后面的用户消息"判定审批已处理，动作晚落库会让执行
        // 期间的重拉把审批卡片复活成待处理
        if (
          isResume &&
          pendingResolution &&
          tracked.conversationId !== undefined &&
          message.trim()
        ) {
          persistResumeUserAction(tracked.conversationId, message);
        }

        // 端点回执 / TTL 过期拒绝的 tool_result 终态在此补发：这些路径没有
        // 观察流，只有本流（该会话的下一条消息）能把终态带给前端
        replayDeniedToolResults(sessionId, recordedBlocks, emittedToolCalls, writeEvent);

        // 回执动作在订阅建立之后执行：被批准工具立刻产出的事件就能被本流捕获，
        // 不会落在"回执已提交、订阅尚未挂上"的间隙里丢失终态。
        if (pendingResolution) {
          foregroundExecutionId = pendingResolution.permission.executionId;
          if (foregroundExecutionId) {
            // 回执后的取消走同一登记表，保持防误停的执行 id 可查
            runExecutionRegistry.set(runKey, foregroundExecutionId);
          }
          const resolveResult = await resolvePermission(
            pendingResolution.permission,
            pendingResolution.wantAllow,
            pendingResolution.answers,
          );
          if (!resolveResult.ok) {
            writeEvent(
              {
                type: "error",
                message: `审批提交失败：${resolveResult.error ?? "未知错误"}`,
                error: resolveResult.error ?? "resolve_failed",
                run_id: runId,
              },
              false,
            );
            finalDoneEvent = { type: "done", run_id: runId };
            settled = true;
            finishSignal.resolve();
          } else {
            pendingPermissions.delete(pendingResolution.requestId);
            if (!pendingResolution.wantAllow) {
              emitDeniedResumeToolResult({
                permission: pendingResolution.permission,
                emittedToolCalls,
                recordedBlocks,
                writeEvent,
              });
            }
          }
        }

        // /goal 命令本地执行：先出回执（并下发 goal 事件驱动前端目标卡片
        // 更新），创建/恢复类命令在回执之后附带 goal 上下文续跑模型
        let goalContinuationPrompt: string | undefined;
        if (goalCommand && tracked.conversationId !== undefined) {
          const goalOutcome = await executeGoalCommand({
            command: goalCommand,
            conversationId: tracked.conversationId,
            userId: identity.userId,
          });
          if (goalOutcome.goalEvent) {
            writeEvent(goalOutcome.goalEvent, false);
          }
          recordedBlocks.push({ type: "text", content: goalOutcome.reply });
          accumulator.assistantText = goalOutcome.reply;
          runWriter.markDirty();
          writeEvent({ type: "message_delta", content: goalOutcome.reply }, true);
          if (goalOutcome.continuationPrompt) {
            goalContinuationPrompt = goalOutcome.continuationPrompt;
          } else {
            // 本地命令即终态：复用轮次收尾（落库 + done），不进模型
            finalDoneEvent = { type: "done", run_id: runId };
            settled = true;
            finishSignal.resolve();
          }
        }

        // resume 观察流不发新 prompt：被批准的工具在原轮次内继续执行，
        // 本流只负责把它的执行结果与终态推送给前端。
        if (!isResume) {
          const promptContent = goalContinuationPrompt ?? (goalCommand ? undefined : message);
          if (promptContent !== undefined) {
            // 不阻塞等待 sendPrompt 返回：无论它何时 resolve/reject，终态都由
            // 事件流或超时兜底，避免发送环节挂起拖住整个流
            void rawAgentService
              .sendPrompt({
                workspacePath,
                sessionId,
                content: promptContent,
                toolDenylist: SESSION_TOOL_DENYLIST,
              })
              .catch((error) => {
              const errorText = `调用模型失败：${error instanceof Error ? error.message : String(error)}`;
              recordedBlocks.push({
                type: "text",
                content: errorText,
              });
              runWriter.markDirty();
              writeEvent(
                {
                  type: "error",
                  message: errorText,
                  error: errorText,
                  run_id: runId,
                },
                false,
              );
              finalDoneEvent = { type: "done", run_id: runId };
              settled = true;
              finishSignal.resolve();
            });
          }
        }

        // 与官方一致：没有客户端等待上限，轮次由 turn 终态结束
        await finished;
        // heartbeat/订阅/超时句柄的释放统一由 finally 的 cleanupFns 执行，
        // 此处不再重复清理
        runRegistry.delete(runKey);
        runExecutionRegistry.delete(runKey);
        // 轮次结束回写平台消息表：串行链保证审批/resume 轮落库顺序；
        // 超时兜底 8 秒后照常发 done，对话不因落库受阻（实现见 chat-persistence）
        if (tracked.conversationId !== undefined) {
          // 映射随消息落库，重试/编辑据此直查运行时行，不再比对文本
          await persistChatTurn({
            conversationId: tracked.conversationId,
            isResume,
            message,
            displayMessage,
            assistantText: accumulator.assistantText,
            recordedBlocks,
            userMessagePersisted,
            zcodeEntityId: resolveTurnEntityId(rowService, workspacePath, tracked.sessionId),
          });
        }
        // 消息落库之后再置运行终态，终态按实际结果写，不再一律 completed
        await runWriter.finish(
          buildRunOutcome({ blocks: recordedBlocks, turnFailure, interrupted: interruptedEnd, hasPendingApproval: pendingPermissions.size > 0 }),
        );
        // 保留本会话挂起的审批等待 resume 回执；流异常结束且无人应答时，
        // 直接拒绝避免工具悬挂
        if (!interruptedEnd) {
          pendingPermissions.forEach((permission, requestId) => {
            if (permission.sessionId === sessionId) {
              void resolvePermission(permission, false).catch(() => {});
              pendingPermissions.delete(requestId);
            }
          });
        }
        // 消息已落库（或兜底超时）才发终态：前端收到 done 会立即重拉消息，
        // 提前发会让审批卡片与工具卡片被数据库旧数据覆盖回退
        if (finalDoneEvent) {
          writeFinalEvent(finalDoneEvent);
        }
        // 慢客户端可能让写队列长时间不排空：终态之后最多再等 5 秒即放弃冲刷
        await Promise.race([
          writeChain,
          new Promise((resolve) => {
            const flushTimer = setTimeout(resolve, 5_000);
            flushTimer.unref?.();
          }),
        ]);
      } finally {
        for (const cleanup of cleanupFns) {
          try {
            cleanup();
          } catch {}
        }
        liveStreamSessions.delete(sessionId);
        releaseTurnGate();
        releaseStreamSlot();
      }
    });
  };

  for (const prefix of ["/api/agent", "/agent/api/agent", "/agent-harness/api/agent"]) {
    app.post(`${prefix}/chat`, handleChat);
  }
  registerRunReconnectRoutes(app);

  registerHistoryCommandRoutes(app, {
    workspacePath,
    rawAgentService,
    extractIdentity: (headers) => extractMiaoshouIdentity(headers as never),
    recoverTracked: createTrackedRecovery({ rawAgentService, workspacePath, quantServerTemplate }),
  });

  registerApprovalRoutes(app, { workspacePath, rawAgentService });
  registerUserTokenRoute(app);
}
