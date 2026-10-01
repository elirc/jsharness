import type {
    CommandExecutor,
    CommandInvocation,
    CommandOutput,
    ExecutionOptions,
} from "./types.js";

export class ScriptedCommandExecutor implements CommandExecutor {
    readonly invocations: CommandInvocation[] = [];

    constructor(private readonly outputs: readonly CommandOutput[]) {}

    async execute(
        invocation: CommandInvocation,
        _options: ExecutionOptions = {},
    ): Promise<CommandOutput> {
        this.invocations.push(invocation);
        const output = this.outputs[this.invocations.length - 1];
        if (output === undefined) {
            throw new Error("scripted command executor has no output for this invocation");
        }
        return output;
    }
}
