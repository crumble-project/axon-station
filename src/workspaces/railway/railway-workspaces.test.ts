import { expect, test } from "bun:test";
import { RailwayWorkspaces } from "./railway-workspaces";

test("constructing Railway workspaces leaves machines stopped", () => {
  const workspaces = new RailwayWorkspaces({
    dataDir: "/unused-station-test",
    namePrefix: "station-test",
    size: () => ({ cpus: 2, memoryMib: 2048 }),
  });
  expect(workspaces.running("workspace")).toBe(false);
  expect(workspaces.desktopRunning("workspace")).toBe(false);
  expect(workspaces.outdated()).toEqual([]);
});
