import { z } from "zod";
import type { Context, LoginTarget } from "./types";
import {
  driverCall,
  isChromium,
  listWindows,
  refusalOf,
  sh,
  textResult,
} from "./computer-use";
import type { ComputerUseState, DriverArgs } from "./computer-use";

export type DesktopFill = { value: string; label: string; browser: string };
export type DesktopFills = {
  list(): Promise<Array<DesktopFill>>;
  add(fill: DesktopFill): Promise<void>;
};
const input = z.object({
  login: z.string().min(1),
  field: z.enum(["username", "password", "one_time_code"]),
  ref: z.string().min(1),
  target_id: z.string().min(1),
  tab_id: z.string().min(1),
});
const pageSchema = z.object({
  target_id: z.string(),
  tabs: z.array(z.object({ tab_id: z.string(), url: z.string() })),
});
const refuse = () =>
  textResult("REFUSED: login target could not be verified", true);

async function liveTarget(
  state: ComputerUseState,
  args: DriverArgs,
  context: Context,
): Promise<LoginTarget | undefined> {
  const parsed = input.safeParse(args);
  if (!parsed.success) {
    return;
  }
  const a = parsed.data;
  let pageUrl: string | undefined;
  if (state.logins?.page) {
    pageUrl = await state.logins.page(a.target_id, a.tab_id, context);
  } else {
    const { reply } = await driverCall(
      state,
      "get_browser_state",
      { target_id: a.target_id, tab_id: a.tab_id },
      context,
    );
    if (refusalOf(reply)) {
      return;
    }
    const page = pageSchema.safeParse(reply);
    if (!page.success || page.data.target_id !== a.target_id) {
      return;
    }
    pageUrl = page.data.tabs.find((t) => t.tab_id === a.tab_id)?.url;
  }
  if (!pageUrl || !URL.canParse(pageUrl)) {
    return;
  }
  const url = new URL(pageUrl);
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password
  ) {
    return;
  }
  return {
    login: a.login,
    field: a.field,
    ref: a.ref,
    host: url.hostname,
    url: url.href,
    targetId: a.target_id,
    tabId: a.tab_id,
  };
}

async function chromiumInstances(state: ComputerUseState, context: Context) {
  const instances: Array<string> = [];
  for (const browser of (await listWindows(state, context)).filter(
    isChromium,
  )) {
    if (!Number.isSafeInteger(browser.pid) || browser.pid <= 0) {
      throw new Error("Invalid browser PID");
    }
    const started = (
      await sh(state.shell, `ps -o lstart= -p ${browser.pid}`, context)
    ).trim();
    instances.push(started ? `${browser.pid} ${started}` : "unknown");
  }
  return instances;
}

export async function passwordMayShow(
  state: ComputerUseState,
  context: Context,
) {
  if (!state.browsers.size) {
    return false;
  }
  if (state.browsers.has("unknown")) {
    return true;
  }
  const instances = await chromiumInstances(state, context);
  return instances.some(
    (instance) => instance === "unknown" || state.browsers.has(instance),
  );
}

export async function fillLogin(
  state: ComputerUseState,
  args: DriverArgs,
  context: Context,
) {
  if (!state.logins || !state.fills) {
    return refuse();
  }
  const target = await liveTarget(state, args, context);
  if (!target || !(await state.logins.verifyField(target, context))) {
    return refuse();
  }
  const { value } = await state.logins.resolve(Object.freeze(target), context);
  if (!value) {
    return refuse();
  }
  const instances = await chromiumInstances(state, context);
  const fill = {
    value,
    label: "[redacted login]",
    browser: "unknown",
  };
  for (const browser of instances.length ? instances : ["unknown"]) {
    await state.fills.add({ ...fill, browser });
    state.browsers.add(browser);
  }
  state.filled.set(value, fill.label);
  if (state.gate) {
    const lease = await state.gate.untilBot(context);
    if (lease.changes !== state.lastChanges) {
      return refuse();
    }
  }
  const current = await liveTarget(state, args, context);
  if (
    !current ||
    JSON.stringify(current) !== JSON.stringify(target) ||
    !(await state.logins.verifyField(current, context))
  ) {
    return refuse();
  }
  if (state.gate) {
    const lease = await state.gate.untilBot(context);
    if (lease.changes !== state.lastChanges) {
      return refuse();
    }
  }
  context.abortSignal?.throwIfAborted();
  const { reply } = await driverCall(
    state,
    "browser_type",
    {
      target_id: target.targetId,
      tab_id: target.tabId,
      ref: target.ref,
      text: value,
      replace: true,
    },
    context,
  );
  return refusalOf(reply)
    ? refuse()
    : textResult(
        `filled ${target.field} of login ${target.login} on ${target.host}`,
      );
}

export async function restoreFilled(state: ComputerUseState) {
  for (const fill of (await state.fills?.list()) ?? []) {
    state.filled.set(fill.value, fill.label);
    state.browsers.add(fill.browser);
  }
}
