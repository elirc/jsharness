import { describe, expect, it } from "vitest";

import { DefaultFileWritePolicy } from "./file-policy.js";

describe("DefaultFileWritePolicy", () => {
    it("requires explicit approval for creates and replacements", () => {
        const policy = new DefaultFileWritePolicy();
        const base = {
            path: "src/example.ts",
            before_bytes: 0,
            after_bytes: 4,
            before_sha256: null,
            after_sha256: "after",
        };

        expect(policy.evaluate({ ...base, kind: "create" })).toMatchObject({
            outcome: "needs_approval",
            risk: "filesystem",
        });
        expect(
            policy.evaluate({ ...base, kind: "replace", before_sha256: "before" }),
        ).toMatchObject({ outcome: "needs_approval", risk: "filesystem" });
    });
});
