import { z } from "zod";
import { computerUseState, driverCall, refusalOf, sh } from "./computer-use";
import type { DesktopShell, LoginFill } from "./types";

const snapshot = z.object({
  target_id: z.string(),
  tab_id: z.string(),
  url: z.string(),
  refs: z.array(z.object({ ref: z.string(), frame: z.string() })),
});

export function verifyLoginDom(field: string, url: string) {
  const e = document.activeElement;
  const isInput = (element: Element | null): element is HTMLInputElement =>
    element === e &&
    element !== null &&
    Object.prototype.isPrototypeOf.call(HTMLInputElement.prototype, element);
  if (
    location.href !== url ||
    window !== window.top ||
    !isInput(e) ||
    !e.isConnected ||
    e.disabled ||
    e.readOnly ||
    e.matches(":disabled") ||
    e.closest('[inert], [hidden], [aria-hidden="true"]')
  ) {
    return false;
  }
  for (let p: Element | null = e; p; p = p.parentElement) {
    const s = getComputedStyle(p);
    if (
      s.display === "none" ||
      s.visibility !== "visible" ||
      Number(s.opacity) === 0
    ) {
      return false;
    }
  }
  const r = e.getBoundingClientRect();
  if (
    r.width <= 0 ||
    r.height <= 0 ||
    r.left < 0 ||
    r.top < 0 ||
    r.right > innerWidth ||
    r.bottom > innerHeight ||
    document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) !== e
  ) {
    return false;
  }
  const a = e.autocomplete.toLowerCase().split(/\s+/).pop();
  if (field === "password") {
    return (
      e.type === "password" &&
      (!a || a === "current-password" || a === "new-password")
    );
  }
  if (field === "one_time_code") {
    return ["text", "tel", "number"].includes(e.type) && a === "one-time-code";
  }
  return (
    field === "username" &&
    ["text", "email"].includes(e.type) &&
    ["username", "email"].includes(a ?? "")
  );
}

export const VERIFY_LOGIN_SCRIPT = String.raw`
const timer = setTimeout(() => process.exit(1), 5000);
let ws;
try {
  const target = JSON.parse(process.env.STATION_LOGIN_TARGET);
  const fs = await import('node:fs/promises');
  const port = Number((await fs.readFile('/workspace/.desktop/chromium/DevToolsActivePort', 'utf8')).split('\n')[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error();
  const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list', { redirect: 'error' })).json();
  const matching = pages.filter(p => p.type === 'page' && p.url === target.url);
  if (matching.length !== 1) throw Error();
  const endpoint = new URL(matching[0].webSocketDebuggerUrl);
  if (endpoint.protocol !== 'ws:' || !['127.0.0.1', 'localhost'].includes(endpoint.hostname) || Number(endpoint.port) !== port) throw Error();
  ws = new WebSocket(endpoint);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const declaration = ${verifyLoginDom.toString()};
  const result = await new Promise((resolve, reject) => {
    ws.onmessage = event => {
      const reply = JSON.parse(event.data);
      if (reply.id === 1) reply.error ? reject(Error()) : resolve(reply.result);
    };
    ws.onclose = () => reject(Error());
    ws.onerror = reject;
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
      expression: '(' + declaration.toString() + ')(' + JSON.stringify(target.field) + ',' + JSON.stringify(target.url) + ')',
      returnByValue: true, timeout: 2000,
    }}));
  });
  console.log(result?.result?.value === true ? 'true' : 'false');
} catch { console.log('false'); }
finally { ws?.close(); clearTimeout(timer); }
`;

const key = (target: string, tab: string) => JSON.stringify([target, tab]);

export function liveLoginVerification(shell: DesktopShell) {
  const pages = new Map<string, z.infer<typeof snapshot>>();
  const observed: DesktopShell = {
    ...shell,
    async exec(command, options, context) {
      let output = "";
      const result = await shell.exec(
        command,
        {
          ...options,
          onOutput(text) {
            if (output.length < 2 * 1024 * 1024) {
              output += text;
            }
            options?.onOutput?.(text);
          },
        },
        context,
      );
      if (
        result.ok &&
        result.value.exitCode === 0 &&
        command.includes("cua-driver call get_browser_state")
      ) {
        try {
          const parsed = snapshot.safeParse(JSON.parse(output));
          if (parsed.success) {
            pages.set(
              key(parsed.data.target_id, parsed.data.tab_id),
              parsed.data,
            );
          }
        } catch {}
      }
      return result;
    },
  };
  const state = computerUseState(shell);
  const verification: Pick<LoginFill, "page" | "verifyField"> = {
    page: async (target, tab) => pages.get(key(target, tab))?.url,
    async verifyField(target, context) {
      try {
        const page = pages.get(key(target.targetId, target.tabId));
        if (
          page?.url !== target.url ||
          !page.refs.some(
            (ref) => ref.ref === target.ref && ref.frame === "main",
          )
        ) {
          return false;
        }
        const { reply } = await driverCall(
          state,
          "browser_type",
          {
            target_id: target.targetId,
            tab_id: target.tabId,
            ref: target.ref,
            text: "",
            replace: false,
          },
          context,
        );
        const focused = z
          .object({
            status: z.literal("ok"),
            target_id: z.literal(target.targetId),
            tab_id: z.literal(target.tabId),
            ref: z.literal(target.ref),
            frame: z.literal("main"),
            chars: z.literal(0),
            replace: z.literal(false),
          })
          .safeParse(reply);
        if (refusalOf(reply) || !focused.success) {
          return false;
        }
        return (
          (
            await sh(shell, 'bun -e "$STATION_LOGIN_VERIFY"', context, {
              STATION_LOGIN_VERIFY: VERIFY_LOGIN_SCRIPT,
              STATION_LOGIN_TARGET: JSON.stringify({
                url: target.url,
                field: target.field,
              }),
            })
          ).trim() === "true"
        );
      } catch {
        return false;
      }
    },
  };
  return { shell: observed, ...verification };
}
