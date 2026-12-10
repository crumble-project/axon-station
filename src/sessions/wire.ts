import { Schema } from "effect";
import { RpcFrame } from "./protocol";
import type { GuestRpc } from "./index";

const MAX_FRAME = 64 * 1024 * 1024;
export function guestRpcStream(
  stream: {
    stdout: AsyncIterable<Uint8Array>;
    write(bytes: Uint8Array): Promise<void>;
    exited: Promise<void>;
  },
  maxFrame = MAX_FRAME,
): GuestRpc {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return {
    exited: stream.exited,
    async write(frame) {
      const bytes = new TextEncoder().encode(JSON.stringify(frame));
      if (bytes.length > maxFrame) {
        throw new Error("Axon request frame exceeds limit");
      }
      const line = new Uint8Array(bytes.length + 1);
      line.set(bytes);
      line[bytes.length] = 10;
      await stream.write(line);
    },
    frames: {
      async *[Symbol.asyncIterator]() {
        let parts: Array<Uint8Array> = [],
          length = 0;
        for await (const chunk of stream.stdout) {
          let start = 0;
          for (let i = 0; i < chunk.length; i++) {
            if (chunk[i] !== 10) {
              continue;
            }
            const part = chunk.subarray(start, i);
            length += part.length;
            if (length > maxFrame) {
              throw new Error("Axon output frame exceeds limit");
            }
            if (parts.length >= 65_536) {
              throw new Error("Axon frame fragmentation exceeds limit");
            }
            parts.push(part);
            const bytes = new Uint8Array(length);
            let offset = 0;
            for (const piece of parts) {
              bytes.set(piece, offset);
              offset += piece.length;
            }
            const frame = Schema.decodeUnknownSync(RpcFrame)(
              JSON.parse(decoder.decode(bytes)),
            );
            parts = [];
            length = 0;
            start = i + 1;
            yield frame;
          }
          if (start < chunk.length) {
            const tail = chunk.subarray(start);
            length += tail.length;
            if (length > maxFrame) {
              throw new Error("Axon output frame exceeds limit");
            }
            if (parts.length >= 65_536) {
              throw new Error("Axon frame fragmentation exceeds limit");
            }
            parts.push(tail.slice());
          }
        }
        if (length) {
          throw new Error("Incomplete Axon output frame");
        }
      },
    },
  };
}
