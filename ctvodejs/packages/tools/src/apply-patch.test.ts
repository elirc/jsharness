import { describe, expect, it } from "vitest";

import { parsePatch, patchSourceFromArguments, renderUpdatedContent } from "./apply-patch.js";

describe("VT patch parsing", () => {
    it("parses add, delete, update, move, anchors, and CRLF", () => {
        const source = [
            "*** Begin Patch",
            "*** Add File: src/new.txt",
            "+new",
            "*** Delete File: src/old.txt",
            "*** Update File: src/a.txt",
            "*** Move to: src/b.txt",
            "@@ function hello() @@",
            "-old",
            "+new",
            "*** End Patch",
        ].join("\r\n");

        expect(parsePatch(source)).toEqual([
            { type: "add", path: "src/new.txt", content: "new\n", line: 2 },
            { type: "delete", path: "src/old.txt", line: 4 },
            {
                type: "update",
                path: "src/a.txt",
                move_to: "src/b.txt",
                line: 5,
                hunks: [
                    {
                        anchor: "function hello()",
                        end_of_file: false,
                        line: 7,
                        lines: [
                            { kind: "removal", text: "old" },
                            { kind: "addition", text: "new" },
                        ],
                    },
                ],
            },
        ]);
    });

    it("selects the VT-shaped alias and decodes strict base64", () => {
        const patch = "*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch";
        expect(patchSourceFromArguments({ input: "raw", patch })).toBe(patch);
        expect(
            patchSourceFromArguments({ input: `base64:${Buffer.from(patch).toString("base64")}` }),
        ).toBe(patch);
        expect(() => patchSourceFromArguments({ patch: "base64:not base64" })).toThrow("malformed");
    });

    it("represents an add operation with no plus lines as an empty file", () => {
        expect(parsePatch("*** Begin Patch\n*** Add File: empty.txt\n*** End Patch")).toEqual([
            { type: "add", path: "empty.txt", content: "", line: 2 },
        ]);
    });

    it("rejects unified diffs and reports malformed hunk line numbers", () => {
        expect(() => parsePatch("--- a/a.txt\n+++ b/a.txt\n-old\n+new")).toThrow(
            "standard unified diff",
        );
        expect(() =>
            parsePatch("*** Begin Patch\n*** Update File: a.txt\n@@\nwat\n*** End Patch"),
        ).toThrow("line 3");
    });
});

describe("patch rendering", () => {
    it("updates exact uniquely identified context and preserves CRLF", () => {
        const [operation] = parsePatch(
            "*** Begin Patch\n*** Update File: a.txt\n@@ function hello\n function hello() {\n-    return 'old';\n+    return 'new';\n }\n*** End Patch",
        );
        if (operation?.type !== "update") {
            throw new Error("expected update");
        }
        expect(
            renderUpdatedContent(
                "header\r\nfunction hello() {\r\n    return 'old';\r\n}\r\n",
                operation.hunks,
                "a.txt",
            ),
        ).toBe("header\r\nfunction hello() {\r\n    return 'new';\r\n}\r\n");
    });

    it("rejects missing and ambiguous context", () => {
        const [operation] = parsePatch(
            "*** Begin Patch\n*** Update File: a.txt\n@@\n-same\n+changed\n*** End Patch",
        );
        if (operation?.type !== "update") {
            throw new Error("expected update");
        }
        expect(() => renderUpdatedContent("other\n", operation.hunks, "a.txt")).toThrow(
            "not found",
        );
        expect(() => renderUpdatedContent("same\nsame\n", operation.hunks, "a.txt")).toThrow(
            "ambiguous",
        );
    });
});
