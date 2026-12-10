import { randomUUID } from "node:crypto";
import type { Context, DesktopShell, ImageContent, TextContent } from "./types";
export type { DesktopShell } from "./types";
import { z } from "zod";
import { DESKTOP_CHROME_APPS, DESKTOP_ENV_FILE } from "./types";
import type { LoginFill } from "./types";
const errorText = (_: unknown) => "Desktop operation failed";
import type { ControlState } from "./desktop-control";
import {
  fillLogin,
  passwordMayShow,
  restoreFilled,
} from "./computer-use-login";
import type { DesktopFills } from "./computer-use-login";

export const DRIVER_ARGS = "CRUMBLE_DRIVER_ARGS";

const DESKTOP_SESSION = "crumble-desktop";
const ENDED_SESSION = /session has ended/i;
const TOOL_NAME = /^[a-z][a-z0-9_]*$/;
const DESKTOP_CHROME = new Set(DESKTOP_CHROME_APPS);

const STALE_CONTROL =
  "Control changed hands: the owner used the bot desktop and handed it back. The screen may have changed and element numbers are stale. Capture before acting.";

const PASSWORD_SCREENSHOT_REFUSED =
  "REFUSED: a password was typed into the Chromium running on the bot desktop, and a screenshot could show it. Screenshots return once Chromium restarts.";

const OBSERVE_TOOLS = new Set([
  "list_tools",
  "describe",
  "list_windows",
  "list_apps",
  "get_window_state",
  "get_desktop_state",
  "get_browser_state",
  "verify_state",
]);

const isObserveTool = (tool: string) =>
  OBSERVE_TOOLS.has(tool) ||
  tool.startsWith("list_") ||
  tool.startsWith("get_");

export type ComputerUseResult = {
  content: Array<TextContent | ImageContent>;
  isError: boolean;
};

export type ControlGate = {
  untilBot(context: Context): Promise<ControlState>;
};

export type ComputerUseOptions = {
  gate?: ControlGate | undefined;
  logins?: LoginFill | undefined;
  fills?: DesktopFills | undefined;
};

export type ComputerUseState = {
  shell: DesktopShell;
  gate: ControlGate | undefined;
  lastChanges: number | undefined;
  session: string;
  logins: LoginFill | undefined;
  filled: Map<string, string>;
  browsers: Set<string>;
  fills: DesktopFills | undefined;
};

export function computerUseState(
  shell: DesktopShell,
  { gate, logins, fills }: ComputerUseOptions = {},
): ComputerUseState {
  return {
    shell,
    gate,
    lastChanges: undefined,
    session: DESKTOP_SESSION,
    logins,
    filled: new Map(),
    browsers: new Set(),
    fills,
  };
}

const jsonObject = z.record(z.string(), z.json());

export type DriverArgs = z.infer<typeof jsonObject>;

export const loose = <T extends z.ZodType>(schema: T) =>
  schema.optional().catch(undefined);

const windowSchema = z.object({
  pid: z.number(),
  window_id: z.number(),
  app_name: z.string(),
  title: z.string(),
});

export type Window = z.infer<typeof windowSchema>;

export const isChromium = (window: Window) =>
  window.app_name.startsWith("Chromium");

const driverError = z.union([
  z.string().transform((message) => ({ code: undefined, message })),
  z.object({ code: loose(z.string()), message: loose(z.string()) }),
]);

const driverReply = z.looseObject({
  status: loose(z.string()),
  effect: loose(z.string()),
  code: loose(z.string()),
  summary: loose(z.string()),
  message: loose(z.string()),
  detail: loose(z.string()),
  error: loose(driverError),
  refusal: loose(
    z.object({ code: loose(z.string()), message: loose(z.string()) }),
  ),
  windows: loose(z.array(windowSchema)),
});

export type DriverReply = z.infer<typeof driverReply>;

export const codeOf = (reply: DriverReply) =>
  reply.code ?? reply.refusal?.code ?? reply.error?.code;

