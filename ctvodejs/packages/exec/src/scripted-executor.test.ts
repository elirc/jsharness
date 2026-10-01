import { describe, expect, it } from "vitest";

import { ScriptedCommandExecutor } from "./scripted-executor.js";

describe("ScriptedCommandExecutor", () => {
    it("returns deterministic outputs and records invocations", async () => {
        const output = {
            stdout: "ok",
            stderr: "",
            exit_code: 0,
            signal: null,
            duration_ms: 1,
            timed_out: false,
            cancelled: false,
            truncated: false,
            dry_run: false,
        } as const;
        const executor = new ScriptedCommandExecutor([output]);
        const invocation = { program: "git", args: ["status"], cwd: "." };

        await expect(executor.execute(invocation)).resolves.toBe(output);
        expect(executor.invocations).toEqual([invocation]);
    });
});
