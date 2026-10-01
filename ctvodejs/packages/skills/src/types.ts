export type SkillScope = "repo" | "system" | "user";

export interface SkillManifest {
    name: string;
    description: string;
    license?: string;
    compatibility?: string;
    metadata?: Record<string, unknown>;
    allowed_tools?: string;
}

export interface SkillRoot {
    path: string;
    scope: SkillScope;
    /** Larger values replace duplicate names from lower-precedence roots. */
    precedence: number;
}

export interface FileIdentity {
    device: number;
    inode: number;
    birthtime_ms: number;
}

export interface DiscoveredSkill {
    manifest: SkillManifest;
    root_path: string;
    skill_path: string;
    manifest_path: string;
    directory_identity: FileIdentity;
    scope: SkillScope;
    precedence: number;
}

export interface LoadedSkill extends DiscoveredSkill {
    instructions: string;
}

export type SkillResourceKind = "asset" | "reference" | "script";

export interface SkillResource {
    /** POSIX-style path relative to the skill directory. */
    resource_path: string;
    kind: SkillResourceKind;
    size_bytes: number;
}

export type LoadedSkillResource =
    | (SkillResource & { encoding: "utf8"; content: string })
    | (SkillResource & { encoding: "binary" });

export type SkillDiagnosticCode =
    | "duplicate_name"
    | "invalid_manifest"
    | "io_error"
    | "unsafe_path";

export interface SkillDiagnostic {
    code: SkillDiagnosticCode;
    path: string;
    message: string;
}

export interface SkillDiscoveryResult {
    skills: DiscoveredSkill[];
    diagnostics: SkillDiagnostic[];
}
