# Local Agent Skills

`@ctvodejs/skills` implements metadata discovery, validation, deterministic
precedence, safe prompt advertisement, explicit instruction loading, and
bounded access to activated-skill resources. The format follows the official
[Agent Skills specification](https://agentskills.io/specification).

## Progressive-disclosure boundary

Discovery and activation are intentionally different operations:

| Operation | Reads | Returns | Context impact |
| --- | --- | --- | --- |
| `discoverSkills` | At most 64 KiB from each direct-child `SKILL.md` | Validated name, description, paths, and optional frontmatter | Advertise metadata only |
| `renderSkillCatalog` | Already-discovered metadata | Escaped names, descriptions, and scopes | Let the model select without exposing paths or bodies |
| `read_skill` | One exact discovered name | The selected Markdown instructions | Activate only the selected skill in the tool continuation |
| `loadSkill` | The selected `SKILL.md` | Metadata plus Markdown instructions | Admit one skill's instructions |
| `list_skill_resources` | Metadata below an activated skill's `references/`, `scripts/`, and `assets/` | Stable relative path, kind, and byte size | Select a resource without loading its body |
| `read_skill_resource` | One listed path in an activated skill | Bounded UTF-8 content, or metadata for binary data | Admit only the selected text resource |
| `run_skill_script` | One UTF-8 `scripts/...` resource from an activated skill | Bounded command output after policy and approval | Execute only when the host explicitly enables the tool |

Discovery does not traverse scripts, references, assets, nested directories,
symbolic links, or junctions. One malformed skill becomes a path-specific
diagnostic; its valid siblings remain available. Missing roots are treated as
empty so a repository does not need to create `.agents/skills`.

Callers provide roots with an explicit scope and numeric precedence. Higher
precedence replaces a duplicate skill name from a lower-precedence root. Equal
precedence is deterministic: the lexically earlier root wins and the other path
is reported as a duplicate.

Discovery records a filesystem identity for each skill directory. Activation,
inventory, and resource reads recheck that identity, root containment, and every
path component. A directory replaced after discovery or any symbolic link or
junction fails closed rather than silently changing which files a catalog name
can reach.

## Resource limits and trust

Resource inventory is recursive only below the three standard resource roots.
It returns at most 256 regular files by default, sorted by POSIX-style relative
path. It does not read their bodies. A resource read accepts only a listed-shape
relative path such as `references/checklist.md`; absolute paths, backslashes,
empty segments, `.` and `..` are rejected before filesystem access.

One read is limited to 256 KiB by default. Valid UTF-8 text may enter the tool
continuation. Data containing NUL bytes or invalid UTF-8 is reported as binary
metadata and its bytes are not placed in model context. These limits are
caller-configurable through `createSkillToolSet`, but must remain finite.

`scripts/` files are readable as skill guidance, not executable merely because
they belong to a skill. `run_skill_script` is omitted unless the host supplies
an executor, policy, and approval resolver. It maps reviewed file extensions to
explicit interpreter argv, fixes cwd to the skill directory, and never invokes
a shell.

Before requesting approval, the tool admits only a contained UTF-8 script and
records its SHA-256 content identity. Even when the command policy would
normally allow the interpreter, skill-owned code is upgraded to
`needs_approval`. After approval and immediately before dispatch, the tool
reopens the resource through the bounded reader and rejects changed content.
Denial, cancellation, timeout, output truncation, command events, and
permission events reuse the existing execution contract.

## CLI metadata check

```powershell
pnpm --filter ctvodejs start -- skills-list
pnpm --filter ctvodejs start -- skills-list C:\path\to\skills
```

The default root is `.agents/skills` beneath the current directory. Each valid
skill is emitted as one JSON line containing its name, description, scope, and
directory path. Instruction bodies are never printed. Invalid manifests go to
stderr and make the command exit nonzero.

## Agent activation demo

```powershell
pnpm --filter ctvodejs start -- agent-skill-demo
```

The offline demo exercises the complete progressive-disclosure path:

1. Discover and validate metadata without loading instruction bodies.
2. Escape and advertise only name, description, and scope in the system prompt.
3. Let the scripted model select the exact advertised name through `read_skill`.
4. Revalidate filesystem containment, load that body, and return it as a linked
   tool result for the next model request.
5. List resource metadata only after activation through
   `list_skill_resources`.
6. Read one selected UTF-8 reference through `read_skill_resource`, then let the
   model continue with that reference.
7. Propose one UTF-8 script through `run_skill_script`, approve its exact
   interpreter argv, execute it without a shell, and continue with bounded
   stdout.

Descriptions are untrusted selection hints. Prompt delimiters and XML escaping
keep description text from creating new catalog structure, while an explicit
warning tells the model never to treat metadata as instructions. `read_skill`
accepts an enum of discovered names rather than a path, so callers cannot use it
as an arbitrary file reader. Unknown names, stale filesystem entries, and
cancellation are returned through the existing structured tool outcomes.

This advertise -> select -> activate -> list -> read trace is also a useful
review heuristic: if an instruction or resource body appears before its tool
call, progressive disclosure has been broken.

## Review checklist

When extending this package, identify every filesystem read:

- Does discovery still read only direct `SKILL.md` metadata?
- Is a full-body or resource read gated by an explicit activation request?
- Can a symlink, junction, or changed file escape its declared root?
- Can a resource be reached before the corresponding `read_skill` succeeds?
- Can binary or oversized content enter the model continuation?
- Can a policy allowlist bypass consent for skill-owned code?
- Is the script content revalidated after approval rather than only before it?
- Are model arguments kept as argv entries instead of interpolated into a shell string?
- Does one invalid or duplicate skill leave deterministic results for others?

Automatic matching, installation, and persistent permission grants remain
separate migration slices.
