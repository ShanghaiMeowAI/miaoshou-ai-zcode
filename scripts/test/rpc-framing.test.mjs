import assert from "node:assert/strict";
import test from "node:test";
import { register } from "tsx/esm/api";

const { import: importTs } = register({ namespace: "rpc-framing" });
const load = (name) => importTs(`../../packages/rpc/src/${name}.ts`, import.meta.url);
const { VSBuffer } = await load("buffer");
const { Emitter } = await load("foundation");
const { BufferReader, BufferWriter, serialize, deserialize } = await load("serialization");
const { ChannelServer } = await load("channelServer");
const bytes = (data) => VSBuffer.wrap(Uint8Array.from(data));

test("Z01 rejects truncated fields, unknown tags and overflowing lengths", () => {
  for (const data of [
    [1, 5, 65], [2, 10, 1], [3, 8, 42], [5, 8, 123, 125], [99], [6, 128],
    [4, 1, 1, 2, 65], [4, 255, 255, 255, 255, 15], [1, 128, 128, 128, 128, 16],
  ]) {
    assert.throws(() => deserialize(new BufferReader(bytes(data))), RangeError, String(data));
  }
  for (const value of [-2147483648, -1, 0, 2147483647, "", undefined, ["中文"]]) {
    const writer = new BufferWriter();
    serialize(writer, value);
    assert.deepEqual(deserialize(new BufferReader(writer.buffer)), value);
  }
});

test("Z01 refuses incomplete calls and subscriptions, then dispatches the next frame once", () => {
  const source = new Emitter();
  const responses = [];
  const calls = [];
  const server = new ChannelServer({
    onMessage: source.event,
    send(message) {
      const reader = new BufferReader(message);
      responses.push([deserialize(reader), deserialize(reader)]);
    },
  }, "ctx");
  try {
    server.registerChannel("echo", {
      call: async (_, name, arg) => calls.push([name, arg]),
      listen: () => { throw new Error("unexpected subscription"); },
    });
    for (const [type, id, arg] of [[100, 1, "ABCDEF"], [102, 2, "ABCDEF"], [100, 3, "A"]]) {
      const writer = new BufferWriter();
      serialize(writer, [type, id, "echo", "deliver"]);
      serialize(writer, arg);
      const frame = writer.buffer;
      source.fire(id === 3 ? frame : frame.slice(0, frame.byteLength - 5));
    }
    assert.deepEqual(calls, [["deliver", "A"]]);
    assert.deepEqual(responses.slice(1).map(([header, body]) => [header, body.name]), [
      [[202, 1], "ProtocolError"], [[205, 2], "ProtocolError"],
    ]);
  } finally {
    server.dispose();
  }
});

test("Z02 invalid stream lengths never consume bytes or change accounting", async () => {
  const { ChunkStream } = await load("protocol");
  const stream = new ChunkStream();
  stream.acceptChunk(bytes([1, 2]));
  for (const method of ["read", "peek", "skip"]) {
    for (const length of [-1, 0.5, NaN, Infinity, 2 ** 53]) {
      assert.throws(() => stream[method](length), RangeError);
      assert.equal(stream.byteLength, 2);
    }
  }
  assert.equal(stream.read(0).byteLength, 0);
  assert.equal(stream.read(3), null);
  assert.deepEqual([...stream.read(2).buffer], [1, 2]);
});

const { ChannelClient } = await load("channelClient");
const { SocketProtocol, writeProtocolMessage } = await load("protocol");

function rpcFrame(header, body, cut = 0) {
  const writer = new BufferWriter();
  serialize(writer, header);
  serialize(writer, body);
  const data = writer.buffer;
  return writeProtocolMessage({ type: 1, id: 1, ack: 0, data: data.slice(0, data.byteLength - cut) });
}

function duplex(t) {
  const source = new Emitter();
  const protocol = new SocketProtocol({ onData: source.event, write() {} });
  const client = new ChannelClient(protocol);
  const server = new ChannelServer(protocol, "ctx");
  t.after(() => {
    client.dispose();
    server.dispose();
    protocol.dispose();
  });
  source.fire(rpcFrame([200]));
  return { source, client, server };
}

for (const type of [201, 202, 203]) {
  test(`R4 truncated response ${type} rejects only its call before the next input`, async (t) => {
    const { source, client } = duplex(t);
    const results = [];
    for (const id of [0, 1]) {
      client.getChannel("echo").call("deliver", id).then(
        (value) => results.push([id, value]),
        (error) => results.push([id, error.name]),
      );
    }
    source.fire(VSBuffer.concat([
      rpcFrame([type, 0], "ABCDEF", 5),
      rpcFrame([201, 0], "late"),
      rpcFrame([201, 1], "good"),
    ]));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(results, [[0, "ProtocolError"], [1, "good"]]);
  });
}

