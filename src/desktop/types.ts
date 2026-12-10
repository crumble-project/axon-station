export type Context = { abortSignal?: AbortSignal };
export type Result<T> = { ok: true; value: T } | { ok: false; error: Error };
export type DesktopShell = {
  exec(
    command: string,
    options?: {
      onOutput?: (text: string) => void;
      env?: Record<string, string>;
    },
    context?: Context,
  ): Promise<Result<{ exitCode: number }>>;
  readBinaryFile(path: string, context?: Context): Promise<Result<Uint8Array>>;
};
export type TextContent = { type: "text"; text: string };
export type ImageContent = { type: "image"; data: string; mimeType: string };
export const DESKTOP_ENV_FILE = "/run/crumble-desktop.env";
export const DESKTOP_CHROME_APPS = ["xfce4-panel", "xfdesktop"];
export type LoginField = "username" | "password" | "one_time_code";
export type LoginTarget = {
  login: string;
  field: LoginField;
  ref: string;
  host: string;
  url: string;
  targetId: string;
  tabId: string;
};
export type LoginFill = {
  resolve(
    target: Readonly<LoginTarget>,
    context: Context,
  ): Promise<{ value: string }>;
  page?(
    targetId: string,
    tabId: string,
    context: Context,
  ): Promise<string | undefined>;
  verifyField(
    target: Readonly<LoginTarget>,
    context: Context,
  ): Promise<boolean>;
};
export type DesktopStream = {
  output: AsyncIterable<Uint8Array>;
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
};
