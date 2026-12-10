import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import {
  BASE_ENV,
  BASE_PACKAGES,
  BUN_VERSION,
  CUA_DRIVER,
  DESKTOP_CHROME_APPS,
  DESKTOP_ENV,
  DESKTOP_ENV_FILE,
  DESKTOP_PACKAGES,
  DESKTOP_SOURCES,
  FILES_PROGRAM,
  GH,
  GIT_TEMPLATE_DIR,
  GUEST_AXON,
  GUEST_FILES,
  TERMINAL_PROGRAM,
  UV_VERSION,
  VNC_PORT,
  WORKSPACE_PATH,
  envWords,
} from "../../workspace-image/guest";
import { axonGuestPath } from "./machine-workspaces";
import { BASE_RECIPE, DESKTOP_RECIPE } from "./railway/railway-workspaces";

const dockerfile = readFileSync(
  path.join(import.meta.dir, "../../workspace-image/Dockerfile"),
  "utf8",
);

const startScript = readFileSync(
  path.join(DESKTOP_SOURCES, "desktop-start.sh"),
  "utf8",
);

const browserScript = readFileSync(
  path.join(DESKTOP_SOURCES, "browser.sh"),
  "utf8",
);

const chromiumDesktop = readFileSync(
  path.join(DESKTOP_SOURCES, "chromium.desktop"),
  "utf8",
);

const stages = dockerfile.split(/^FROM /m);
const baseStage = stages.find((stage) => /^[^\n]+ AS base\n/.test(stage)) ?? "";
const desktopStage =
  stages.find((stage) => /^[^\n]+ AS desktop\n/.test(stage)) ?? "";

const aptPackages = (stage: string) =>
  /apt-get install -y --no-install-recommends \\\n([\s\S]*?)\\\n\s*&& rm/
    .exec(stage)?.[1]
    ?.replace(/\\\n/g, " ")
    .trim()
    .split(/\s+/)
    .toSorted();

const DOCKERFILE_ONLY_PACKAGES = ["chromium"];

describe("the Dockerfile matches the guest manifest", () => {
  test("packages", () => {
    expect(aptPackages(baseStage)).toEqual(BASE_PACKAGES.toSorted());
    expect(aptPackages(desktopStage)).toEqual(
      [...DESKTOP_PACKAGES, ...DOCKERFILE_ONLY_PACKAGES].toSorted(),
    );
  });

  test("versions and checksums", () => {
    for (const line of [
      `COPY --from=ghcr.io/astral-sh/uv:${UV_VERSION} `,
      `COPY --from=oven/bun:${BUN_VERSION}-debian `,
      `ARG GH_VERSION=${GH.version}\n`,
      `ARG GH_SHA256_AMD64=${GH.sha256.amd64}\n`,
      `ARG GH_SHA256_ARM64=${GH.sha256.arm64}\n`,
      `ARG CUA_DRIVER_VERSION=${CUA_DRIVER.version}\n`,
      `ARG CUA_DRIVER_SHA256_ARM64=${CUA_DRIVER.sha256.arm64}\n`,
      `ARG CUA_DRIVER_SHA256_X86_64=${CUA_DRIVER.sha256.x86_64}\n`,
    ])
      expect(dockerfile).toContain(line);
  });

  test("environment", () => {
    const set = dockerfile
      .match(/^ENV .*$/gm)
      ?.flatMap((line) => line.slice("ENV ".length).split(" "));

    expect(set?.toSorted()).toEqual(
      envWords({ ...BASE_ENV, ...DESKTOP_ENV })
        .split(" ")
        .toSorted(),
    );
  });

  test("paths", () => {
    expect(dockerfile).toContain(`COPY git-template ${GIT_TEMPLATE_DIR}\n`);
    expect(dockerfile).toContain(`COPY desktop/ ${GUEST_FILES}/\n`);
    expect(dockerfile).toContain(`WORKDIR ${WORKSPACE_PATH}\n`);
  });
});

describe("the desktop start script matches the guest manifest", () => {
  test("paths and ports", () => {
    for (const text of [
      `here=${GUEST_FILES}\n`,
      `-rfbport ${VNC_PORT} `,
      `/dev/tcp/127.0.0.1/${VNC_PORT}`,
      `> ${DESKTOP_ENV_FILE}\n`,
      `. ${DESKTOP_ENV_FILE}\n`,
      `file://${WORKSPACE_PATH} `,
      `cd ${WORKSPACE_PATH} `,
    ])
      expect(startScript).toContain(text);
  });

  test("environment", () => {
    expect(startScript).toContain(
      `echo "export DISPLAY=:1 ${envWords(DESKTOP_ENV)}"`,
    );
  });

  test("the programs the computer_use tool names", () => {
    for (const app of DESKTOP_CHROME_APPS)
      expect(startScript).toContain(`nohup ${app} `);

    expect(DESKTOP_PACKAGES).toContain(FILES_PROGRAM);
    expect(DESKTOP_PACKAGES).toContain(TERMINAL_PROGRAM);
  });

  test("Chromium exposes a loopback DevTools endpoint on launch", () => {
    expect(browserScript).toContain("--remote-debugging-port=0");
    expect(browserScript).toContain(
      "rm -f /workspace/.desktop/chromium/DevToolsActivePort",
    );
    expect(chromiumDesktop).toContain("--remote-debugging-port=0");
  });
});

describe("Railway's recipes match the guest manifest", () => {
  test("they install the manifest's packages", () => {
    expect(BASE_RECIPE.packages).toEqual(BASE_PACKAGES);
    expect(DESKTOP_RECIPE.packages).toEqual([
      ...BASE_PACKAGES,
      ...DESKTOP_PACKAGES,
    ]);
  });

  test("they install gh and the git template, which every job's git config names", () => {
    const steps = BASE_RECIPE.steps.join("\n");

    expect(steps).toContain(`/usr/local/bin/gh`);
    expect(steps).toContain(GH.sha256.amd64);
    expect(steps).toContain(`${GIT_TEMPLATE_DIR}/hooks/prepare-commit-msg`);
  });
});

describe("axon guest binary configuration", () => {
  test("GUEST_AXON points to /usr/local/bin/axon and axonGuestPath validates CRUMBLE_AXON_GUEST_BIN", () => {
    expect(GUEST_AXON).toBe("/usr/local/bin/axon");
    expect(axonGuestPath({})).toBeUndefined();
    expect(
      axonGuestPath({ CRUMBLE_AXON_GUEST_BIN: "/nonexistent/axon-guest" }),
    ).toBeUndefined();

    const dir = mkdtempSync(path.join(tmpdir(), "crumble-axon-guest-"));

    try {
      expect(axonGuestPath({ CRUMBLE_AXON_GUEST_BIN: dir })).toBeUndefined();

      const binPath = path.join(dir, "axon");
      writeFileSync(binPath, "#!/bin/sh\nexit 0\n");

      expect(axonGuestPath({ CRUMBLE_AXON_GUEST_BIN: binPath })).toBe(binPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
