import { z } from "zod";

const Endpoint = z.url().refine((value) => {
  const url = new URL(value);
  return (
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  );
});
const Origin = Endpoint.refine((value) => new URL(value).pathname === "/");
const Model = z
  .object({
    owner: z.enum(["cli", "crumble"]),
    endpoint: Endpoint,
    bearer: z.string().min(1),
    models: z.array(z.string().min(1)).min(1).max(128),
    model: z.string().min(1),
    thinking: z.string().default("medium"),
    paths: z
      .array(
        z
          .string()
          .regex(/^\/[A-Za-z0-9_/-]+$/)
          .refine((p) => !p.includes("..")),
      )
      .min(1)
      .default(["/responses"]),
  })
  .strict()
  .refine((route) => route.models.includes(route.model));
export const Configuration = z.object({
  host: z.string().default("127.0.0.1"),
  port: z.coerce.number().int().min(0).max(65_535).default(7339),
  dataDir: z.string().min(1),
  tokens: z
    .object({
      cli: z.string().min(16).optional(),
      crumble: z.string().min(16).optional(),
    })
    .refine((t) => Boolean(t.cli || t.crumble))
    .refine((t) => !t.cli || t.cli !== t.crumble),
  desktopKey: z.string().regex(/^[a-fA-F0-9]{64}$/),
  provider: z.enum(["microsandbox", "railway"]).default("microsandbox"),
  image: z.string().optional(),
  desktopImage: z.string().optional(),
  region: z.string().optional(),
  cpus: z.coerce.number().int().min(1).max(64).default(2),
  memoryMib: z.coerce.number().int().min(256).max(262_144).default(2048),
  namePrefix: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,20}$/)
    .default("station"),
  relayOrigin: z
    .url()
    .refine((value) => {
      const url = new URL(value);
      return (
        ["http:", "https:"].includes(url.protocol) &&
        !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        url.pathname === "/"
      );
    })
    .default("http://127.0.0.1:7339"),
  axonBin: z.string().optional(),
  desktopRamDir: z.string().optional(),
  models: z
    .record(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), Model)
    .default({}),
  mcp: z
    .array(
      z
        .object({
          owner: z.enum(["cli", "crumble"]),
          name: z.string().min(1),
          url: Endpoint,
          token: z.string().min(1).optional(),
          purpose: z.enum(["external", "skills-library"]).default("external"),
        })
        .strict(),
    )
    .max(32)
    .default([]),
  login: z
    .object({ origin: Origin, bearer: z.string().min(1) })
    .strict()
    .optional(),
  egress: z
    .object({ origin: Origin, bearer: z.string().min(1) })
    .strict()
    .optional(),
});
export type StationConfig = z.infer<typeof Configuration>;

export function configuration(
  env: Record<string, string | undefined> = process.env,
): StationConfig {
  return Configuration.parse({
    host: env["STATION_HOST"],
    port: env["PORT"],
    dataDir: env["STATION_DATA"] ?? "./data",
    tokens: {
      cli: env["STATION_CLI_TOKEN"],
      crumble: env["STATION_CRUMBLE_TOKEN"],
    },
    desktopKey: env["STATION_DESKTOP_KEY"],
    provider: env["STATION_PROVIDER"],
    image: env["STATION_WORKSPACE_IMAGE"],
    desktopImage: env["STATION_DESKTOP_IMAGE"],
    region: env["STATION_REGION"],
    cpus: env["STATION_CPUS"],
    memoryMib: env["STATION_MEMORY_MIB"],
    namePrefix: env["STATION_NAME_PREFIX"],
    relayOrigin: env["STATION_RELAY_ORIGIN"],
    axonBin: env["STATION_AXON_BIN"],
    desktopRamDir: env["STATION_DESKTOP_RAM_DIR"],
    models: z.json().parse(JSON.parse(env["STATION_MODEL_ROUTES"] ?? "{}")),
    mcp: z.json().parse(JSON.parse(env["STATION_MCP_ROUTES"] ?? "[]")),
    login: env["STATION_LOGIN_ORIGIN"]
      ? {
          origin: env["STATION_LOGIN_ORIGIN"],
          bearer: env["STATION_LOGIN_TOKEN"],
        }
      : undefined,
    egress: env["STATION_EGRESS_ORIGIN"]
      ? {
          origin: env["STATION_EGRESS_ORIGIN"],
          bearer: env["STATION_EGRESS_TOKEN"],
        }
      : undefined,
  });
}
