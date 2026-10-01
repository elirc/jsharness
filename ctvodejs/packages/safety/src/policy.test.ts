import { describe, expect, it } from "vitest";

import { DefaultCommandPolicy, type CommandSpec } from "./policy.js";

const policy = new DefaultCommandPolicy();

function command(program: string, ...args: string[]): CommandSpec {
    return { program, args, cwd: "." };
}

describe("DefaultCommandPolicy", () => {
    it("allows reviewed read-only commands", () => {
        expect(policy.evaluate(command("git", "status", "--short"))).toMatchObject({
            outcome: "allow",
            risk: "none",
        });
        expect(policy.evaluate(command("rg", "TODO", "src"))).toMatchObject({ outcome: "allow" });
    });

    it("requires approval for unknown, privileged, and history-changing commands", () => {
        expect(policy.evaluate(command("custom-tool", "run"))).toMatchObject({
            outcome: "needs_approval",
            risk: "unknown",
        });
        expect(policy.evaluate(command("sudo", "apt", "update"))).toMatchObject({
            outcome: "needs_approval",
            risk: "privilege",
        });
        expect(policy.evaluate(command("git", "reset", "--hard", "HEAD~1"))).toMatchObject({
            outcome: "needs_approval",
            risk: "git_history",
        });
        expect(policy.evaluate(command("git", "push", "--force-with-lease"))).toMatchObject({
            outcome: "needs_approval",
            risk: "git_history",
        });
    });

    it("forbids destructive Unix and Windows operations", () => {
        expect(policy.evaluate(command("rm", "-rf", "build"))).toMatchObject({
            outcome: "forbidden",
            risk: "destructive",
        });
        expect(
            policy.evaluate(command("powershell", "-Command", "Remove-Item cache -Recurse -Force")),
        ).toMatchObject({ outcome: "forbidden" });
        expect(
            policy.evaluate(
                command(
                    "reg.exe",
                    "delete",
                    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
                ),
            ),
        ).toMatchObject({
            outcome: "forbidden",
            risk: "registry",
        });
        expect(policy.evaluate(command("dd", "if=/dev/zero", "of=/dev/sda"))).toMatchObject({
            outcome: "forbidden",
            risk: "disk",
        });
    });

    it("inspects nested shell text and never auto-allows an interpreter", () => {
        expect(policy.evaluate(command("bash", "-lc", "git status"))).toMatchObject({
            outcome: "needs_approval",
            risk: "shell",
        });
        expect(policy.evaluate(command("cmd.exe", "/c", "rm -rf cache"))).toMatchObject({
            outcome: "forbidden",
        });
        expect(policy.evaluate(command("pwsh", "-EncodedCommand", "AAAA"))).toMatchObject({
            outcome: "forbidden",
            risk: "shell",
        });
    });
});
