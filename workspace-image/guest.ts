import path from "node:path";

export const WORKSPACE_PATH = "/workspace";

export const GUEST_FILES = "/opt/crumble";

export const GUEST_HELPERS = "/usr/local/lib/crumble";

export const GIT_TEMPLATE_DIR = `${GUEST_FILES}/git-template`;

export const DESKTOP_START = `${GUEST_FILES}/desktop-start.sh`;

export const DESKTOP_DISPLAY_ONLY = "--display";

export const DESKTOP_ENV_FILE = "/run/crumble-desktop.env";

export const VNC_PORT = 5900;

export const DESKTOP_CHROME_APPS = ["xfce4-panel", "xfdesktop"];

export const FILES_PROGRAM = "thunar";

export const TERMINAL_PROGRAM = "xfce4-terminal";

export const GUEST_DAEMON = "/usr/local/bin/pi-env";

export const GUEST_AXON = "/usr/local/bin/axon";

export const GUEST_CA_PATH =
  "/usr/local/share/ca-certificates/crumble-credentials.crt";

export const GUEST_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";

export const DESKTOP_SOURCES = path.join(import.meta.dir, "desktop");

export const GIT_TEMPLATE_SOURCES = path.join(import.meta.dir, "git-template");

export const BASE_PACKAGES = [
  "bash",
  "build-essential",
  "ca-certificates",
  "curl",
  "file",
  "git",
  "jq",
  "make",
  "openssh-client",
  "procps",
  "python3",
  "python3-venv",
  "ripgrep",
  "unzip",
  "xz-utils",
];

export const DESKTOP_PACKAGES = [
  "tigervnc-standalone-server",
  "xfwm4",
  "xfce4-panel",
  "xfdesktop4",
  "thunar",
  "mousepad",
  "ristretto",
  "xfce4-terminal",
  "librsvg2-common",
  "wmctrl",
  "xclip",
  "xdotool",
  "imagemagick",
  "fonts-dejavu-core",
  "fonts-noto-color-emoji",
  "socat",
  "dbus-x11",
  "at-spi2-core",
  "x11-utils",
  "zenity",
  "libnss3-tools",
];

export const UV_VERSION = "0.13.1";

export const BUN_VERSION = "1.4.4";

export const GH = {
  version: "2.103.3",
  sha256: {
    amd64: "4c806978ffce1cec70853302a56d70ac6da4f19bae7adca4e1a8ab00633dd91d",
    arm64: "ee32df2323c8847f5fac6cb6b4b69ca75828e9329a8f22f677021f7b3306ce63",
  },
};

export const CUA_DRIVER = {
  version: "0.38.0",
  sha256: {
    x86_64: "31ab9709dd91ce73677e49b9f3e75c6f0d3e4d9625c286c9e58262bfbea698dd",
    arm64: "80c9ae66bc7322052dd426c6133c96086b33894bf06c972bca8215384400b33d",
  },
};

export const BASE_ENV = {
  GH_NO_UPDATE_NOTIFIER: "1",
  GH_PROMPT_DISABLED: "1",
  NPM_CONFIG_UPDATE_NOTIFIER: "false",
};

export const DESKTOP_ENV = {
  CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
  DO_NOT_TRACK: "1",
};

export const envWords = (env: Record<string, string>) =>
  Object.entries(env)
    .map(([name, value]) => `${name}=${value}`)
    .join(" ");
