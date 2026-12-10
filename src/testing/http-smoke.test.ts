import { expect, test } from "bun:test";
import { z } from "zod";

const enabled = process.env["STATION_DOCKER_SESSION_TEST"] === "1";

test.skipIf(!enabled)(
  "real remote HTTP sessions survive detachment and export after verified guest fencing",
  async () => {
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", `${import.meta.dir}/http-smoke.ts`],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env["PATH"] ?? "",
          ...(process.env["STATION_TEST_AXON_BIN"] && {
            STATION_TEST_AXON_BIN: process.env["STATION_TEST_AXON_BIN"],
          }),
          ...(process.env["STATION_SMOKE_IMAGE"] && {
            STATION_SMOKE_IMAGE: process.env["STATION_SMOKE_IMAGE"],
          }),
        },
      },
    );
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(status, stderr).toBe(0);
    z.object({
      result: z.literal("passed"),
      cliSession: z.object({
        upload: z.literal(200),
        export: z.literal(200),
        transcriptBytes: z.number().positive(),
        detached: z.literal(true),
        reconnectedAfterExport: z.literal(true),
      }),
      writerFence: z.object({
        previousDetachedWriterStopped: z.literal(true),
        staleLauncherRejected: z.literal(true),
        checkoutPreserved: z.literal(true),
      }),
      fences: z
        .array(
          z.object({
            pid: z.literal(0),
            generation: z.string().regex(/^[a-f0-9]{32}$/),
          }),
        )
        .min(4),
    }).parse(JSON.parse(stdout));
  },
  120_000,
);
