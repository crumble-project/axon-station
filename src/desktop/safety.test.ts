import { expect, test } from "bun:test";
import { DesktopControl } from "./desktop-control";
import { bridgeDesktop } from "./desktop-viewer";
import { loginFieldCallback } from "./login-field-callback";

const handshake = new Uint8Array([
  ...new TextEncoder().encode("RFB 003.008\n"),
  1,
  1,
]);
const pointer = new Uint8Array([5, 0, 0, 1, 0, 1]);
const target = {
  login: "example",
  field: "password" as const,
  ref: "field",
  host: "example.com",
  url: "https://example.com/",
  targetId: "target",
  tabId: "tab",
};

test("callback failures do not expose secret response bodies", async () => {
  const callback = loginFieldCallback({
    origin: "https://caller.example",
    workspace: "w",
    job: "j",
    bearer: "private-token",
    verifyField: async () => true,
    fetch: async () => new Response("secret-upstream-body", { status: 403 }),
  });
  await expect(callback.resolve(target, {})).rejects.toThrow(
    "Login field callback failed",
  );
});

test("owner-held computer use can be cancelled without waiting for handback", async () => {
  const control = new DesktopControl(() => {});
  control.set("owner");
  const abort = new AbortController();
  const waiting = control.untilBot({ abortSignal: abort.signal });
  abort.abort(new Error("cancelled"));
  await expect(waiting).rejects.toThrow("cancelled");
});

test("an existing viewer loses input immediately when control changes", async () => {
  let input = true;
  const received: Uint8Array[] = [];
  let releaseOutput!: () => void;
  const done = new Promise<void>((resolve) => {
    releaseOutput = resolve;
  });
  let onWrite!: () => void;
  const bridge = bridgeDesktop({
    stream: {
      output: (async function* () {
        await done;
      })(),
      write: async (bytes) => {
        received.push(bytes);
        onWrite?.();
      },
      close: async () => {
        releaseOutput();
      },
    },
    allowInput: () => input,
    send: () => {},
    close: () => {},
  });
  async function send(bytes: Uint8Array) {
    const finished = new Promise<void>((resolve) => {
      onWrite = resolve;
    });
    bridge.receive(bytes);
    await finished;
  }
  await send(handshake);
  await send(pointer);
  input = false;
  bridge.receive(pointer);
  const update = new Uint8Array([3, 1, 0, 0, 0, 0, 0, 1, 0, 1]);
  await send(update);
  expect(received).toEqual([handshake, pointer, update]);
  await bridge.close();
});
