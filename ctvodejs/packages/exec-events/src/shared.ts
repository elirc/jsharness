import { z } from "zod";

/** Rust `u64`/`usize` values that JavaScript can represent without precision loss. */
export const counterSchema = z.number().int().nonnegative().safe();

/** Rust `u32` values. */
export const u32Schema = z.number().int().min(0).max(4_294_967_295);

/** Rust `i32` values. */
export const i32Schema = z.number().int().min(-2_147_483_648).max(2_147_483_647);

/** Any value that can cross a JSON boundary. */
export const jsonValueSchema = z.json();

export function forwardCompatibleEnum<const Values extends readonly [string, ...string[]]>(
    values: Values,
) {
    const knownValues: ReadonlySet<string> = new Set(values);
    return z.preprocess(
        (value) => (typeof value === "string" && !knownValues.has(value) ? "unknown" : value),
        z.enum(values),
    );
}
