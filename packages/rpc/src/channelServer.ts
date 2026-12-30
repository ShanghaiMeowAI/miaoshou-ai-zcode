import { VSBuffer } from "./buffer.js";
import { type IDisposable, CancellationTokenSource, toDisposable } from "./foundation.js";
import { BufferReader, BufferWriter, deserialize, readChannelHeader, serialize } from "./serialization.js";
import type { IMessagePassingProtocol } from "./protocol.js";
import {
  type IChannelServer,
  type IRawResponse,
  type IServerChannel,
  RequestType,
  ResponseType,
} from "./channels.shared.js";

type ChannelRequest<T extends RequestType.Promise | RequestType.EventListen> = {
  type: T;
  id: number;
  channelName: string;
  name: string;
  arg: unknown;
};

type PendingRequest = ChannelRequest<RequestType.Promise> | ChannelRequest<RequestType.EventListen>;

export class ChannelServer<TContext = string> implements IChannelServer<TContext>, IDisposable {
  private channels = new Map<string, IServerChannel<TContext>>();
  private activeRequests = new Map<number, IDisposable>();
  private pendingRequests = new Map<string, Map<number, PendingRequest>>();
  private protocolListener: IDisposable | null;

  constructor(
    private protocol: IMessagePassingProtocol,
    private ctx: TContext,
    private timeoutDelay = 1000,
    private deferInit = false,
  ) {
    this.protocolListener = this.protocol.onMessage((msg) => this.onRawMessage(msg));
    if (!this.deferInit) {
      this.sendResponse({ type: ResponseType.Initialize });
    }
  }

  ready(): void {
    this.sendResponse({ type: ResponseType.Initialize });
  }

  registerChannel(channelName: string, channel: IServerChannel<TContext>): void {
    this.channels.set(channelName, channel);
    setTimeout(() => this.flushPendingRequests(channelName), 0);
  }

  private sendResponse(response: IRawResponse): void {
    switch (response.type) {
      case ResponseType.Initialize:
        this.send([response.type]);
        return;
      case ResponseType.PromiseSuccess:
      case ResponseType.PromiseError:
      case ResponseType.EventFire:
      case ResponseType.EventError:
      case ResponseType.PromiseErrorObj:
        this.send([response.type, response.id], response.data);
        return;
    }
  }

  private send(header: any, body: any = undefined): void {
    const writer = new BufferWriter();
    serialize(writer, header);
    serialize(writer, body);
    try {
      this.protocol.send(writer.buffer);
    } catch {
      /* noop */
    }
  }

  private onRawMessage(message: VSBuffer): void {
    // 修复原因：同一 protocol 上还有反向 ChannelClient，对方发来的响应也会到这里；原来先解码消息体
    // 再判断类型，每条响应都被完整解码两次。修法：先读消息头，只解码属于本端的请求体。
    const reader = new BufferReader(message);
    const header = readChannelHeader(reader);
    if (!header) return;
    const type = header[0] as RequestType;
    if (!Number.isSafeInteger(header[1]) || header[1] < 0) return;

    if (type === RequestType.Promise || type === RequestType.EventListen) {
      // 只捕获解码失败。请求号已知时沿原通道报告错误，禁止派发截断参数。
      let arg: unknown;
      try {
        if (header.length !== 4 || typeof header[2] !== "string" || typeof header[3] !== "string") {
          throw new RangeError("Invalid RPC request header");
        }
        arg = deserialize(reader);
      } catch {
        this.sendResponse({
          type: type === RequestType.Promise ? ResponseType.PromiseError : ResponseType.EventError,
          id: header[1],
          data: { name: "ProtocolError", message: "Invalid RPC request body", stack: undefined },
        });
        return;
      }
      const request = { id: header[1], channelName: header[2], name: header[3], arg };
      if (type === RequestType.Promise) this.onPromise({ type, ...request });
      else this.onEventListen({ type, ...request });
      return;
    }
    switch (type) {
      case RequestType.PromiseCancel:
      case RequestType.EventDispose:
        this.disposeActiveRequest(header[1]);
        return;
    }
  }

