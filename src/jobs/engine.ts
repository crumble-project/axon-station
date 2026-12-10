import { z } from "zod";
import { verifyRamDirectory } from "./ram-runtime";
import { protectTools } from "./protected-tools";
import { AxonConversationSession } from "./conversation-session";
import type { AxonClientTool, AxonModelBackend } from "./conversation-session";
import type { WorkspaceToolHookTarget } from "./guest-bridge";
import type { McpServerInput } from "./mcp-guard";
import { filterTrustedMcpServers } from "./mcp-guard";
import type {
  RpcGuestConfig,
  RpcHistoryPageResult,
  RpcUsage,
} from "./rpc-client";

export type JobQuestion = {
  id: string;
  text: string;
  options?: Array<string>;
  multiple?: boolean;
};
export type JobEvent = { jobId: string; assignmentId: string } & (
  | { type: "session"; sessionId: string; interrupted: boolean }
  | { type: "question"; question: JobQuestion }
  | { type: "report"; text: string }
  | { type: "usage"; model: string; usage: RpcUsage }
  | { type: "history"; page: RpcHistoryPageResult }
  | { type: "interrupted"; detail: string }
);
export type JobAssignment = {
  assignmentId: string;
  task: string;
  context: string;
};
export type JobEngineOptions = {
  jobId: string;
  workspaceId: string;
  kind: "coding" | "desktop";
  storageDir: string;
  cwd: string;
  backend: AxonModelBackend;
  axonBin?: string;
  guest?: RpcGuestConfig;
  workspace: WorkspaceToolHookTarget;
  desktopTools?: ReadonlyArray<AxonClientTool>;
  redactDesktop?: (text: string) => Promise<string>;
  mcp?: {
    servers: ReadonlyArray<McpServerInput>;
    trustedUrls: ReadonlyArray<string>;
    approvedForDesktop?: boolean;
  };
  resume?: string;
  emit(event: JobEvent): Promise<void>;
};
export type AssignmentResult = {
  status: "completed" | "question" | "stopped" | "failed";
  sessionId: string;
  detail?: string;
};
const noop = () => {};
const questionArgs = z.object({
  question: z.string().min(1).max(4000),
  options: z.array(z.string().min(1).max(200)).min(2).max(6).optional(),
  multiple: z.boolean().optional(),
});

export class JobEngine {
  private session: AxonConversationSession | undefined;
  private running = false;
  private stopped = false;
  private closing = false;
  private operationId: string | undefined;
  private question: JobQuestion | undefined;
  private idle: Promise<void> = Promise.resolve();
  constructor(private readonly options: JobEngineOptions) {}

