import assert from "node:assert/strict";
import test from "node:test";
import { tsImport } from "tsx/esm/api";

const load = (name) => tsImport(`../../packages/rpc/src/${name}.ts`, import.meta.url);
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
