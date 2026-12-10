import { z } from "zod";
import type { AxonClientTool } from "./conversation-session";

const desktopInput = z.object({
  tool: z.string().regex(/^[a-z][a-z0-9_]*$/),
  args: z.record(z.string(), z.json()).default({}),
  screenshot: z.boolean().default(false),
});
export type ProtectedDesktop = {
  run(
    input: z.infer<typeof desktopInput>,
    signal: AbortSignal,
  ): Promise<{
    content: Array<
      | { type: "text"; text: string }
      | { type: "image"; data: string; mimeType: string }
    >;
    isError: boolean;
  }>;
};
export function desktopTool(desktop: ProtectedDesktop): AxonClientTool {
  return {
    name: "computer_use",
    description:
      "Operate the workspace desktop through cua-driver. Pass a native tool name and JSON args. Use list_tools or describe to inspect schemas. screenshot=true returns a protected screenshot. fill_login fills a validated HTTPS field without exposing the secret.",
    parameters: {
      type: "object",
      properties: {
        tool: { type: "string" },
        args: { type: "object", additionalProperties: true },
        screenshot: { type: "boolean" },
      },
      required: ["tool"],
      additionalProperties: false,
    },
    read_only: false,
    execute: async (args, { signal }) => {
      if (signal.aborted) {
        throw new Error("Desktop call cancelled; outcome may be unknown");
      }
      const result = await desktop.run(desktopInput.parse(args), signal);
      if (signal.aborted) {
        throw new Error("Desktop call cancelled; outcome may be unknown");
      }
      return {
        content: result.content.map((block) =>
          block.type === "text"
            ? block
            : {
                type: "image" as const,
                name:
                  block.mimeType === "image/png"
                    ? "desktop.png"
                    : "desktop.jpg",
                data: block.data,
              },
        ),
        is_error: result.isError,
      };
    },
  };
}