  async run(assignment: JobAssignment): Promise<AssignmentResult> {
    if (this.running || this.closing) {
      throw new Error("Job engine is busy or closed");
    }
    if (!assignment.task.trim() || !assignment.assignmentId) {
      throw new Error("Assignment requires an ID and task");
    }
    const o = this.options;
    if (o.kind === "coding" && !o.guest?.command.length) {
      throw new Error("Coding requires an explicit guest transport");
    }
    let desktopTools: ReadonlyArray<AxonClientTool> = [];
    if (o.kind === "desktop") {
      await verifyRamDirectory(o.storageDir);
      await verifyRamDirectory(o.cwd);
      if (o.resume || o.guest || !o.desktopTools?.length || !o.redactDesktop) {
        throw new Error(
          "Desktop requires protected tools and redaction, without native resume or guest tools",
        );
      }
      desktopTools = protectTools(o.desktopTools, o.redactDesktop);
      if (o.mcp?.servers.length) {
        throw new Error(
          "Desktop MCP results lack a verified protection boundary",
        );
      }
    }
    if (
      o.mcp &&
      filterTrustedMcpServers(o.mcp.servers, o.mcp.trustedUrls).rejected.length
    ) {
      throw new Error("Unapproved MCP endpoint");
    }
    this.running = true;
    let markIdle!: () => void;
    this.idle = new Promise((resolve) => {
      markIdle = resolve;
    });
    this.stopped = false;
    this.question = undefined;
    let release = noop;
    let unsubscribe = noop;
    let reportText = "";
    let eventFailure: { cause: unknown } | undefined;
    const ask: AxonClientTool = {
      name: "ask_owner",
      description:
        "Ask a question that blocks this assignment. End your turn; the answer arrives in a new message.",
      parameters: {
        type: "object",
        properties: {
          question: { type: "string" },
          options: { type: "array", items: { type: "string" } },
          multiple: { type: "boolean" },
        },
        required: ["question"],
        additionalProperties: false,
      },
      read_only: false,
      execute: async (args, { call }) => {
        const parsed = questionArgs.parse(args);
        if (this.stopped || this.question) {
          return {
            content: [
              { type: "text", text: "Assignment no longer accepts questions" },
            ],
            is_error: true,
          };
        }
        const question = {
          id: crypto.randomUUID(),
          text: parsed.question,
          ...(parsed.options && { options: parsed.options }),
          ...(parsed.multiple !== undefined && { multiple: parsed.multiple }),
        };
        this.question = question;
        try {
          await o.emit({
            type: "question",
            jobId: o.jobId,
            assignmentId: assignment.assignmentId,
            question,
          });
        } catch (error) {
          eventFailure = { cause: error };
          throw error;
        } finally {
          queueMicrotask(() => {
            void this.session?.abort(call.operation_id).catch(() => {});
          });
        }
        if (this.stopped) {
          return {
            content: [{ type: "text", text: "Stopped" }],
            is_error: true,
          };
        }
        return {
          content: [
            { type: "text", text: "Question saved. End your turn now." },
          ],
        };
      },
    };
    try {
      release = o.workspace.keepAwake(o.workspaceId);
      if (!this.session) {
        this.session = await AxonConversationSession.open({
          conversationId: o.jobId,
          agentId: o.workspaceId,
          storageDir: o.storageDir,
          cwd: o.cwd,
          backend: o.backend,
          axonBin: o.axonBin,
          resume: o.kind === "coding" ? o.resume : undefined,
          env: {
            HOME: o.storageDir,
            AXON_HOME: o.storageDir,
            ...(o.kind === "desktop" && {
              TMPDIR: o.storageDir,
              TMP: o.storageDir,
              TEMP: o.storageDir,
              XDG_RUNTIME_DIR: o.storageDir,
              XDG_CACHE_HOME: o.storageDir,
              XDG_CONFIG_HOME: o.storageDir,
              XDG_STATE_HOME: o.storageDir,
              XDG_DATA_HOME: o.storageDir,
            }),
          },
          host: {
            system:
              "You execute Station jobs. Work only in the provided guest or protected desktop. Never use host files or tools. Report results clearly. After ask_owner, end the turn immediately.",
            sections: [
              { name: "assignment_context", text: assignment.context },
            ],
          },
          guest: o.kind === "coding" ? o.guest : undefined,
          coding: o.kind === "coding",
          workspaces: o.workspace,
          builtins:
            o.kind === "coding"
              ? ["codemode", "context_recall", "read", "write", "edit", "bash"]
              : ["codemode", "context_recall"],
          clientTools: [ask, ...desktopTools],
          mcpServers: o.mcp?.servers,
          trustedMcpUrls: o.mcp?.trustedUrls,
          autoContinue: false,
        });
        if (o.kind === "coding") {
          await o.emit({
            type: "session",
            jobId: o.jobId,
            assignmentId: assignment.assignmentId,
            sessionId: this.session.sessionId,
            interrupted: this.session.initialState.interrupted,
          });
        }
        if (this.session.initialState.interrupted) {
          await o.emit({
            type: "interrupted",
            jobId: o.jobId,
            assignmentId: assignment.assignmentId,
            detail:
              "Previous operation interrupted; its effects are uncertain and were not replayed.",
          });
        }
      } else {
        if (o.kind === "desktop") {
          throw new Error("Desktop native sessions are assignment-local");
        }
        await this.session.setTools({ tools: [ask] });
      }
      const session = this.session;
      await session.setSections([
        { name: "assignment_context", text: assignment.context },
      ]);
      if (this.stopped) {
        return { status: "stopped", sessionId: session.sessionId };
      }
      unsubscribe = session.onNotification((notification) => {
        if (
          notification.type === "event" &&
          notification.source === "root" &&
          notification.kind === "assistant"
        ) {
          reportText =
            notification.data.message?.blocks
              .flatMap((block) => (block.type === "text" ? [block.text] : []))
              .join("\n") ?? "";
        }
      });
      const result = await session.prompt({
        text: assignment.task,
        key: assignment.assignmentId,
      });
      if (!("operation_id" in result)) {
        throw new Error(
          "Duplicate assignment: reconcile persisted history rather than replaying",
        );
      }
      this.operationId = result.operation_id;
      if (this.stopped) {
        await session.abort(result.operation_id);
      }
      const finished = await session.waitForOperationFinished(
        result.operation_id,
        24 * 60 * 60 * 1000,
      );
      await session.waitForPendingSyncs();
      if (eventFailure) {
        throw eventFailure.cause;
      }
      const state = await session.state();
      if (o.kind === "coding") {
        const page = await session.historyPage({ max_bytes: 256 * 1024 });
        await o.emit({
          type: "history",
          jobId: o.jobId,
          assignmentId: assignment.assignmentId,
          page,
        });
      }
      await o.emit({
        type: "usage",
        jobId: o.jobId,
        assignmentId: assignment.assignmentId,
        model: state.model,
        usage: state.usage,
      });
      if (this.stopped) {
        return { status: "stopped", sessionId: session.sessionId };
      }
      if (this.question) {
        return { status: "question", sessionId: session.sessionId };
      }
      if (finished.outcome !== "completed") {
        return {
          status: "failed",
          sessionId: session.sessionId,
          detail: finished.error?.message ?? finished.outcome,
        };
      }
      await o.emit({
        type: "report",
        jobId: o.jobId,
        assignmentId: assignment.assignmentId,
        text: reportText,
      });
      return { status: "completed", sessionId: session.sessionId };
    } finally {
      unsubscribe();
      this.operationId = undefined;
      this.running = false;
      try {
        release();
      } finally {
        markIdle();
      }
    }
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.question = undefined;
    if (this.operationId) {
      await this.session?.abort(this.operationId);
    }
  }
  async close(): Promise<void> {
    this.closing = true;
    await this.stop();
    await this.idle;
    await this.session?.close();
  }
}
