import { expect, test } from "bun:test";
import { guestRpcStream } from "./wire";

function stream(chunks: Uint8Array[], limit = 64 * 1024 * 1024) {
  const writes: Uint8Array[] = [];
  const rpc = guestRpcStream(
    {
      stdout: {
        async *[Symbol.asyncIterator]() {
          yield* chunks;
        },
      },
      async write(bytes) {
        writes.push(bytes);
      },
      exited: Promise.resolve(),
    },
    limit,
  );
  return { rpc, writes };
}
async function collect(frames: AsyncIterable<unknown>) {
  const result = [];
  for await (const frame of frames) result.push(frame);
  return result;
}

test("decodes multibyte UTF-8 split across chunks and preserves Axon objects", async () => {
  const bytes = new TextEncoder().encode(
    '{"type":"event","text":"é"}\r\n{"id":1,"result":{}}\n',
  );
  const { rpc } = stream(Array.from(bytes, (byte) => new Uint8Array([byte])));
  expect(await collect(rpc.frames)).toEqual([
    { type: "event", text: "é" },
    { id: 1, result: {} },
  ]);
});
test("preserves numeric Axon request IDs in notifications", async () => {
  const frame = { type: "request_accepted", request_id: 3 };
  const { rpc } = stream([Buffer.from(JSON.stringify(frame) + "\n")]);
  expect(await collect(rpc.frames)).toEqual([frame]);
});
test("preserves null errors in completed Axon operations", async () => {
  const frame = {
    type: "operation_finished",
    operation_id: "op1",
    outcome: "completed",
    error: null,
    undelivered_request_ids: [],
  };
  const { rpc } = stream([Buffer.from(JSON.stringify(frame) + "\n")]);
  expect(await collect(rpc.frames)).toEqual([frame]);
});
test("refuses an incomplete output frame rather than treating truncated data as a reply", async () => {
  const { rpc } = stream([new TextEncoder().encode('{"id":1}')]);
  await expect(collect(rpc.frames)).rejects.toThrow("Incomplete");
});
test("bounds output before a missing newline can grow the buffer", async () => {
  const { rpc } = stream([new Uint8Array(9).fill(32)], 8);
  await expect(collect(rpc.frames)).rejects.toThrow("exceeds limit");
});
test("rejects malformed UTF-8 rather than inserting replacement characters", async () => {
  const { rpc } = stream([
    new Uint8Array([123, 34, 120, 34, 58, 34, 255, 34, 125, 10]),
  ]);
  await expect(collect(rpc.frames)).rejects.toThrow();
});
test("writes a complete newline-terminated Axon request", async () => {
  const { rpc, writes } = stream([]);
  await rpc.write({ id: 1, method: "hello", params: { version: 1 } });
  expect(new TextDecoder().decode(writes[0])).toBe(
    '{"id":1,"method":"hello","params":{"version":1}}\n',
  );
});
