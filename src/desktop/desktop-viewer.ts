import { rfbFilter } from "./rfb-filter";
import type { DesktopStream } from "./types";

export type DesktopViewerHooks = {
  passive?: boolean;
  send(data: Uint8Array): void;
  close(): void;
};

export function bridgeDesktop(options: {
  stream: DesktopStream;
  allowInput(): boolean;
  send(data: Uint8Array): void;
  close(): void;
}) {
  const filter = rfbFilter(() => options.allowInput());
  let closed = false;
  let writes = Promise.resolve();
  const close = async () => {
    if (closed) {
      return;
    }
    closed = true;
    try {
      options.close();
    } finally {
      await options.stream.close();
    }
  };
  void (async () => {
    try {
      for await (const chunk of options.stream.output) {
        if (closed) {
          break;
        }
        options.send(chunk);
      }
    } finally {
      await close();
    }
  })().catch(() => {});
  return {
    receive(data: Uint8Array) {
      if (closed) {
        return;
      }
      try {
        const passed = filter.push(data);
        if (passed.length) {
          const permission = options.allowInput();
          writes = writes
            .then(async () => {
              if (closed || permission !== options.allowInput()) {
                await close();
                return;
              }
              await options.stream.write(passed);
            })
            .catch(() => close());
        }
      } catch {
        void close().catch(() => {});
      }
    },
    close,
  };
}
