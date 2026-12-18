import { createEngine, type EngineOptions, type ExecuteOutcome, type Workflow } from "./engine.js";
import { openVM, type QuickWorkflow } from "./quickjs.js";
import type { Store } from "./store.js";

export * from "./engine.js";

export interface ExecutionOptions<Env> extends Omit<EngineOptions<Env>, "workflow" | "store"> {
  workflow: Workflow<Env> | QuickWorkflow;
  store: Store;
}

// One-shot callers simulate eviction between turns.
export async function executeUntilBlocked<Env>(opts: ExecutionOptions<Env>): Promise<ExecuteOutcome> {
  const execution = createExecution(opts);
  try {
    const outcome = await execution.executeUntilBlocked();
    if (outcome.kind === "blocked") opts.store.saveSnapshot(await execution.snapshot());
    return outcome;
  } finally {
    execution.dispose();
  }
}

export function createExecution<Env>(opts: ExecutionOptions<Env>) {
  const { workflow } = opts;
  let native = typeof workflow === "function" ? createEngine({ ...opts, workflow }) : undefined;
  let vm: Awaited<ReturnType<typeof openVM>> | undefined;
  let phase: "ready" | "running" | "blocked" | "finished" | "disposed" = "ready";

  return {
    async executeUntilBlocked(): Promise<ExecuteOutcome> {
      if (phase !== "ready" && phase !== "blocked") throw new Error(`Cannot execute while ${phase}`);
      phase = "running";
      try {
        if (typeof workflow !== "function") vm ??= await openVM({ ...opts, workflow });
        const outcome = await (vm ?? native!).executeUntilBlocked();
        phase = outcome.kind === "blocked" ? "blocked" : "finished";
        return outcome;
      } catch (error) {
        phase = "finished";
        throw error;
      }
    },
    snapshot() {
      if (phase !== "blocked") throw new Error("Only blocked executions can be snapshotted");
      return vm?.snapshot();
    },
    dispose() {
      if (phase === "running") throw new Error("Cannot dispose a running execution");
      vm?.dispose();
      native = undefined;
      vm = undefined;
      phase = "disposed";
    },
  };
}
