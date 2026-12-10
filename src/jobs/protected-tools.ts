import type { AxonClientTool } from "./conversation-session";

export function protectTools(
  tools: ReadonlyArray<AxonClientTool>,
  redact: (text: string) => Promise<string>,
): Array<AxonClientTool> {
  return tools.map((tool) => ({
    ...tool,
    execute: async (args, context) => {
      try {
        const result = await tool.execute(args, context);
        return {
          is_error: result.is_error,
          content: await Promise.all(
            result.content.map(async (block) =>
              block.type === "text"
                ? { type: "text" as const, text: await redact(block.text) }
                : {
                    type: "image" as const,
                    name: await redact(block.name),
                    data: block.data,
                  },
            ),
          ),
        };
      } catch {
        return {
          content: [
            {
              type: "text",
              text: "Protected desktop call failed; effects may be uncertain",
            },
          ],
          is_error: true,
        };
      }
    },
  }));
}