test("R4 malformed headers in either direction do not block the next request", (t) => {
  const { source, server } = duplex(t);
  const calls = [];
  server.registerChannel("echo", { call: async (_, name, arg) => calls.push([name, arg]) });
  source.fire(VSBuffer.concat([
    rpcFrame([100, 0, "echo", "deliver"], undefined, 4),
    rpcFrame([201, 0], undefined, 2),
    rpcFrame(null),
    rpcFrame([100, 1, "echo", "deliver"], "good"),
  ]));
  assert.deepEqual(calls, [["deliver", "good"]]);
});

test("R4 a corrupt event terminates its subscription without losing sibling events", (t) => {
  const { source, client } = duplex(t);
  const events = [];
  const log = t.mock.method(console, "error", () => {});
  for (const id of [0, 1]) client.getChannel("echo").listen("data", id)((v) => events.push(v));
  source.fire(VSBuffer.concat([
    rpcFrame([204, 0], "ABCDEF", 5),
    rpcFrame([204, 0], "late"),
    rpcFrame([204, 1], "good"),
  ]));
  assert.deepEqual(events, ["good"]);
  assert.equal(log.mock.calls[0].arguments[1].name, "ProtocolError");
});

for (const immediate of [false, true]) {
  test(`3B-06 corrupt event releases the remote subscription (immediate=${immediate})`, (t) => {
    const incoming = new Emitter();
    const outgoing = new Emitter();
    const source = new Emitter({ onDidRemoveLastListener: () => closed++ });
    const requests = [];
    const events = [];
    const log = t.mock.method(console, "error", () => {});
    let closed = 0;
    let sent = 0;
    const client = new ChannelClient({
      onMessage: incoming.event,
      send(frame) {
        requests.push(deserialize(new BufferReader(frame)).slice(0, 2));
        outgoing.fire(frame);
      },
    });
    const server = new ChannelServer({
      onMessage: outgoing.event,
      send(frame) {
        const [type] = deserialize(new BufferReader(frame));
        if (type === 204 && ++sent === 1) frame = frame.slice(0, frame.byteLength - 1);
        incoming.fire(frame);
      },
    }, "ctx");
    t.after(() => {
      client.dispose();
      server.dispose();
      source.dispose();
    });
    server.registerChannel("echo", {
      listen: () => (listener) => {
        const subscription = source.event(listener);
        if (immediate) {
          source.fire("first");
          source.fire("before listen returns");
        }
        return subscription;
      },
    });
    const sub = client.getChannel("echo").listen("data")((value) => events.push(value));
    if (!immediate) source.fire("first");
    assert.equal(log.mock.calls.length, 1);
    assert.equal(log.mock.calls[0].arguments[1].name, "ProtocolError");
    assert.equal(closed, 1);
    source.fire("second");
    sub.dispose();
    sub.dispose();
    assert.equal(sent, 1);
    assert.deepEqual(events, []);
    assert.deepEqual(requests, [[102, 0], [103, 0]]);
    assert.equal(closed, 1);
  });
}

test("3B-06 reusing an event after normal disposal gives each subscription its own lifetime", (t) => {
  const incoming = new Emitter();
  const outgoing = new Emitter();
  const source = new Emitter();
  const requests = [];
  const events = [];
  const client = new ChannelClient({
    onMessage: incoming.event,
    send(frame) {
      requests.push(deserialize(new BufferReader(frame)).slice(0, 2));
      outgoing.fire(frame);
    },
  });
  const server = new ChannelServer({ onMessage: outgoing.event, send: (frame) => incoming.fire(frame) }, "ctx");
  t.after(() => {
    client.dispose();
    server.dispose();
    source.dispose();
  });
  server.registerChannel("echo", { listen: () => source.event });
  const event = client.getChannel("echo").listen("data");
  for (const value of ["first", "second"]) {
    const sub = event((data) => events.push(data));
    source.fire(value);
    sub.dispose();
    source.fire("late");
  }
  assert.deepEqual(requests, [[102, 0], [103, 0], [102, 1], [103, 1]]);
  assert.deepEqual(events, ["first", "second"]);
});

test("3B-06 disposal before initialization never starts a remote listener", async (t) => {
  const source = new Emitter();
  const requests = [];
  const client = new ChannelClient({
    onMessage: source.event,
    send(frame) { requests.push(deserialize(new BufferReader(frame)).slice(0, 2)); },
  });
  t.after(() => client.dispose());
  const event = client.getChannel("echo").listen("data");
  event(() => {}).dispose();
  const writer = new BufferWriter();
  serialize(writer, [200]);
  source.fire(writer.buffer);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests, []);
});

