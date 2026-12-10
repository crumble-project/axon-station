import { expect, test } from "bun:test";
import { configuration } from "./config";

const env = {
  STATION_CLI_TOKEN: "station-cli-test-token",
  STATION_DESKTOP_KEY: "ab".repeat(32),
};

test("requires an approved callback origin and token together", () => {
  expect(() =>
    configuration({ ...env, STATION_LOGIN_ORIGIN: "https://caller.example" }),
  ).toThrow();
  expect(() =>
    configuration({
      ...env,
      STATION_LOGIN_ORIGIN: "https://caller.example/path",
      STATION_LOGIN_TOKEN: "token",
    }),
  ).toThrow();
  expect(() =>
    configuration({
      ...env,
      STATION_LOGIN_ORIGIN: "http://public.example",
      STATION_LOGIN_TOKEN: "token",
    }),
  ).toThrow();
  expect(
    configuration({
      ...env,
      STATION_LOGIN_ORIGIN: "https://caller.example",
      STATION_LOGIN_TOKEN: "token",
    }).login,
  ).toEqual({ origin: "https://caller.example", bearer: "token" });
});

test("keeps external MCP routes coding-only unless explicitly classified", () => {
  const config = configuration({
    ...env,
    STATION_MCP_ROUTES: JSON.stringify([
      { owner: "crumble", name: "external", url: "https://mcp.example" },
      {
        owner: "crumble",
        name: "skills",
        url: "https://caller.example/station/jobs/job/mcp",
        purpose: "skills-library",
      },
    ]),
  });
  expect(config.mcp.map((route) => route.purpose)).toEqual([
    "external",
    "skills-library",
  ]);
});

test("refuses startup without a caller token", () => {
  expect(() =>
    configuration({ STATION_DESKTOP_KEY: env.STATION_DESKTOP_KEY }),
  ).toThrow();
});
test("refuses indistinguishable caller credentials", () => {
  expect(() =>
    configuration({ ...env, STATION_CRUMBLE_TOKEN: env.STATION_CLI_TOKEN }),
  ).toThrow();
});
test("refuses model routes that embed credentials in URLs", () => {
  expect(() =>
    configuration({
      ...env,
      STATION_MODEL_ROUTES: JSON.stringify({
        owner: {
          owner: "cli",
          endpoint: "https://secret:token@model.test/v1",
          bearer: "test",
          models: ["model"],
          model: "model",
        },
      }),
    }),
  ).toThrow();
});
test("keeps egress disabled when no operator endpoint is supplied", () => {
  const config = configuration(env);
  expect(config.egress).toBeUndefined();
  expect(config.host).toBe("127.0.0.1");
  expect(config.models).toEqual({});
});
test("defaults model routes to the Soma v2 stream endpoint", () => {
  const config = configuration({
    ...env,
    STATION_MODEL_ROUTES: JSON.stringify({
      session: {
        owner: "cli",
        endpoint: "https://model.test",
        bearer: "test",
        models: ["local/m"],
        model: "local/m",
      },
    }),
  });
  expect(config.models["session"]?.paths).toEqual(["/v1/stream"]);
});
test("rejects a default model outside the approved model set", () => {
  expect(() =>
    configuration({
      ...env,
      STATION_MODEL_ROUTES: JSON.stringify({
        owner: {
          owner: "cli",
          endpoint: "https://model.test/v1",
          bearer: "test",
          models: ["approved"],
          model: "unapproved",
        },
      }),
    }),
  ).toThrow();
});
