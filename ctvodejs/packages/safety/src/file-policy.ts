import type { PolicyDecision } from "./policy.js";

export interface FileWriteSpec {
    after_bytes: number;
    after_sha256: string;
    before_bytes: number;
    before_sha256: string | null;
    kind: "create" | "replace";
    path: string;
}

export interface FileWritePolicy {
    evaluate(write: FileWriteSpec): PolicyDecision;
}

export class DefaultFileWritePolicy implements FileWritePolicy {
    evaluate(write: FileWriteSpec): PolicyDecision {
        return {
            outcome: "needs_approval",
            reason: `${write.kind === "create" ? "creating" : "replacing"} ${write.path} requires explicit approval`,
            risk: "filesystem",
        };
    }
}