function lateChannel(t) {
  const incoming = new Emitter();
  const outgoing = new Emitter();
  const requests = [];
  const responses = [];
  const listeners = new Set();
  const counts = { opened: 0, closed: 0, calls: 0 };
  let lastDispose;
  const client = new ChannelClient({
    onMessage: incoming.event,
    send(frame) {
      const header = deserialize(new BufferReader(frame)).slice(0, 2);
      requests.push(header);
      if (header[0] === 103) lastDispose = frame;
      outgoing.fire(frame);
    },
  });
  const server = new ChannelServer({
    onMessage: outgoing.event,
    send(frame) {
      responses.push(deserialize(new BufferReader(frame)));
      incoming.fire(frame);
    },
  }, "ctx");
  t.after(() => {
    client.dispose();
    server.dispose();
    incoming.dispose();
    outgoing.dispose();
  });
  const register = async (onOpen) => {
    server.registerChannel("late", {
      call: async () => counts.calls++,
      listen: () => (listener) => {
        counts.opened++;
        listeners.add(listener);
        onOpen?.();
        return { dispose() { counts.closed++; listeners.delete(listener); } };
      },
    });
    // 与 registerChannel 的异步派发按入队顺序执行。
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return {
    channel: client.getChannel("late"), requests, responses, listeners, counts, register,
    repeatDispose: () => outgoing.fire(lastDispose),
    emit: (value) => { for (const listener of listeners) listener(value); },
  };
}

for (const rejoin of [false, true]) {
  test(`4B-04 cancelling before registration never opens the old listener (rejoin=${rejoin})`, async (t) => {
    const rpc = lateChannel(t);
    assert.deepEqual(rpc.responses, [[200]]);
    const event = rpc.channel.listen("data");
    const seen = [];
    const first = event((value) => seen.push(value));
    first.dispose();
    first.dispose();
    assert.deepEqual(rpc.requests, [[102, 0], [103, 0]]);
    const next = rejoin ? event((value) => seen.push(value)) : undefined;
    if (rejoin) rpc.repeatDispose();
    await rpc.register();
    rpc.emit("first");
    rpc.emit("second");
    assert.equal(rpc.counts.opened, rejoin ? 1 : 0);
    assert.equal(rpc.counts.closed, 0);
    assert.equal(rpc.listeners.size, rejoin ? 1 : 0);
    assert.deepEqual(rpc.responses, rejoin ? [[200], [204, 1], [204, 1]] : [[200]]);
    assert.deepEqual(seen, rejoin ? ["first", "second"] : []);
    next?.dispose();
    assert.equal(rpc.counts.closed, rejoin ? 1 : 0);
    assert.equal(rpc.listeners.size, 0);
  });
}

test("4B-04 cancellation during dispatch removes only the pending sibling", async (t) => {
  const rpc = lateChannel(t);
  const first = rpc.channel.listen("first")(() => {});
  const second = rpc.channel.listen("second")(() => {});
  const third = rpc.channel.listen("third")(() => {});
  await rpc.register(() => second.dispose());
  rpc.emit("value");
  assert.deepEqual(rpc.responses, [[200], [204, 0], [204, 2]]);
  assert.equal(rpc.counts.opened, 2);
  first.dispose();
  third.dispose();
  assert.equal(rpc.listeners.size, 0);
});

test("4B-04 cancellation before registration clears the call and its timeout", async (t) => {
  const { CancellationTokenSource } = await load("foundation");
  const token = new CancellationTokenSource();
  t.after(() => token.dispose());
  const log = t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const rpc = lateChannel(t);
  const call = rpc.channel.call("work", undefined, token.token);
  token.cancel();
  await assert.rejects(call, /Cancelled/);
  assert.deepEqual(rpc.requests, [[100, 0], [101, 0]]);
  t.mock.timers.tick(1001);
  const registered = rpc.register();
  t.mock.timers.tick(1);
  await registered;
  assert.equal(rpc.counts.calls, 0);
  assert.equal(log.mock.calls.length, 0);
  assert.deepEqual(rpc.responses, [[200]]);
});

for (const sibling of [false, true]) {
  test(`timed-out calls stay settled after registration (sibling=${sibling})`, async (t) => {
    t.mock.method(console, "error", () => {});
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const rpc = lateChannel(t);
    const expired = rpc.channel.call("expired");
    t.mock.timers.tick(500);
    const live = sibling ? rpc.channel.call("live") : undefined;
    t.mock.timers.tick(500);
    await assert.rejects(expired, /timed out/);
    assert.deepEqual(rpc.responses, [[200], [202, 0]]);

    const registered = rpc.register();
    t.mock.timers.tick(1);
    await registered;
    t.mock.timers.tick(1000);
    if (live) assert.equal(await live, 0);
    assert.equal(rpc.counts.calls, sibling ? 1 : 0);
    assert.deepEqual(rpc.responses, sibling ? [[200], [202, 0], [201, 1]] : [[200], [202, 0]]);
  });
}