  private onPromise(request: ChannelRequest<RequestType.Promise>): void {
    const channel = this.channels.get(request.channelName);
    if (!channel) {
      this.collectPendingRequest(request);
      return;
    }

    const cts = new CancellationTokenSource();
    let promise: Promise<any>;

    try {
      promise = channel.call(this.ctx, request.name, request.arg, cts.token);
    } catch (error) {
      promise = Promise.reject(error);
    }

    const disposable = toDisposable(() => cts.cancel());
    this.activeRequests.set(request.id, disposable);

    promise
      .then(
        (data) => {
          this.sendResponse({
            id: request.id,
            data,
            type: ResponseType.PromiseSuccess,
          });
        },
        (error) => {
          if (error instanceof Error) {
            const rpcErrorPayload: {
              message: string;
              name: string;
              stack: string[] | undefined;
              code?: unknown;
              kind?: unknown;
              status?: unknown;
              retryAfterMs?: unknown;
              data?: unknown;
              detail?: unknown;
              details?: unknown;
              taskId?: unknown;
              traceId?: unknown;
              retryable?: unknown;
              profileId?: unknown;
            } = {
              message: error.message,
              name: error.name,
              stack: error.stack ? error.stack.split("\n") : undefined,
            };
            const errorRecord = error as Error & Record<string, unknown>;
            const passthroughKeys = [
              "code",
              "kind",
              "status",
              "retryAfterMs",
              "data",
              "detail",
              "details",
              "taskId",
              "traceId",
              "retryable",
              // Bug 原因：Host 的远程等待点（需要安装/升级、补凭据）用 profileId 指明实际操作线路；
              // 旧白名单丢掉它，侧栏项目只能把不含凭据的目标交给向导，确认安装后报“SSH 认证失败”。
              "profileId",
            ] as const;
            for (const key of passthroughKeys) {
              const value = errorRecord[key];
              if (value !== undefined) {
                rpcErrorPayload[key] = value;
              }
            }
            this.sendResponse({
              id: request.id,
              data: rpcErrorPayload,
              type: ResponseType.PromiseError,
            });
            return;
          }

          this.sendResponse({
            id: request.id,
            data: error,
            type: ResponseType.PromiseErrorObj,
          });
        },
      )
      .finally(() => {
        disposable.dispose();
        this.activeRequests.delete(request.id);
      });
  }

  private onEventListen(request: ChannelRequest<RequestType.EventListen>): void {
    const channel = this.channels.get(request.channelName);
    if (!channel) {
      this.collectPendingRequest(request);
      return;
    }

    // 注册时可能同步发出首帧并收到取消，先占位，避免返回后重新挂上已取消的监听。
    let listener: IDisposable | undefined;
    let cancelled = false;
    const subscription = toDisposable(() => {
      cancelled = true;
      listener?.dispose();
    });
    this.activeRequests.set(request.id, subscription);
    try {
      listener = channel.listen(
        this.ctx,
        request.name,
        request.arg,
      )((data) => {
        if (cancelled) return;
        this.sendResponse({
          id: request.id,
          data,
          type: ResponseType.EventFire,
        });
      });
      if (cancelled) listener.dispose();
    } catch (error) {
      if (cancelled) return;
      subscription.dispose();
      this.activeRequests.delete(request.id);
      // 已结束的终端等资源会拒绝迟到订阅；该拒绝属于本次请求，不能逃逸并退出整个 Host。
      // 独立失败帧不会被旧客户端当作业务事件，也不会建立无法释放的活动订阅。
      this.sendResponse({
        id: request.id,
        type: ResponseType.EventError,
        data: {
          name: error instanceof Error ? error.name : "Error",
          message: error instanceof Error ? error.message : String(error),
          ...(error instanceof Error && error.stack ? { stack: error.stack.split("\n") } : {}),
        },
      });
    }
  }

  private disposeActiveRequest(id: number): void {
    const disposable = this.activeRequests.get(id);
    if (!disposable) {
      return;
    }
    disposable.dispose();
    this.activeRequests.delete(id);
  }

  private collectPendingRequest(request: PendingRequest): void {
    const pendingRequests =
      this.pendingRequests.get(request.channelName) ?? new Map<number, PendingRequest>();
    if (pendingRequests.size === 0) {
      this.pendingRequests.set(request.channelName, pendingRequests);
    }

    const timer = setTimeout(() => {
      console.error(`Unknown channel: ${request.channelName}`);
      if (request.type !== RequestType.Promise) {
        return;
      }

      // 超时已结算，先按请求号出队并清理活动记录，避免晚注册时重复执行。
      this.disposeActiveRequest(request.id);
      this.sendResponse({
        id: request.id,
        data: {
          name: "Unknown channel",
          message: `Channel name '${request.channelName}' timed out after ${this.timeoutDelay}ms`,
          stack: undefined,
        },
        type: ResponseType.PromiseError,
      });
    }, this.timeoutDelay);

    // 频道注册前也可能收到 101/103。用同一请求号管理排队和活动阶段的取消。
    pendingRequests.set(request.id, request);
    this.activeRequests.set(
      request.id,
      toDisposable(() => {
        clearTimeout(timer);
        pendingRequests.delete(request.id);
        if (!pendingRequests.size) this.pendingRequests.delete(request.channelName);
      }),
    );
  }

  private flushPendingRequests(channelName: string): void {
    const requests = this.pendingRequests.get(channelName);
    if (!requests) {
      return;
    }

    // 逐项出队，保留同步回调取消后续请求的机会。Map 迭代会跳过已删除的项。
    for (const request of requests.values()) {
      this.disposeActiveRequest(request.id);
      switch (request.type) {
        case RequestType.Promise:
          this.onPromise(request);
          break;
        case RequestType.EventListen:
          this.onEventListen(request);
          break;
      }
    }
  }

  dispose(): void {
    this.protocolListener?.dispose();
    this.protocolListener = null;
    for (const disposable of this.activeRequests.values()) {
      disposable.dispose();
    }
    this.activeRequests.clear();
  }
}
