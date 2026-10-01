import path from "node:path";

export interface CommandSpec {
    program: string;
    args: readonly string[];
    cwd: string;
}

export type PolicyOutcome = "allow" | "needs_approval" | "forbidden";

export type RiskCategory =
    | "none"
    | "unknown"
    | "shell"
    | "filesystem"
    | "destructive"
    | "privilege"
    | "disk"
    | "registry"
    | "git_history";

export interface PolicyDecision {
    outcome: PolicyOutcome;
    reason: string;
    risk: RiskCategory;
}

export interface CommandPolicy {
    evaluate(command: CommandSpec): PolicyDecision;
}

const safe_programs = new Set([
    "cat",
    "echo",
    "findstr",
    "get-childitem",
    "git",
    "ls",
    "pwd",
    "rg",
    "sort",
    "type",
    "where",
]);

const safe_git_subcommands = new Set(["diff", "log", "show", "status"]);
const shell_programs = new Set([
    "bash",
    "cmd",
    "cmd.exe",
    "pwsh",
    "powershell",
    "powershell.exe",
    "sh",
    "zsh",
]);

const forbidden_patterns: ReadonlyArray<{
    pattern: RegExp;
    risk: RiskCategory;
    reason: string;
}> = [
    {
        pattern:
            /(?:^|[;&|]\s*)(?:rm\s+[^;&|]*-[^;&|]*r[^;&|]*f|rm\s+[^;&|]*-[^;&|]*f[^;&|]*r)(?:\s|$)/i,
        risk: "destructive",
        reason: "recursive forced deletion is forbidden",
    },
    {
        pattern: /\bremove-item\b[^;&|]*(?:-recurse[^;&|]*-force|-force[^;&|]*-recurse)/i,
        risk: "destructive",
        reason: "recursive forced deletion is forbidden",
    },
    {
        pattern: /\b(?:mkfs(?:\.[a-z0-9]+)?|diskpart|format(?:\.com)?)\b/i,
        risk: "disk",
        reason: "disk formatting or partitioning is forbidden",
    },
    {
        pattern: /\bdd\b[^;&|]*\bof=(?:\\\\\.\\physicaldrive|\/dev\/(?:sd|nvme|hd|vd))/i,
        risk: "disk",
        reason: "raw writes to a physical disk are forbidden",
    },
    {
        pattern:
            /\breg(?:\.exe)?\s+(?:add|delete)\b[^;&|]*\\(?:run|runonce|services|drivers)(?:\\|\s|$)/i,
        risk: "registry",
        reason: "modifying persistence or service registry keys is forbidden",
    },
    {
        pattern: /\b(?:shutdown|reboot|restart-computer|stop-computer)\b/i,
        risk: "destructive",
        reason: "host shutdown or restart is forbidden",
    },
];

const approval_patterns: ReadonlyArray<{
    pattern: RegExp;
    risk: RiskCategory;
    reason: string;
}> = [
    {
        pattern: /\b(?:sudo|doas|runas)(?:\.exe)?\b/i,
        risk: "privilege",
        reason: "privilege elevation requires explicit approval",
    },
    {
        pattern: /\bgit\b[^;&|]*\breset\b[^;&|]*--hard\b/i,
        risk: "git_history",
        reason: "discarding Git worktree changes requires explicit approval",
    },
    {
        pattern: /\bgit\b[^;&|]*\bclean\b[^;&|]*(?:--force|-\w*f\w*)\b/i,
        risk: "git_history",
        reason: "deleting untracked Git files requires explicit approval",
    },
    {
        pattern:
            /\bgit\b[^;&|]*\bpush\b[^;&|]*(?:--force(?:-with-lease|-if-includes)?|-\w*f\w*|--delete)\b/i,
        risk: "git_history",
        reason: "rewriting or deleting remote Git refs requires explicit approval",
    },
];

function programName(program: string): string {
    return path.basename(program).toLowerCase();
}

function commandText(command: CommandSpec): string {
    return [programName(command.program), ...command.args].join(" ");
}

function firstPatternDecision(text: string): PolicyDecision | undefined {
    for (const candidate of forbidden_patterns) {
        if (candidate.pattern.test(text)) {
            return { outcome: "forbidden", reason: candidate.reason, risk: candidate.risk };
        }
    }
    for (const candidate of approval_patterns) {
        if (candidate.pattern.test(text)) {
            return { outcome: "needs_approval", reason: candidate.reason, risk: candidate.risk };
        }
    }
    return undefined;
}

function shellScript(command: CommandSpec): string | undefined {
    const name = programName(command.program);
    if (!shell_programs.has(name)) {
        return undefined;
    }

    const flagIndex = command.args.findIndex((arg) =>
        ["-c", "-lc", "-ilc", "/c", "-command", "-encodedcommand"].includes(arg.toLowerCase()),
    );
    if (flagIndex < 0) {
        return "";
    }
    if (command.args[flagIndex]?.toLowerCase() === "-encodedcommand") {
        return "__encoded_command__";
    }
    return command.args.slice(flagIndex + 1).join(" ");
}

export class DefaultCommandPolicy implements CommandPolicy {
    evaluate(command: CommandSpec): PolicyDecision {
        if (command.program.trim() === "") {
            return { outcome: "forbidden", reason: "program must not be empty", risk: "unknown" };
        }

        const directDecision = firstPatternDecision(commandText(command));
        if (directDecision !== undefined) {
            return directDecision;
        }

        const script = shellScript(command);
        if (script !== undefined) {
            if (script === "__encoded_command__") {
                return {
                    outcome: "forbidden",
                    reason: "encoded shell commands cannot be reviewed safely",
                    risk: "shell",
                };
            }
            const nestedDecision = firstPatternDecision(script);
            if (nestedDecision !== undefined) {
                return nestedDecision;
            }
            return {
                outcome: "needs_approval",
                reason: "shell interpreter commands require explicit approval",
                risk: "shell",
            };
        }

        const name = programName(command.program);
        if (name === "git") {
            const subcommand = command.args.find((arg) => !arg.startsWith("-"));
            if (subcommand !== undefined && safe_git_subcommands.has(subcommand.toLowerCase())) {
                return { outcome: "allow", reason: `git ${subcommand} is read-only`, risk: "none" };
            }
            return {
                outcome: "needs_approval",
                reason: "this Git operation may mutate local or remote state",
                risk: "git_history",
            };
        }

        if (safe_programs.has(name)) {
            return {
                outcome: "allow",
                reason: `${name} is in the reviewed command allowlist`,
                risk: "none",
            };
        }

        return {
            outcome: "needs_approval",
            reason: `${name} is not in the reviewed command allowlist`,
            risk: "unknown",
        };
    }
}
