# ADR-001: Tool Permission Grant Mechanism

## Status

Accepted

## Context

Harry (the AI coding agent) can perform filesystem operations via tools (`readFiles`, `findFile`, `searchInFiles`, `writeToFile`, `replaceContent`, etc.). Currently, there is no permission gating: tools execute unconditionally. A denial mechanism is *scaffolded* in `GuardrailConfigManager` — a `directoryPermissions` array (`{ dir, access }`) and a tri-state `checkPermission()` returning `allow`/`deny`/`neutral` — but **nothing invokes it**: `dispatchTool` runs every tool unconditionally and no tool reads `ctx.guardrails`. The enforcement path is therefore greenfield. The existing scaffold also lacks:

- A default-deny posture
- Session-level tracking of user decisions
- Turn-level notification when a denial occurs (the LLM must know *why* a tool call returned an error)
- Global vs. session/project precedence
- First-run onboarding (ask user to allow/deny on initial session launch)
- A clear, tool-specific permission model that can scale to all action types (create/read/update/delete)

## Decision

### Permission Levels

Each rule — whether a group rule (`${actionType}:${normalizedPrefix}`) or a fine-grained tool rule (`${toolName}:${pattern}`) — has an explicit permission state, or is absent. Absence means **ask** — the user is prompted (see [Mid-Session Permission Prompts](#mid-session-permission-prompts)), falling back to **deny** when running non-interactively. `never` is not a settable state — it is the absence of any entry.

| Level | Meaning |
|---|---|
| `denied` | Explicitly denied (project-scoped, persisted) |
| `deny-session` | Explicitly denied for the current session only (not persisted) |
| `allow-once` | Granted for a single tool call only — revoked immediately after the call completes |
| `allow-session` | Granted for the current session only (not persisted) |
| `always` | Persistently allowed (stored in config) |

### Permission Scopes

Permissions exist at three scopes:

1. **Global** (`~/.h/config.json`): System-wide policy. A global `denied` always blocks (deny-overrides). A global `always` is the highest-precedence *allow* — but it is still overridden by a `denied`/`deny-session` at **any** scope (project or session).
2. **Project** (`.h/config.json` in the project root): The first-run prompt writes here. This persists across all sessions in the same folder. The user answers once per project.
3. **Session** (in-memory during a session): Mid-session decisions (e.g., re-allowing a denied path via UI) are stored here. Cleared on `/reset`.

**Resolution rule (deny-overrides):** Collect every matching rule across all scopes (both fine-grained and group). The outcome is determined in this order:

1. **Deny wins.** If *any* matching rule is a deny (`denied` or `deny-session`) — at any scope, fine-grained or group — the result is **deny**. An explicit deny can never be overridden by an allow at any other scope or tier. A deny is sacred; this is the core security property.
2. **Then allow.** If no deny matches but at least one allow matches (`always`, `allow-session`, `allow-once`), the result is **allow**. Allow-vs-allow never conflicts; scope ordering global > project > session only decides *which* allow entry is consumed (relevant to `allow-once` revocation).
3. **Otherwise ask.** If neither a deny nor an allow matches, the result is **ask** — prompt the user (deny if non-interactive).

`allow-once` is always session-scoped and is revoked by the dispatcher immediately after the tool call returns.

Concretely: a project-level `denied` blocks even when a global `always` is present; a session-level `deny-session` blocks even when a project `always` is present. A global `always` is effective only when no deny matches anywhere.

> **Consequence — no allow-carve-outs out of a deny.** Because deny is absolute, you cannot express "deny all writes, *except* `src/**`" by combining a coarse deny with a narrow allow — the deny wins. Express such policies as **allowlists** instead: leave the coarse default absent (→ ask) and add explicit `always` allows for the permitted paths. See [Example 5](#concrete-examples).

| Outcome | Condition |
|---|---|
| **deny** | any matching `denied` / `deny-session`, at any scope or tier |
| **allow** | no deny matches **and** at least one matching `always` / `allow-session` / `allow-once` |
| **ask** | no matching rule (absent) — prompt the user; deny if non-interactive |

**The current implementation cannot express this and must be replaced.** Today `directoryPermissions` is a flat array, `_deepMerge` replaces arrays wholesale (so a project array *masks* the global one — the inverse of the intended scope behavior), and `checkPermission` returns the first prefix match in array order with no scope or deny-overrides awareness. The new `PermissionChecker` supersedes this resolution entirely.

### Directory Prefix Matching

Permissions are matched by **directory prefix**. A permission on `/home/user/project` applies to all paths under that directory (e.g., `/home/user/project/src/file.ts`).

Both the candidate path and the stored prefix are resolved to canonical form with `fs.realpath()` before comparison, so a symlink at `/home/user/project/link → /etc/secret` resolves to `/etc/secret/...` and correctly *fails* the prefix check.

`GuardrailConfigManager` **already does this**: `checkPermission()` runs `normalizeDir()` (which calls `fs.realpathSync`) on the candidate path, `setPermission()` normalizes prefixes at write time, and the comparison is:
```typescript
normalized.startsWith(perm.dir + path.sep)
```

The new checker must **preserve** this realpath-before-match behavior — it does not need to add it, and must not reimplement the comparison in a way that drops it.

### Permission Rule System

Harry uses a **two-level rule system**: fine-grained tool rules and action-type group rules. Both feed the deny-overrides resolution in [Permission Scopes](#permission-scopes) — they are two *kinds* of rule, not ordered precedence tiers (see [Resolution Order](#resolution-order)).

#### Level 1 — Fine-Grained Tool Rules

A fine-grained rule targets a **specific tool** and matches against that tool's **argument** using a pattern appropriate to the tool type:

```
Tool(pattern)
```

The pattern syntax varies by tool class:

| Tool class | Pattern type | Example |
|---|---|---|
| `readFiles`, `writeToFile`, `replaceContent` | Path glob | `writeToFile(src/**)` |
| `Bash` | Command prefix + glob | `Bash(npm run:*)` |
| `fetchUrl` | Domain match | `fetchUrl(github.com)` |
| `searchInFiles`, `findFile`, `getFileTree` | Path glob | `searchInFiles(src/**)` |

Fine-grained rules are stored separately from group rules. They can grant or deny more narrowly than the group default — but, like all rules, a fine-grained `always` never overrides a matching deny (see [Resolution Order](#resolution-order)).

#### Level 2 — Action-Type Group Rules

An action-type group rule covers **all tools in a group** for a **filesystem path prefix**. Permission keys are compound: `${actionType}:${normalizedPrefix}`.

An `always` entry for `read` covers all read tools (`readFiles`, `findFile`, `searchInFiles`, `getFileTree`, `getGitDiff`); an `always` entry for `write` covers all write tools (`writeToFile`, `replaceContent`).

New tools automatically inherit permissions for their action type without config changes. The first-run prompt writes a single `read:${cwd}` group entry rather than one entry per tool. An allowance for `read` does **not** imply an allowance for `write`.

#### Resolution Order

Fine-grained and group rules are both inputs to the deny-overrides resolution above; they are **rule kinds**, not precedence tiers. The combined evaluation is:

```
any matching deny  (fine-grained OR group, any scope) → deny
↓ (no deny)
any matching allow (fine-grained OR group, any scope) → allow
↓ (no match)
absent → ask
```

Fine-grained rules exist so you can target a *specific tool's argument* (a Bash command, a domain) where a directory-keyed group rule cannot match. They do **not** outrank group rules: a `Bash(rm *)` deny and an `execute` group deny both block, and a fine-grained `always` only takes effect when no deny matches anywhere (per deny-overrides). This keeps denials reliable — no allow, at any tier or scope, can override a deny.

#### Concrete Examples

**Example 1 — First-run read grant**

The first-run prompt answers "yes" → writes one group rule to project config:

```json
{ "actionType": "read", "dir": "/home/user/project", "level": "always" }
```

This covers every read tool for every path under `/home/user/project`. No per-tool entries needed. A new read tool added later inherits it automatically.

---

**Example 2 — Allow writes only to generated output**

A mid-session grant via `/permissions`:

```json
{ "tool": "writeToFile", "pattern": "dist/**", "level": "allow-session" }
```

`writeToFile` calls with a path under `dist/` are allowed for this session. `writeToFile` calls anywhere else fall through to the group `write` rule (absent → ask, deny if non-interactive). `replaceContent` is unaffected by this fine-grained rule.

---

**Example 3 — Bash: allow `npm run`, deny `rm`**

Two fine-grained rules coexist:

```json
{ "tool": "Bash", "pattern": "npm run:*", "level": "always" }
{ "tool": "Bash", "pattern": "rm *",      "level": "denied" }
```

`Bash(npm run test)` → matches the first rule → allowed.
`Bash(rm -rf dist)` → matches the second rule → denied, error returned to LLM.
`Bash(git status)` → no fine-grained match, no `execute` group rule → absent → **ask** the user (deny if non-interactive).

The `execute` group default is absent (ask, or deny when non-interactive). Fine-grained `always` entries act as an explicit allowlist for specific commands that skip the prompt.

---

**Example 4 — Web fetches: allow one domain**

```json
{ "tool": "fetchUrl", "pattern": "github.com", "level": "always" }
```

`fetchUrl(https://github.com/anthropics/harry)` → domain matches → allowed.
`fetchUrl(https://pastebin.com/abc)` → no fine-grained match; network tools are excluded from group rules → absent → **ask** (deny if non-interactive).

Domain matching is a label-boundary suffix match on the **parsed** URL host: the pattern matches a host that equals it (`github.com`) or ends with `.` + the pattern (`api.github.com`), but not `notgithub.com` or `github.com.evil.com`. Parsing the URL first means credentials/userinfo tricks (`https://github.com@evil.com`) match on the real host (`evil.com`), not the pattern.

---

**Example 5 — Allowlisting writes (deny is absolute)**

Under deny-overrides you cannot punch an allow-hole in a deny. If global config denies all writes system-wide:

```json
{ "actionType": "write", "dir": "/", "level": "denied" }
```

…then a project-level fine-grained `always` for `src/**` does **not** re-enable writes there — the global `write:/` deny wins everywhere:

```json
{ "tool": "writeToFile", "pattern": "src/**", "level": "always" }
```

A call to `writeToFile(src/app.ts)` → a matching deny exists (`write:/`) → **denied**, even though a fine-grained `always` also matches.

To allow writes only under `src/**`, express it as an **allowlist** — leave the default absent (→ ask) rather than denying it, and add the narrow allows:

```json
{ "tool": "writeToFile",   "pattern": "src/**", "level": "always" }
{ "tool": "replaceContent", "pattern": "src/**", "level": "always" }
```

Now `writeToFile(src/app.ts)` → an allow matches and no deny → **allowed**; `writeToFile(/etc/hosts)` → no matching rule → **ask** (deny if non-interactive). This achieves the same intent without a coarse deny that would otherwise dominate.

#### Network Tool Permissions

`fetchUrl` and `searchWeb` are tagged as `read (network)`. They are **excluded from filesystem group rules** — a `read` group entry keyed on a directory prefix never matches a URL argument. Network tools are controlled exclusively by fine-grained rules — a domain pattern for `fetchUrl` (Example 4) and a query-string glob for `searchWeb`. Neither matches a directory prefix, so group rules never apply. Without an explicit fine-grained allow, network tool calls resolve to **ask** (deny if non-interactive).

### Multi-Path Permission Checking

Not all tools operate on a single path. Some tools (e.g., `readFiles` with multiple paths, `findFile` returning many matches, `searchInFiles` matching across files) need to evaluate permissions **per-path**. The approach:

- **Tools accepting explicit paths** (`readFiles`): Each path in the `paths` array is checked independently. Allowed paths return their content; denied paths return `{ success: false, error: "[Guardrail: user denied read permission for /path]" }`. The tool returns a mixed result — partial success is acceptable.

- **Tools producing implicit paths** (`findFile`, `searchInFiles`): These tools first collect all candidate paths, then filter results to only include entries under permitted directories. Denied entries are omitted from the result but the response includes a count of omitted entries (e.g., `"note": "2 results omitted due to permission restrictions"`). This prevents the LLM from incorrectly inferring that a file does not exist when it is actually inaccessible.

- **Tools with a single entry point** (`writeToFile`, `replaceContent`, `getFileTree`): A single permission check on the target/starting path. All-or-nothing: either the whole operation proceeds or it returns an error.

- **Tools with no filesystem paths** (`runPython`, `fetchUrl`, `searchWeb`): Not gated by group file permission rules. `fetchUrl` and `searchWeb` are gated by fine-grained domain/pattern rules (see [Network Tool Permissions](#network-tool-permissions)). `runPython` is a **known bypass vector** — the LLM can write and execute a Python script that reads or writes paths it would otherwise be denied. The fine-grained rule system can gate `runPython` calls by command pattern (e.g., deny `runPython(*open(*/etc/*)*)`) but this is fragile string matching, not enforcement. Real mitigation requires OS-level sandboxing (e.g., macOS Seatbelt, Linux bubblewrap), which is out of scope for this ADR and tracked as a known open risk. See [Known Risks](#known-risks).

This mixed-result approach is intentional: the LLM learns which paths are accessible and which are not, and can adapt (retry different paths, ask the user to re-allow a specific path, etc.).

### First-Run Prompt

On first launch in a project directory (no project-level permissions set for the current directory), Harry asks the user:

> "Allow read permissions for this folder?" [Y/N]

A **yes** answer writes a single `always` entry for `read` on the current directory to the project scope (`.h/config.json`). This covers all read tools and persists across every session launched within the same project folder.

A **no** answer writes `denied` for `read` on the current directory, also stored at the project scope.

Write and execute action types are not covered by this prompt — they default to **ask** (prompted mid-session via the UI; deny if non-interactive). See [Mid-Session Permission Prompts](#mid-session-permission-prompts).

This is distinct from ephemeral session decisions (e.g., a one-time allow via UI interaction mid-session), which are stored as `allow-session` or `deny-session` in session state and cleared on `/reset`. Note: `/reset` does **not** re-trigger the first-run prompt — project-level entries are unaffected. Use `/permissions` to revisit a first-run decision.

### Mid-Session Permission Prompts

When a tool call resolves to **ask** (no matching allow *and* no matching deny — see the [resolution rule](#permission-scopes)), the UI interrupts and presents a permission prompt before the tool executes; the call is held until the user responds. A call that resolves to **deny** is *not* prompted — it returns the guardrail error to the LLM directly. A call that resolves to **allow** runs without interruption.

#### Read tools (specified)

When a read tool is blocked, the UI shows:

> "Harry wants to read `[path]`. Allow?"

| Option | Resulting level | Scope |
|---|---|---|
| Allow once | `allow-once` | Revoked by dispatcher after this tool call completes |
| Allow for session | `allow-session` | Persists until `/reset` |
| Always allow | `always` | Written to project config |
| Deny for session | `deny-session` | Persists until `/reset` |
| Always deny | `denied` | Written to project config |

If the user denies, the tool returns an error to the LLM explaining why, so the LLM can adapt (try a different path, ask the user, etc.).

#### Write tools (`writeToFile`, `replaceContent`)

Same interrupt model and five options as read. The prompt shows *what will change* so the user can judge before granting:

- `writeToFile` creating a new file → "Harry wants to create `[path]` (N lines). Allow?" with a truncated preview of the content.
- `writeToFile` overwriting an existing file → "Harry wants to overwrite `[path]`. Allow?" with a unified diff (current → proposed).
- `replaceContent` → "Harry wants to edit `[path]`. Allow?" with a unified diff of the replacement.

Previews and diffs are truncated to a bounded height (e.g. ±20 lines around each hunk) with an "(N more lines)" indicator; the full text is available on expand.

#### Execute tools (`Bash`, `runPython`)

The prompt shows the exact command or script:

- `Bash` → "Harry wants to run: `[command]`. Allow?" — the full command string. If [command decomposition](#path--command-normalization) flagged a specific segment as the reason it stopped (no matching allow, or unparseable), that segment is highlighted.
- `runPython` → "Harry wants to run a Python script (N lines). Allow?" with a truncated preview of the source.

There is deliberately **no "allow all commands" affordance** — execute grants are always narrow (see grant mapping below). This bounds the blast radius of a single approval and keeps with the "allowlist, don't broadly allow" posture of deny-overrides.

#### How a prompt choice maps to a stored rule

The five options choose the *level*; the *rule shape and key* are derived from the tool's action type and target, and shown in the prompt copy so "always" is never a blind grant:

| Action type | Persistent grant (`always` / `*-session` / `denied`) | `allow-once` |
|---|---|---|
| `read` / `write` | **Group** rule on a directory: the **project root** when the target is inside it, else the target's **parent directory** (e.g. `write:/home/user/project`). | the single resolved path, this call only |
| `execute` | **Fine-grained** command-prefix rule (e.g. `Bash(npm run:*)`). The default prefix is the command's leading token(s) up to the first flag/path argument; it is shown in the prompt and editable. Never a group `execute` grant. | the exact command as-typed, this call only |
| network (`fetchUrl` / `searchWeb`) | **Fine-grained** domain (or query) rule (e.g. `fetchUrl(github.com)`). | the exact URL/query, this call only |

The prompt names the derived target — "Always allow writes under `/home/user/project`", "Always allow `Bash(npm run:*)`" — so the user sees the blast radius before confirming. Granularity can be adjusted afterward via `/permissions`. A persistent grant on a **compound** execute command applies to the matched prefix only; any segment that still matches a deny continues to block (deny-overrides).

### Changing Project-Level Permissions

Project-level permissions written by the first-run prompt persist in `.h/config.json`. Users can change them via:

- A `/permissions` command that lists current project-level permissions and allows editing them interactively.
- Direct editing of `.h/config.json` (for advanced users).

Without one of these, a user who answers "no" at the first-run prompt has no in-app path to grant read access later.

### Action Type Classification

Each tool is tagged with an action type. The action type is the key for group-level rules. Fine-grained rules reference the tool name directly.

| Tool | Action Type | Fine-grained pattern type |
|---|---|---|
| `readFiles` | `read` | Path glob |
| `findFile` | `read` | Path glob |
| `searchInFiles` | `read` | Path glob |
| `getFileTree` | `read` | Path glob |
| `writeToFile` | `write` | Path glob |
| `replaceContent` | `write` | Path glob |
| `getGitDiff` | `read` | Path glob |
| `runPython` | `execute` | Command prefix glob |
| `retrieveToolOutput` | `read` | Path glob |
| `fetchUrl` | `read` (network — excluded from group rules) | Domain match |
| `searchWeb` | `read` (network — excluded from group rules) | Query string glob |
| `Bash` *(future)* | `execute` | Command prefix glob |

UI labels and prompt copy use the action type name for group-level grants and the tool name for fine-grained grants.

### Integration Contract

The sections above define the *policy*. This section defines how that policy plugs into the runtime — the contract a tool must satisfy, how the dispatcher drives the check, and how an `ask` verdict reaches the UI and comes back. Without this, the model is not implementable.

#### Tool permission descriptor

The dispatcher must never reach into tool-specific argument shapes. Each tool declares how to derive its permission targets. Extend the `Tool` interface (`src/tools/types.ts`):

```typescript
type ActionType = 'read' | 'write' | 'execute';
type FinePatternType = 'path-glob' | 'command-glob' | 'domain' | 'query';

interface PermissionTarget {
  /** Canonical value used for matching:
   *   path-glob   → absolute realpath
   *   domain      → parsed URL host
   *   command-glob→ raw command string
   *   query       → raw query string */
  value: string;
  /** Whether action-type group rules apply. false for network tools. */
  group: boolean;
}

interface Tool<TArgs, TResult> {
  // ...existing fields...
  actionType: ActionType;
  finePatternType: FinePatternType;
  /** Statically-knowable targets for this call.
   *  - Single-path tools return one target.
   *  - Explicit multi-path tools (readFiles) return one per path.
   *  - Implicit-result tools (findFile, searchInFiles) return the search *root*.
   *  - Tools with no gated argument (retrieveToolOutput) return []. */
  permissionTargets(args: TArgs): PermissionTarget[];
}
```

A tool returning `[]` is ungated by path/group rules (resolves the `retrieveToolOutput` classification gap). A target with `group: false` is checked by fine-grained rules only (network tools).

#### Dispatch flow (single check site)

Permission checking lives only in the dispatcher (`src/core/toolDispatch.ts`) — never split across tools. For each call:

1. `targets = tool.permissionTargets(args)`.
2. For each target, `checker.check(tool, target) → 'allow' | 'deny' | 'ask'`.
3. **Combine by tool kind:**
   - **Single-entry** (`writeToFile`, `replaceContent`, `getFileTree`, `Bash`, `runPython`, `fetchUrl`): the call's verdict is the *worst* target verdict — any `deny` → deny the whole call; else any `ask` → prompt; else allow.
   - **Explicit multi-path** (`readFiles`): each target keeps its own verdict; the dispatcher passes a `Record<path, verdict>` to the tool via `ctx`, and the tool renders the mixed result. The tool does **not** call the checker itself.
   - **Implicit-result** (`findFile`, `searchInFiles`): the dispatcher pre-checks the search *root* (a fully-denied root → deny the call). Because matching paths are only known after the tool runs, the dispatcher injects a narrowed `ctx.checkPath(path) → verdict` that the tool uses to filter discovered entries (omitting denied ones, per [Multi-Path Permission Checking](#multi-path-permission-checking)).

#### Async `ask` resolution

`PermissionChecker.check` is pure and synchronous — it only returns a verdict. The **dispatcher** owns the async suspend on `ask`:

```typescript
type AskResolver = (req: PermissionRequest) => Promise<PermissionDecision>;
// PermissionDecision = the level the user picked: allow-once | allow-session | always | deny-session | denied
```

On `ask`, the dispatcher awaits the injected `AskResolver`, writes the chosen level into the right place (session `Map` for `*-session`/`allow-once`; project config for `always`/`denied`), re-evaluates, then proceeds or returns the guardrail error. Because the decision is persisted through the normal checker/config paths, a later identical call resolves without prompting (except `allow-once`). `App.tsx` supplies the `AskResolver`; the dispatcher never imports UI.

#### Non-interactive mode

"Non-interactive" = **no `AskResolver` is wired** (piped stdin, `--no-input`, CI). The entrypoint sets `interactive = process.stdin.isTTY && process.stdout.isTTY` (overridable by flag) and only passes an `AskResolver` when interactive. With no resolver, an `ask` verdict is treated as `deny` and the error returns to the LLM — a prompt is never attempted.

#### MCP tools

MCP tools are dynamic and carry no `actionType`/`finePatternType`, so they are **not** silently ungated. They are gated by a single conservative policy:

- Treated as `actionType: 'execute'`, `group: false`, `finePatternType: 'command-glob'` over the synthetic target `${server}:${tool}`.
- Fine-grained rules use the key `mcp(${server}:${tool})` (e.g. `mcp(github:create_issue) = always`).
- Absent → ask (deny non-interactive), like everything else. No MCP call runs ungated.

#### Path & command normalization

- **Path globs:** the incoming path is resolved to an absolute `realpath` against the session cwd before matching (group prefixes already do this). Fine-grained *relative* patterns (`src/**`) are anchored to the **project root** (the directory containing `.h/config.json`) and expanded to absolute before `minimatch`; a fine rule defined at global scope anchors to cwd.
- **Command globs (`Bash`, `runPython`):** the command is split into segments on `&&`, `||`, `;`, `|`, newlines, and command-substitution boundaries (`$(...)`, backticks). **Every** segment is checked independently — the call is allowed only if all segments match an allow and none match a deny. An unparseable command (unbalanced quotes, `eval`, etc.) resolves to `ask`/deny. This makes `Bash(npm run:*) = always` safe against `npm run x && rm -rf /` (the `rm` segment is checked on its own).

#### `allow-once` lifetime

An `allow-once` grant covers exactly one **tool call** — all targets within that call's single check pass — and is revoked by the dispatcher when the call returns (success, error, or abort). A second tool call in the same turn needing the same permission prompts again.

## Consequences

### Positive

- **Default-ask posture** (deny when non-interactive) reduces unexpected filesystem access by the LLM — nothing runs without an explicit allow or a user decision.
- **Session-level persistence** means the user doesn't have to re-confirm permissions every turn.
- **Global override** lets users set system-wide rules (e.g., always deny writes to `/etc`).
- **LLM visibility** into denial reasons lets the agent adapt its strategy (try different paths, ask user, etc.).
- **First-run prompt** gives the user immediate control without needing to manually edit config files.
- **Two-level rule system** scales from simple filesystem grants (first-run prompt, group rules) to fine-grained command and domain control (bash subcommands, specific URLs) without changing the core permission level or scope model.
- **New tools inherit group permissions** automatically via action type tagging — no config entry needed per tool.

### Negative

- **More complexity in the tool dispatch path** — every tool call now goes through a permission check.
- **Session state must be tracked** — requires a `PermissionStore` that persists across turns.
- **Config schema changes** — the existing `GuardrailConfigManager` schema (`{ dir, access }`) is incompatible with the new model (`{ actionType|tool, dir|pattern, level }`). A migration is required.
- **UI work required** — the first-run prompt, re-allow/deny notifications, and `/permissions` command need UI integration in `App.tsx`.
- **Per-path checking adds overhead** — tools that operate on many paths (e.g., `findFile`, `searchInFiles`) must evaluate permissions for each candidate path, adding CPU cost proportional to the number of paths examined.
- **Omission count may leak information** — informing the LLM that results were omitted tells it something is present under a denied path, even without revealing the path itself. This is an intentional trade-off to prevent incorrect reasoning.
- **`runPython` is an unmitigated bypass** — application-level rules cannot constrain what a Python script does at the OS level. This is a known open risk until OS-level sandboxing is added.

### Trade-offs Considered

1. **Turn-level vs. session-level permissions**: Turn-level would reset every LLM loop iteration. Session-level was chosen because users want decisions to persist across turns within a session, and resets are explicit (`/reset`).
2. **Deny-overrides vs. scope-first precedence**: An earlier revision used scope-first precedence (global > project > session, higher scope wins regardless of level), which let a global `always` override a project `denied`. This was rejected as a security footgun — a broad global allow would silently disable a deliberate project-local deny. We adopted **deny-overrides** (an explicit deny at any scope beats any allow), matching Claude Code. Allow precedence remains global > project > session, but only among allows. The cost is that denylist-with-exceptions (coarse deny + narrow allow) is no longer expressible; allowlists replace it (see [Example 5](#concrete-examples)).
3. **Deny-by-default vs. allow-by-default**: Deny-by-default is more secure and fits the "guardrail" concept better. The first-run prompt mitigates the friction.
4. **Action-type group rules vs. per-tool-name rules only**: A pure per-tool-name model (as used by Claude Code) gives maximum granularity but requires explicit config for every tool and every new tool added. The two-level hybrid keeps group rules for the common case (all reads allowed in project directory) while adding per-tool pattern rules for tools where argument-level discrimination matters (bash commands, web domains). The cost is a more complex `PermissionChecker`, but the first-run experience and the "new tools auto-inherit" property are preserved.

### Known Risks

**`runPython` filesystem bypass**: `runPython` can read or write any path at full user privileges regardless of Harry's permission rules. Pattern-matching on the Python source string is not a reliable control. The only real mitigation is OS-level sandboxing (macOS Seatbelt, Linux bubblewrap/seccomp). This must be addressed in a follow-up ADR before `runPython` can be considered safely gated.

## Implementation Plan

1. **Config schema migration** (prerequisite): The existing `DirectoryPermission` shape (`{ dir, access: 'allow' | 'deny' }`) is incompatible with the new model. Introduce a versioned migration in `GuardrailConfigManager` that converts `v1` entries to the new `v2` shape: group rules become `{ type: 'group', actionType, dir, level }` and fine-grained rules are `{ type: 'fine', tool, pattern, level }`. Old `allow` maps to `always`; old `deny` maps to `denied`.

2. **`src/core/permissions.ts`** (new): `PermissionChecker` implementing the two-level rule system:
   - **Level 1** — fine-grained rules: match by `tool` name, then apply pattern matching appropriate to that tool's class (path glob, command prefix glob, or domain match). Uses `minimatch` for path/command globs; exact host-segment matching for domains.
   - **Level 2** — group rules: match by `actionType` + directory prefix (`fs.realpath()` before `startsWith`). Network tools (`fetchUrl`, `searchWeb`) are explicitly excluded from group matching.
   - Deny-overrides resolution across scopes, per [Permission Scopes](#permission-scopes): read the global and project scopes **separately** (not the merged config view) plus in-memory session state; any matching deny wins, otherwise the highest-precedence allow (global > project > session), otherwise ask.
   - `check(tool, arg) → PermissionResult` for single-argument tools.
   - `checkMany(tool, args) → Record<string, PermissionResult>` for bulk per-path evaluation.
   - Session-scoped state held in a `Map` inside `PermissionChecker`; cleared on `reset()`.

3. **`src/core/config/index.ts`**: Extend `GuardrailConfigManager` to load and persist both group and fine-grained rule arrays under separate keys (`groupPermissions`, `finePermissions`). Apply the v1→v2 migration on load. First-run prompt writes a single group rule: `{ type: 'group', actionType: 'read', dir: cwd, level: 'always' }`.

4. **`src/tools/types.ts`**: Extend the `Tool` interface per the [Integration Contract](#integration-contract): add `actionType`, `finePatternType` (`'path-glob' | 'command-glob' | 'domain' | 'query'`), and a `permissionTargets(args) → PermissionTarget[]` extractor so the dispatcher never reaches into tool-specific arg shapes. Targets with `group: false` (network) are excluded from group matching; tools returning `[]` (e.g. `retrieveToolOutput`) are ungated by path/group rules. Add `ctx.checkPath` and the per-target verdict map to `ToolCallContext` for the multi-path tools.

5. **`src/tools/filesystem/readFiles.tsx`**: Per-path permission check via `checkMany` — allowed paths return content, denied paths return `{ success: false, error: "[Guardrail: user denied read permission for /path]" }`.

6. **`src/tools/filesystem/findFile.tsx`**: Filter results post-walk — omit entries under denied directories, include omission count in response.

7. **`src/tools/filesystem/searchInFiles.tsx`**: Filter results post-grep — omit matches under denied directories, include omission count in response.

8. **`src/core/toolDispatch.ts`** (new or existing dispatcher): the **single check site**, per the [Integration Contract](#integration-contract). For each call: resolve `tool.permissionTargets(args)`, check each, and combine by tool kind (single-entry → worst verdict; explicit multi-path → per-target verdict map; implicit-result → pre-check root + inject `ctx.checkPath`). On `ask`, await the injected `AskResolver` (treat as `deny` if none is wired — non-interactive); on `deny`, return the guardrail error without calling the tool; revoke any `allow-once` when the call returns. Route MCP calls through the same checker via the `mcp(${server}:${tool})` policy. Enforcement must not live in `src/core/llm.ts`, which stays focused on LLM I/O.

9. **`src/ui/App.tsx`**: Add first-run prompt (project-scoped), denial notification UI, mid-session re-allow/deny (session-scoped), and `/permissions` for viewing/editing group and fine-grained project-level permissions. Provide the `AskResolver` that renders the mid-session prompt and resolves the dispatcher's pending `ask`; only wire it when interactive (`stdin.isTTY && stdout.isTTY`).

10. **Tests**: Unit tests for deny-overrides resolution (a deny at any scope/tier beats any allow; a fine-grained `always` applies only when no deny matches), allow precedence (global > project > session), the absent → ask outcome (and deny-when-non-interactive fallback), `checkMany`, `allow-once` revocation, `deny-session`/`allow-session` lifetime, domain matching edge cases (subdomains, scheme stripping), command-glob matching, and the v1→v2 config migration. Integration tests for mixed-result denial and omission count formatting.