export const refusalOf = (reply: DriverReply) => {
  const code = codeOf(reply);
  const refused =
    reply.status === "refused" ||
    reply.effect === "refused" ||
    reply.effect === "none" ||
    reply.error !== undefined ||
    Boolean(code?.endsWith("_unavailable"));

  return refused ? (code ?? "refused") : undefined;
};

export const messageOf = (reply: DriverReply) =>
  [
    reply.summary,
    reply.refusal?.message,
    reply.message,
    reply.detail,
    reply.error?.message,
  ].find(Boolean);

export const textResult = (
  value: string,
  isError = false,
): ComputerUseResult => ({
  content: [{ type: "text", text: value }],
  isError,
});

export function scrubText(state: ComputerUseState, text: string) {
  const labels = new Map<string, string>();

  for (const value of state.filled.keys()) {
    for (const form of [value, JSON.stringify(value).slice(1, -1)]) {
      if (form) {
        labels.set(form, "[redacted login]");
      }
    }
  }

  if (!labels.size) {
    return text;
  }

  const pattern = new RegExp(
    [...labels.keys()]
      .sort((a, b) => b.length - a.length)
      .map((form) => form.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`))
      .join("|"),
    "g",
  );

  return text.replaceAll(pattern, (form) => labels.get(form) ?? form);
}

function scrubResult(
  state: ComputerUseState,
  result: ComputerUseResult,
): ComputerUseResult {
  if (!state.filled.size) {
    return result;
  }

  return {
    ...result,
    content: result.content.map((part) =>
      part.type === "text"
        ? { ...part, text: scrubText(state, part.text) }
        : part,
    ),
  };
}

export async function sh(
  shell: Pick<DesktopShell, "exec">,
  command: string,
  context: Context,
  env?: Record<string, string>,
) {
  let output = "";

  const result = await shell.exec(
    `. ${DESKTOP_ENV_FILE}; ${command}`,
    { onOutput: (text) => (output += text), ...(env && { env }) },
    context,
  );

  if (!result.ok || result.value.exitCode !== 0) {
    throw new Error("Desktop command failed");
  }

  return output;
}

function parseReply(state: ComputerUseState, output: string): DriverReply {
  try {
    const parsed = driverReply.safeParse(JSON.parse(output));

    if (parsed.success) {
      return parsed.data;
    }
  } catch {}

  return {
    error: {
      code: undefined,
      message:
        scrubText(state, output.trim()).slice(0, 500) ||
        "cua-driver returned nothing",
    },
  };
}

async function callDriver(
  state: ComputerUseState,
  tool: string,
  args: DriverArgs,
  context: Context,
  screenshot: boolean,
) {
  const id = randomUUID();
  const png = `/tmp/computer-use-${id}.png`;
  const jpg = `/tmp/computer-use-${id}.jpg`;
  const shot = screenshot ? ` --screenshot-out-file ${png}` : "";

  const raw = await sh(
    state.shell,
    `printf '%s' "$${DRIVER_ARGS}" | cua-driver call ${tool}${shot}`,
    context,
    { [DRIVER_ARGS]: JSON.stringify({ ...args, session: state.session }) },
  );

  const reply = parseReply(state, raw);

  if (!screenshot) {
    return { raw, reply };
  }

  try {
    const converted = await state.shell.exec(
      `convert ${png} -quality 75 ${jpg}`,
      undefined,
      context,
    );

    if (!converted.ok || converted.value.exitCode !== 0) {
      return { raw, reply };
    }

    const image = await state.shell.readBinaryFile(jpg, context);

    return {
      raw,
      reply,
      image:
        image.ok && image.value.byteLength <= 5 * 1024 * 1024
          ? Buffer.from(image.value).toString("base64")
          : undefined,
    };
  } finally {
    await state.shell.exec(`rm -f ${png} ${jpg}`, undefined, context);
  }
}

export async function driverCall(
  state: ComputerUseState,
  tool: string,
  args: DriverArgs,
  context: Context,
  screenshot = false,
) {
  const first = await callDriver(state, tool, args, context, screenshot);

  if (
    !isObserveTool(tool) ||
    !ENDED_SESSION.test(messageOf(first.reply) ?? "")
  ) {
    return first;
  }

  await callDriver(state, "start_session", {}, context, false);

  return callDriver(state, tool, args, context, screenshot);
}

export async function listWindows(state: ComputerUseState, context: Context) {
  const { reply } = await driverCall(state, "list_windows", {}, context);

  if (!reply.windows || refusalOf(reply)) {
    throw new Error(messageOf(reply) ?? codeOf(reply) ?? "list_windows failed");
  }

  return (reply.windows ?? []).filter(
    (each) => !DESKTOP_CHROME.has(each.app_name.toLowerCase()),
  );
}

async function controlTurn(
  state: ComputerUseState,
  tool: string,
  context: Context,
): Promise<string | undefined> {
  if (!state.gate) {
    return undefined;
  }

  const lease = await state.gate.untilBot(context);
  const changed =
    state.lastChanges !== undefined && lease.changes !== state.lastChanges;

  if (changed && !isObserveTool(tool)) {
    return STALE_CONTROL;
  }
  state.lastChanges = lease.changes;
  return undefined;
}

async function screenshotBlocked(state: ComputerUseState, context: Context) {
  try {
    return await passwordMayShow(state, context);
  } catch {
    return true;
  }
}

export type ComputerUseArgs = {
  tool: string;
  args?: NonNullable<z.input<typeof computerUseArgsSchema>["args"]>;
  screenshot?: boolean;
};
const computerUseArgsSchema = z.object({
  args: z.record(z.string(), z.unknown()).optional(),
});

async function dispatch(
  state: ComputerUseState,
  input: ComputerUseArgs,
  context: Context,
): Promise<ComputerUseResult> {
  const { tool, screenshot = false } = input;
  const parsedArgs = jsonObject.safeParse(input.args ?? {});

  if (!parsedArgs.success) {
    return textResult("args must be a JSON object", true);
  }

  const args = parsedArgs.data;

  if (tool === "list_tools") {
    const output = await sh(state.shell, "cua-driver list-tools", context);

    return textResult(output.trim());
  }

  if (tool === "describe") {
    const toolArg = args["tool"];
    const nameArg = args["name"];
    const target =
      typeof toolArg === "string"
        ? toolArg
        : typeof nameArg === "string"
          ? nameArg
          : "";

    if (!TOOL_NAME.test(target)) {
      return textResult(
        "describe requires args.tool (a valid cua-driver tool name)",
        true,
      );
    }

    const output = await sh(
      state.shell,
      `cua-driver describe ${target}`,
      context,
    );

    return textResult(output.trim());
  }

  if (tool === "fill_login") {
    return fillLogin(state, args, context);
  }

  if (!TOOL_NAME.test(tool)) {
    return textResult(`invalid tool name: ${tool}`, true);
  }

  const wantsScreenshot =
    screenshot ||
    tool === "get_desktop_state" ||
    Boolean(args["include_screenshot"]);

  if (wantsScreenshot && (await screenshotBlocked(state, context))) {
    return textResult(PASSWORD_SCREENSHOT_REFUSED, true);
  }

  const { raw, reply, image } = await driverCall(
    state,
    tool,
    args,
    context,
    screenshot,
  );

  const text = raw.trim() || messageOf(reply) || "cua-driver returned nothing";
  const content: Array<TextContent | ImageContent> = [{ type: "text", text }];

  if (image) {
    content.push({ type: "image", data: image, mimeType: "image/jpeg" });
  }

  return { content, isError: Boolean(refusalOf(reply)) };
}

export function createComputerUse(
  shell: DesktopShell,
  options: ComputerUseOptions = {},
) {
  const state = computerUseState(shell, options);

  return {
    run: async (
      input: ComputerUseArgs,
      context: Context,
    ): Promise<ComputerUseResult> => {
      const stale = await controlTurn(state, input.tool, context);

      if (stale) {
        return textResult(stale, true);
      }

      try {
        await restoreFilled(state);

        return scrubResult(state, await dispatch(state, input, context));
      } catch (error) {
        return textResult(`error: ${errorText(error)}`, true);
      }
    },
  };
}
