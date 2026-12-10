import type { Context } from "./types";
export type ControlState = {
  holder: "bot" | "owner";
  changes: number;
  updatedAt: string;
};
export class DesktopControl {
  private state: ControlState;
  private listeners = new Set<(state: ControlState) => void>();
  constructor(
    private readonly persist: (state: ControlState) => void,
    initial?: ControlState,
  ) {
    this.state = initial ?? {
      holder: "bot",
      changes: 0,
      updatedAt: new Date(0).toISOString(),
    };
  }
  get() {
    return { ...this.state };
  }
  set(holder: ControlState["holder"]) {
    if (holder !== "bot" && holder !== "owner") {
      throw new Error("Invalid control holder");
    }
    if (holder === this.state.holder) {
      return this.get();
    }
    const next = {
      holder,
      changes: this.state.changes + 1,
      updatedAt: new Date().toISOString(),
    };
    this.persist(next);
    this.state = next;
    for (const listener of this.listeners) {
      try {
        listener(this.get());
      } catch {}
    }
    return this.get();
  }
  subscribe(listener: (state: ControlState) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  async untilBot(context: Context): Promise<ControlState> {
    context.abortSignal?.throwIfAborted();
    if (this.state.holder === "bot") {
      return this.get();
    }
    return new Promise((resolve, reject) => {
      const stop = this.subscribe((state) => {
        if (state.holder === "bot") {
          cleanup();
          resolve(state);
        }
      });
      const abort = () => {
        cleanup();
        reject(context.abortSignal?.reason);
      };
      const cleanup = () => {
        stop();
        context.abortSignal?.removeEventListener("abort", abort);
      };
      context.abortSignal?.addEventListener("abort", abort, { once: true });
      if (context.abortSignal?.aborted) {
        abort();
      }
    });
  }
}
