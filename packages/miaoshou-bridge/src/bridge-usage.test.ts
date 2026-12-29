import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extractProviderErrorCode,
  mapZcodeTurnUsageToQuotaUsage,
  reportBridgeModelFailure,
  reportBridgeRunRejected,
} from "./bridge-internal-client.js";

describe("extractProviderErrorCode", () => {
  it("供应商原文只给文案时提出稳定的错误码", () => {
    expect(extractProviderErrorCode("Insufficient Balance (request_id: cca3012c)")).toBe(
      "insufficient_balance",
    );
    expect(extractProviderErrorCode("Rate limit reached: please retry")).toBe("rate_limit_reached");
    expect(extractProviderErrorCode("本轮执行失败")).toBe("turn_failed");
  });
});

describe("失败与拒绝上报", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  function stubFetch() {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("QUANT_MCP_INTERNAL_SECRET", "s");
    return fetchMock;
  }

  it("模型调用失败登记：token 全零、status=failed、幂等键带 zcode_failed 前缀", async () => {
    const fetchMock = stubFetch();
    reportBridgeModelFailure({
      userId: "109",
      conversationId: 426,
      runId: "run_402",
      turnKey: "sess_a:2",
      errorCode: "insufficient_balance",
      errorMessage: "Insufficient Balance (request_id: cca3012c)",
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/internal\/bridge\/usage$/);
    expect(JSON.parse(String(init.body))).toMatchObject({
      user_id: 109,
      run_id: "run_402",
      idempotency_key: "zcode_failed:sess_a:2",
      status: "failed",
      error_code: "insufficient_balance",
      usage: { total_tokens: 0, input_tokens: 0, output_tokens: 0 },
    });
  });

  it("额度拒绝上报打到 /runs/rejected，run_id 与错误码原样透传", async () => {
    const fetchMock = stubFetch();
    reportBridgeRunRejected({
      runId: "run_429",
      userId: "109",
      conversationId: 426,
      errorCode: "AI_QUOTA_EXCEEDED",
      errorMessage: "今日 AI 额度已用完",
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toMatch(/\/internal\/bridge\/runs\/rejected$/);
    expect(JSON.parse(String(init.body))).toEqual({
      conversation_id: 426,
      run_id: "run_429",
      user_id: "109",
      error_code: "AI_QUOTA_EXCEEDED",
      error_message: "今日 AI 额度已用完",
    });
  });
});

describe("mapZcodeTurnUsageToQuotaUsage", () => {
  it("完整 ModelUsageSummary → 平台计费明细字段一一对应", () => {
    const mapped = mapZcodeTurnUsageToQuotaUsage({
      modelRequestCount: 3,
      inputTokens: 12_000,
      outputTokens: 800,
      totalTokens: 12_800,
      cacheReadTokens: 9_000,
      cacheWriteTokens: 500,
      reasoningTokens: 300,
    });
    expect(mapped).toEqual({
      input_tokens: 12_000,
      cache_hit_input_tokens: 9_000,
      cache_miss_input_tokens: 3_000,
      output_tokens: 800,
      reasoning_tokens: 300,
      total_tokens: 12_800,
    });
  });

  it("cache 命中缺省时全部输入按未命中计", () => {
    const mapped = mapZcodeTurnUsageToQuotaUsage({
      inputTokens: 1_000,
      outputTokens: 100,
    });
    expect(mapped.cache_hit_input_tokens).toBe(0);
    expect(mapped.cache_miss_input_tokens).toBe(1_000);
    expect(mapped.total_tokens).toBe(1_100);
  });

  it("非法与负数字段钳为 0，cache 命中不超过总输入", () => {
    const mapped = mapZcodeTurnUsageToQuotaUsage({
      inputTokens: 500,
      outputTokens: -20,
      cacheReadTokens: 999,
      reasoningTokens: Number.NaN,
    });
    expect(mapped.input_tokens).toBe(500);
    expect(mapped.output_tokens).toBe(0);
    expect(mapped.cache_hit_input_tokens).toBe(500);
    expect(mapped.cache_miss_input_tokens).toBe(0);
    expect(mapped.reasoning_tokens).toBe(0);
  });

  it("totalTokens 缺省时用输入加输出补齐", () => {
    const mapped = mapZcodeTurnUsageToQuotaUsage({
      inputTokens: 600,
      outputTokens: 400,
    });
    expect(mapped.total_tokens).toBe(1_000);
  });
});
