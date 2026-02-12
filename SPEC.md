# Orchestrator Workflow Specification

**Status:** Draft
**Date:** 2026-02-11

---

## 1. Problem

AI agents are good at reasoning within a single step but unreliable at executing multi-step processes. When you need a repeatable, auditable, multi-step pipeline — whether it's an investigation that's all LLM reasoning, or a data pipeline with one LLM step in the middle — you need deterministic orchestration, not another agent winging it.

Orchestration and reasoning are different jobs. A DAG runner handles the former. An AI agent handles the latter. This specification defines the workflow format and the rules for interpreting it. It does not prescribe a particular implementation, language, or runtime.

### 1.1 Concrete Example

Example use case: generate a weekly customer report.
- Fetch metrics and timeline data in parallel (run steps).
- Ask an agent to synthesize findings (agent step).
- Save the final report (run step).

```mermaid
flowchart LR
    A[fetch-metrics run] --> C[generate-report prompt]
    B[fetch-timeline run] --> C
    C --> D[save-report run]
```

The key idea is unchanged throughout this spec: each leaf step communicates through files in a shared workspace, while composition nodes only control execution order.

## 2. Concepts

A **workflow** is a YAML file defining steps, their dependencies, and how data flows between them. A **runner** is any program that reads a workflow file and executes it according to this specification.

### 2.1 Step Types

Every **leaf step** produces a primary output file. The two leaf step types differ only in *how* that file is produced:

| Type | Field | Behavior |
|---|---|---|
| **Run step** | `run` | Execute a shell command. Deterministic. |
| **Agent step** | `prompt` | Invoke an AI agent with a prompt. Non-deterministic. |

A leaf step has exactly one of `run` or `prompt`. The presence of that field determines the type. They are mutually exclusive.

### 2.2 Execution Control Constructs

Six control constructs shape execution:

| Primitive | Purpose |
|---|---|
| **Sequence** | Steps run in order (implicit from YAML ordering) |
| **Parallel** | Steps run concurrently |
| **For-each** | Fan out over items from a previous step's structured output |
| **Branch** | Conditional execution based on structured output |
| **Loop** | Repeat a sub-workflow until a stop condition is met |
| **Approve** | Human-in-the-loop gate before a step executes |

Both leaf step types share the same contract: read input files, produce an output file. Only `parallel`, `for_each`, `branch`, and `loop` are compositional step nodes. `sequence` is implicit ordering at the enclosing list level, and `approve` is a per-step execution gate.

## 3. Conformance Levels

This specification defines four conformance levels. Each level subsumes all previous levels.

### Level 0: Core

Sequential execution, both step types, file I/O, input interpolation.

A Core-conformant runner MUST support:
- Parsing and validating workflow files (§5)
- Run steps and agent steps (§5.3, §5.4)
- Sequential execution of top-level steps (§7.1)
- Template interpolation of `${{ inputs.* }}`, `${{ run_id }}`, `${{ timestamp }}`, and `${{ steps.*.output }}` (§6)
- The step contract (§4.2) and agent response contract (§4.3)
- Isolated workspace per run (§8)
- Run and step metadata recording (§8)

### Level 1: Composition

Parallel execution, fan-out, conditional branching, and bounded loops.

A Composition-conformant runner MUST additionally support:
- Parallel groups (§5.5)
- For-each fan-out (§5.6)
- Branch conditionals (§5.7)
- Loop with stop conditions (§5.8)
- `${{ item.* }}` and `${{ <for_each.as>.* }}` interpolation within for-each steps (§6)
- `${{ loop.iteration }}` and `${{ loop.max_iterations }}` interpolation within loop bodies/conditions (§6)

### Level 2: Resilience

Retry, graceful failure, approval gates, resume.

A Resilience-conformant runner MUST additionally support:
- Retry with configurable backoff (§7.4)
- `on_failure: continue` with fallback output (§7.3)
- Approval gates (§5.9)
- Resume from a specific top-level template step ID (§7.5)

### Level 3: Budget

Cost tracking and enforcement.

A Budget-conformant runner MUST additionally support:
- Per-step budget limits passed to the agent (§9)
- Cumulative cost tracking from agent responses (§9)
- Workflow-level budget halt and warning thresholds (§9)

### 3.1 Unsupported Features

Runners MAY implement any conformance level, but they MUST fail fast on unsupported workflow features.

- A runner MUST document the highest conformance level it supports.
- If a workflow uses features above that level, the runner MUST reject the workflow before execution with a validation error.
- Unsupported features MUST NOT be silently ignored.

### 3.2 Optional Profiles

This specification also defines optional profiles that are independent of conformance levels.

- Profiles are opt-in via workflow fields.
- If a workflow opts into a profile that the runner does not support, the runner MUST reject the workflow before execution with a validation error.
- Unsupported profile fields MUST NOT be silently ignored.

## 4. Contracts

Three contracts define the boundaries between the runner, steps, and agents. These are normative — any conformant runner and any conformant step or agent MUST adhere to them.

### 4.1 Workspace Contract

All steps operate within an isolated workspace directory. The workspace is the shared medium through which steps communicate.

- Leaf steps (`run` and `prompt`) read input files from the workspace and write output files to the workspace.
- Compositional steps (`parallel`, `for_each`, `branch`, `loop`) orchestrate leaf steps within the same workspace.
- Downstream steps reference upstream outputs by file path. A downstream step does not know or care whether a file was produced by an agent or a shell command.
- Paths in `input` and `output` fields are relative to the workspace root.
- Glob patterns in `input` (e.g., `causes/*.md`) expand to all matching files, sorted lexicographically.

### 4.2 Step Contract (Runner → Step)

Defines what environment the runner provides to a run step or agent step.

**For run steps**, the runner MUST:
- Set the working directory to the workspace root.
- Set the following environment variables:

| Variable | Value |
|---|---|
| `ORCHESTRATOR_WORKSPACE` | Absolute path to the workspace directory |
| `ORCHESTRATOR_OUTPUT` | Path where the step MUST write its output (relative to workspace) |
| `ORCHESTRATOR_RUN_ID` | Current run identifier |
| `ORCHESTRATOR_STEP_ID` | Current template step ID (for this concrete execution) |
| `ORCHESTRATOR_INPUT_FILES_JSON` | JSON array of input file paths (relative to workspace). `[]` if no inputs. |
| `ORCHESTRATOR_INPUT_FILES` | Newline-separated list of input file paths (relative to workspace). Empty string if no inputs. Provided for compatibility. |

- Set any additional variables from the step's `env` field (after interpolation).
- Interpret exit code 0 as success, non-zero as failure.
- On failure, capture stderr as the error message.

The step MUST write its result to the path specified by `ORCHESTRATOR_OUTPUT`. The runner does not capture stdout as output — output is always file-based.

**For agent steps**, the runner MUST:
- Assemble the prompt by prepending input file contents, then the prompt text (see §7.1).
- Invoke the agent using the configured agent runtime (adapter or command template; see §5.2).
- Set the following environment variables (in addition to `ORCHESTRATOR_*` variables above):

| Variable | Value |
|---|---|
| `AGENT_PROMPT_FILE` | Path to file containing the assembled prompt |
| `AGENT_OUTPUT` | Path where the agent MAY write its response payload as a fallback channel (see §4.3) |
| `AGENT_MODEL` | Model name (from step or defaults), if set. Absent if unset. |
| `AGENT_MAX_TURNS` | Max turns (from step or defaults), if set. Absent if unset. |
| `AGENT_MAX_BUDGET_USD` | Budget limit (from step or defaults), if set. Absent if unset. |
| `AGENT_SYSTEM_PROMPT` | System prompt, if set. Absent if not set. |
| `AGENT_ALLOWED_TOOLS` | Comma-separated tool list, if set. Absent if not set. |
| `AGENT_OUTPUT_SCHEMA` | JSON schema string, if `output_schema` is set. Absent if not set. |
| `AGENT_STRUCTURED_OUTPUT` | Path where the agent MUST write structured JSON when `output_schema` is set. Absent if not set. |

Environment variables provide a universal fallback — agent wrappers can read these regardless of whether the command template passes them as flags.

### 4.3 Agent Response Contract (Agent → Runner)

The agent command SHOULD write JSON to stdout. The runner MUST resolve agent output from exactly one channel, in this order:
1. If stdout is non-empty (after trimming trailing whitespace), stdout is authoritative.
2. Otherwise, if `AGENT_OUTPUT` exists and is non-empty, `AGENT_OUTPUT` contents are authoritative.
3. Otherwise, the step fails with an error indicating no agent output was produced.

Agent wrappers that rely on `AGENT_OUTPUT` SHOULD keep stdout empty (or write logs to stderr) to avoid unintentionally overriding the fallback channel.

The authoritative payload is handled as follows.

**If the payload is valid JSON with a `result` field:**

```json
{
  "result": "The analysis output text...",
  "cost_usd": 0.05,
  "duration_ms": 12345,
  "is_error": false,
  "num_turns": 5
}
```

| Field | Required | Type | Purpose |
|---|---|---|---|
| `result` | Yes | string | The output text. Written to the step's output file. |
| `structured` | No | object or array | Optional payload field. Runners MAY ignore this for schema validation (see below). |
| `cost_usd` / `total_cost_usd` / `costUsd` / `totalCostUsd` | No | number | Cost of this invocation. Used for budget tracking. |
| `duration_ms` | No | number | Agent-reported duration. |
| `is_error` | No | boolean | If `true`, the step is treated as failed. |
| `num_turns` / `numTurns` | No | number | Number of reasoning turns. Recorded in metadata. |

If `is_error` is `true`, the step fails. The `result` field is treated as the error message.

**If the payload is not valid JSON**, the runner MUST treat the raw text as the result, with no cost tracking. This means any command that prints text can serve as an agent — structured JSON enables richer tracking but is not required.

**If the payload is valid JSON but missing `result`**, the step fails with a contract error.

**If `output_schema` is set on the step**, the runner MUST read structured JSON from `AGENT_STRUCTURED_OUTPUT` and validate that JSON against `output_schema`. If the file is missing, empty, invalid JSON, or schema-invalid, the step fails.

## 5. Workflow Definition

### 5.1 Top-Level Structure

```yaml
name: string                     # Human-readable workflow name
description: string              # Optional

inputs:                          # Workflow parameters
  <name>:
    type: string | number | boolean
    required: boolean            # default: true
    default: <value>             # optional
    description: string          # optional

workspace: string                # Output directory (supports ${{ }})

agent:                           # Agent invocation configuration
  command: string                # Command template (see §5.2.1)
  # or
  adapter:                       # Built-in adapter (see §5.2.2)
    name: claude-code | codex
    bin: string                  # optional binary override
    args: string[]               # optional argv prefix

defaults:                        # Default settings for agent steps
  model: string                  # optional
  max_turns: number              # optional
  max_budget_usd: number         # optional
  allowed_tools: string[]        # optional

budget:                          # [Level 3] Workflow-level budget controls
  max_total_usd: number          # Halt run if exceeded
  warn_at_usd: number            # Emit warning

observability:                   # [Optional profile] Agent-step artifact persistence
  persist_agent_steps: boolean   # Default: false
  path: string                   # Optional base directory (relative to workspace). Default: _observability

steps: Step[]                    # The workflow
```

**Validation phases.**
- **Workflow-definition validation (before execution):** validates YAML structure and static constraints.
- **Run-invocation validation (at run start):** validates provided input values against declared inputs.

**Workflow-definition validation.** A conformant runner MUST reject a workflow file that:
- Has no `name` field.
- Has no `steps` field or an empty `steps` array.
- Has duplicate template step IDs (including IDs nested within parallel groups, branch steps, and loop bodies).
- Has a step with more than one of `run`, `prompt`, `parallel`, `for_each`, `branch`, or `loop` fields.
- Has a step with neither `run`, `prompt`, `parallel`, `for_each`, `branch`, nor `loop` fields.
- Contains any agent step but has no `agent.command` and no `agent.adapter`.
- Defines both `agent.command` and `agent.adapter` at the same time.
- Has an agent step with `output_schema` and an `output` path ending in `.json` (the runner MUST write both text `result` and structured JSON to distinct files).
- Has a `branch` step with neither `then` nor `else`.
- Has a `loop` step with missing/empty `body`.
- Has a `loop` step with missing `condition`.
- Has a `loop` step with missing `max_iterations`.
- Has a `loop.max_iterations` value outside `1..1000`.
- Sets `observability.path` to an absolute path (it MUST be workspace-relative).
- Declares an input with `default` whose value type does not match that input's declared `type`.

**Run-invocation validation.** A conformant runner MUST reject a run invocation that:
- Omits a required input with no `default`.
- Provides an input value whose type does not match the declared input `type`.
- Provides an input name that is not declared in `inputs`.

### 5.2 Agent Runtime Configuration

The `agent` section MUST define exactly one of:
- `agent.command` (portable argv template; §5.2.1)
- `agent.adapter` (built-in runtime adapter; §5.2.2)

#### 5.2.1 `agent.command` Template

The `agent.command` field is an argv template. The runner MUST process it in this order:
1. Parse the template into argument tokens using POSIX shell-style tokenization rules (quotes and escapes affect token boundaries only).
2. Replace placeholders token-by-token.
3. Remove unset optional placeholder tokens per rules below.
4. Execute the resulting argv directly (no implicit `sh -c` / shell evaluation).

This makes placeholder handling deterministic and avoids shell-injection ambiguity. If workflow authors need shell features (for example command substitution), they MUST invoke a shell explicitly in the template (for example, `sh -lc '...'`).

Supported placeholders:

| Placeholder | Replaced with |
|---|---|
| `{prompt_file}` | Path to a temp file containing the assembled prompt |
| `{output}` | Path where the agent MAY write its response payload (fallback channel) |
| `{model}` | Model name from step or defaults |
| `{max_turns}` | Max turns from step or defaults |
| `{max_budget_usd}` | Budget limit from step or defaults |
| `{system_prompt}` | System prompt text. If not set, see below. |
| `{allowed_tools}` | Comma-separated tool list. If not set, see below. |
| `{output_schema}` | JSON schema string. If not set, see below. |

**Unset optional placeholders.** For `{system_prompt}`, `{allowed_tools}`, `{output_schema}`, `{model}`, `{max_turns}`, and `{max_budget_usd}`:
- The placeholder MUST appear as its own argument token when its value may be unset.
- Embedded forms such as `--flag={system_prompt}` and quoted embeddings such as `"prefix-{system_prompt}"` are invalid and MUST be rejected.
- If unset, the runner MUST remove the placeholder token.
- If the token immediately before that placeholder starts with `-` and is a standalone flag token, the runner SHOULD remove it as well.

Example: if `{system_prompt}` is unset, `--system-prompt {system_prompt}` becomes empty.

This specification does not define a default command template.

#### 5.2.2 `agent.adapter` Built-ins

`agent.adapter` allows choosing a built-in agent runtime integration without authoring a full command template.

```yaml
agent:
  adapter:
    name: claude-code | codex
    bin: string                  # optional; defaults are implementation-defined
    args: string[]               # optional argv prefix injected before adapter-owned args
```

Rules:
- `name` MUST be one of the adapter names supported by the runner.
- `bin` (if set) overrides the executable name used by that adapter.
- `args` (if set) are prepended before adapter-owned arguments.
- Adapter-owned flags/argument ordering are implementation-defined; workflow authors SHOULD NOT duplicate adapter-owned flags in `args` unless intentionally overriding behavior for that runner.
- Even when using adapters, the runner MUST still provide `AGENT_*` environment variables from §4.2.

### 5.3 Run Step

```yaml
- id: string                     # Unique template step ID
  run: string                    # Shell command to execute
  env:                           # Optional environment variables (after interpolation)
    KEY: "value"
  input: string | string[]       # Optional input files (relative to workspace)
  output: string                 # Where the command writes its result (relative to workspace)
  timeout: number                # Seconds. Default: 120.
  output_schema: object          # Optional JSON Schema. Enables structured output validation.
  approve: boolean               # [Level 2] Pause for human approval before running
  retry:                         # [Level 2] Retry on failure
    max_attempts: number         # 1–10. Default: 1 (no retries).
    backoff: exponential | linear | fixed
  on_failure: stop | continue    # [Level 2] Default: stop
```

The command runs with the workspace as its working directory. It MUST write its result to the `output` path. The runner provides environment variables as defined in the step contract (§4.2).

Exit code 0 = success. Non-zero = failure.

### 5.4 Agent Step

```yaml
- id: string                     # Unique template step ID
  prompt: string                 # Prompt text sent to the agent
  input: string | string[]       # Optional input files (relative to workspace)
  output: string                 # Where to write the agent's result (relative to workspace)
  output_schema: object          # Optional JSON Schema. Enables structured output.
  model: string                  # Override defaults.model
  max_turns: number              # Override defaults.max_turns
  max_budget_usd: number         # Override defaults.max_budget_usd
  allowed_tools: string[]        # Override defaults.allowed_tools
  system_prompt: string          # Additional system instruction
  approve: boolean               # [Level 2] Pause for human approval before running
  retry:                         # [Level 2] Retry on failure
    max_attempts: number         # 1–10. Default: 1 (no retries).
    backoff: exponential | linear | fixed
  on_failure: stop | continue    # [Level 2] Default: stop
```

Agent step settings (`model`, `max_turns`, `max_budget_usd`, `allowed_tools`) fall back to `defaults` if not set on the step.

### 5.5 Parallel Group [Level 1]

Run multiple steps concurrently. Steps within a parallel group can be any mix of run and agent steps.

```yaml
- id: string
  parallel:
    - id: fetch-metrics
      run: ./steps/fetch-metrics.sh
      output: metrics.json

    - id: fetch-logs
      run: ./steps/fetch-logs.sh
      output: logs.json
      on_failure: continue

    - id: web-research
      prompt: |
        Search for recent news about ${{ inputs.company_name }}.
      output: news.md
```

All steps in a parallel group start at the same time. The group completes when all steps finish (or fail). The parallel group is a single node in the top-level execution chain.

### 5.6 For-Each (Fan-Out) [Level 1]

Read structured output from a previous step and spawn a sub-step per item.

```yaml
- id: string
  for_each:
    source: string               # File to read structured data from
    items: string                # Dot-path to the array in the JSON
    as: string                   # Optional variable name for current item (default: item)
  parallel: boolean | number     # true = all concurrent, false = sequential, N = concurrency limit
  # Exactly one of prompt or run (determines step type per item):
  prompt: string
  run: string
  # Common fields (same semantics as on run/agent steps):
  input: string | string[]
  output: string                 # Trailing / = directory output (001.md, 002.md, ...)
  output_schema: object
  env: object
  model: string
  max_turns: number
  max_budget_usd: number
  allowed_tools: string[]
  system_prompt: string
  timeout: number
  approve: boolean
  retry: object
  on_failure: stop | continue
```

`for_each.source` resolution:
- If `source` points to a valid JSON file, that file is used directly.
- Otherwise, if `source` matches a previous step's primary output path and that step has `output_schema`, the runner MUST resolve to that step's structured-output file (§7.6).
- Otherwise, the step fails.

The resolved source file MUST contain valid JSON. The `items` field is a dot-path into that JSON resolving to an array.

If `as` is set to `problem`, item properties are accessible as `${{ problem.<property> }}`. `${{ item.<property> }}` MUST always be available as an alias for compatibility.

**Directory output.** When `output` ends with `/`, the runner creates the directory and writes one output per item using zero-padded basenames (`001`, `002`, ...):
- For agent sub-steps, the primary output path is `<basename>.md` (for example, `001.md`).
- For run sub-steps, the primary output path is `<basename>.txt` by default. If `output_schema` is set, the primary output path is `<basename>.json`.
- If `output_schema` is set, the structured-output path is `<basename>.json`. For agent sub-steps, this is an additional sidecar file alongside `<basename>.md`.

**Non-directory output.** When `output` does not end with `/`, it is interpolated separately for each item. The resolved output paths MUST be unique across all spawned items. If any collision is detected, the for-each step fails before spawning sub-steps.

**Empty array.** If `items` resolves to an empty array, zero sub-steps are spawned. The step succeeds with no output files. The output directory (if applicable) is created but left empty.

**Control fields on `for_each`.**
- `approve`, `retry`, and `on_failure` apply per spawned item execution (not once for the aggregate node).
- If `approve: true`, approval is requested for each spawned item.
- If `retry` is set, each spawned item retries independently.
- If any spawned item ends in `failed` with `on_failure: stop`, the `for_each` step is `failed`; no new items are scheduled, and already running items MAY finish.
- The `for_each` step is `completed` only when all spawned items are `completed` or `failed-continued`.

### 5.7 Branch (Conditional) [Level 1]

Evaluate an expression against structured data and run the matching branch.

```yaml
- id: string
  branch:
    source: string               # File to read structured data from
    condition: string            # Expression that evaluates to a boolean
    then: Step[]                 # Optional. Steps to run if condition is true.
    else: Step[]                 # Optional. Steps to run if condition is false.
```

`branch.source` resolution:
- If `source` points to a valid JSON file, that file is used directly.
- Otherwise, if `source` matches a previous step's primary output path and that step has `output_schema`, the runner MUST resolve to that step's structured-output file (§7.6).
- Otherwise, the step fails.

The resolved source file MUST contain valid JSON. The structured data is made available to the expression — top-level properties are accessible directly (e.g., `viable === true` when the JSON contains `{"viable": true}`).

The condition language is standardized as a minimal boolean expression subset:
- Literals: `true`, `false`, `null`, numbers, and quoted strings.
- Identifiers: dot-paths into the source JSON (e.g., `viable`, `summary.score`, `flags.blocked`).
- Operators: `===`, `!==`, `>`, `>=`, `<`, `<=`, `&&`, `||`, unary `!`, and parentheses.
- Function calls, assignment, loops, object/array literals, and side effects are not allowed.

Undefined paths resolve to `null`. Comparison semantics are strict (no implicit type coercion).

The condition MUST be evaluated in a sandboxed context with a timeout of no more than 1 second. The expression MUST NOT have access to the file system, network, or any other side effects.

**Missing branch bodies.**
- If the condition is true and no `then` branch is defined, the branch step is a no-op. It succeeds immediately, produces no output, and execution continues with the next step.
- If the condition is false and no `else` branch is defined, the branch step is a no-op. It succeeds immediately, produces no output, and execution continues with the next step.
- Steps in the non-selected branch are marked `skipped` and are not executed.

**Validation gate pattern.** A validation gate is expressed as a `branch` where:
- The normal downstream work is nested inside `then`.
- The `else` path handles rejection (for example, writing an abort artifact, notifying, or ending without report generation).
- No equivalent normal-path step appears outside the branch, otherwise the gate is bypassed.

### 5.8 Loop (Stop-Condition Iteration) [Level 1]

Execute a sub-workflow repeatedly until a condition becomes false, with a required hard iteration cap.

```yaml
- id: string
  loop:
    source: string               # Optional. JSON source for condition context.
    condition: string            # Continue while this evaluates to true.
    max_iterations: number       # Required safety bound: 1..1000
    body: Step[]                 # Required. Steps run each iteration.
```

The loop condition language is the same as branch conditions (§5.7). The expression is evaluated in a sandboxed context with no side effects.

`loop.source` resolution (if provided):
- If `source` points to a valid JSON file, that file is used directly.
- Otherwise, if `source` matches a previous step's primary output path and that step has `output_schema`, the runner MUST resolve to that step's structured-output file (§7.6).
- Otherwise, the loop step fails.

Condition evaluation context:
- The `loop` namespace is reserved. `loop.iteration` is available as the 1-based current iteration number. `loop.max_iterations` is available as configured on the step.
- If `source` is provided, the resolved JSON is also available as `source`.
- If `source` is provided, top-level JSON properties are available as identifiers (same behavior as `branch`) except the reserved identifier `loop`.
- If the source JSON contains a top-level key named `loop`, that value MUST be referenced as `source.loop`.

If `condition` is false on the first evaluation, the loop is a no-op and succeeds with zero iterations.

If `condition` is still true when `max_iterations` is reached, the loop step fails with an iteration-limit error.

### 5.9 Approval Gates [Level 2]

Any step with `approve: true` pauses execution before the step runs. The runner MUST present the user with:
- The template step ID (plus concrete disambiguators when applicable, such as `for_each.index` and `loop.iteration`)
- The assembled prompt (for agent steps) or the command (for run steps)
- The output path

The user can **approve**, **skip**, or **abort** the run. If skipped, the step is marked `skipped` and is not executed. Downstream steps continue by normal dependency rules; references via `${{ steps.<id>.output }}` resolve per §6.

When a step is skipped, `${{ steps.<id>.output }}` resolves to `""` and then is dropped from `input` per §6. Literal non-empty `input` paths remain subject to normal file-existence checks (§6) and can still fail if they reference files that were never produced.

A runner MAY support a global "approve each" mode where all steps are gated, regardless of the `approve` field.

## 6. Interpolation

Template syntax: `${{ expression }}`.

| Expression | Resolves to |
|---|---|
| `${{ inputs.<name> }}` | Workflow input value |
| `${{ item.<property> }}` | Current for-each item property |
| `${{ <for_each.as>.<property> }}` | Current for-each item property using the alias set by `for_each.as` |
| `${{ loop.iteration }}` | Current loop iteration number (1-based) |
| `${{ loop.max_iterations }}` | Configured max iterations for the current loop |
| `${{ steps.<id>.output }}` | Path to a leaf step's primary output file (relative to workspace) |
| `${{ run_id }}` | Current run identifier |
| `${{ timestamp }}` | Current ISO 8601 timestamp |

**Where interpolation is applied:** `prompt`, `run`, `input`, `output`, `env` values, `workspace`, branch `condition`, and loop `condition`.

**Resolution.** Dot-path traversal. `${{ inputs.team_id }}` resolves by looking up `inputs`, then `team_id`.

**Failure semantics.**
- For leaf-step and for-each fields (`prompt`, `run`, `input`, `output`, `env`): an unresolvable expression is an error. The runner MUST fail that step (not the entire run) at interpolation time, before execution begins. If that step has `on_failure: continue`, normal failure handling applies.
- For `branch.condition` and `loop.condition`: an unresolvable expression is an error. The runner MUST fail that `branch` or `loop` step at interpolation/evaluation time. `on_failure` is not supported on `branch` or `loop` steps.
- For `workspace`: an unresolvable expression is a run-configuration error. The runner MUST fail the run with status `failed` before scheduling any step.

**`${{ steps.<id>.output }}` scope.**
- `<id>` MUST reference a leaf template step (`run` or `prompt`). Referencing compositional steps (`parallel`, `for_each`, `branch`, `loop`) is invalid and treated as an unresolvable expression.
- If the referenced leaf step did not execute and is `skipped` (including failure propagation, approval skip, or being in a non-selected branch), the expression resolves to an empty string.

**Empty-string interpolation in `input`.** After interpolation, empty-string `input` entries MUST be dropped before file resolution. This lets downstream steps continue when upstream outputs are skipped. Non-empty `input` paths that do not resolve to existing files MUST fail the step before execution (subject to `on_failure` handling).

## 7. Execution Semantics

### 7.1 Execution Order and DAG Construction

Top-level steps are implicitly sequential — each step depends on the previous one. The runner constructs a dependency graph:

```
Steps: [A, B, C, D]
DAG:   A → B → C → D
```

Parallel groups, for-each, branch, and loop steps are single nodes in the top-level chain. Their internal sub-steps are expanded within the group boundary:

```
Steps: [research (parallel: [x, y, z]), consolidate, extract]
DAG:   research → consolidate → extract
       (x, y, z run concurrently within research)
```

**Prompt assembly for agent steps.** Input files are read from the workspace and prepended to the prompt in a deterministic labeled format. The exact delimiter text is implementation-defined. Example (informative):

```
--- metrics.json ---
<contents>

--- logs.json ---
<contents>

---

<prompt text>
```

The runner writes the assembled prompt to a temporary file and passes it to the agent via the command template.

### 7.2 Run Status

A run has one of these statuses:

| Status | Meaning |
|---|---|
| `running` | Execution in progress |
| `completed` | All steps succeeded (including `failed-continued` steps) |
| `partial` | At least one `on_failure: stop` step failed; remaining dependents were skipped |
| `failed` | A critical error prevented execution (e.g., invalid workflow, workspace creation failure) |
| `aborted` | Budget exceeded or user aborted |

### 7.3 Failure Propagation

When a step fails and `on_failure` is `stop` (the default):
1. The step is marked `failed`.
2. All transitive dependents are marked `skipped`.
3. Independent steps on the same parallel level continue.
4. The run completes with status `partial`.

When a step fails and `on_failure` is `continue` [Level 2]:
1. The step is marked `failed-continued`.
2. A fallback envelope is written as JSON to the step's primary output path:
   ```json
   { "_failed": true, "_error": "<error message>", "_step_id": "<step-id>" }
   ```
3. If the step declares `output_schema` and its structured-output path differs from the primary output path (§7.6), the same fallback envelope JSON MUST also be written to the structured-output path.
4. Dependent steps still run — they receive fallback artifact(s) as input.
5. The run status is `completed` as long as all `on_failure: stop` steps succeeded.

### 7.4 Retry [Level 2]

```yaml
retry:
  max_attempts: number           # 1–10. 1 = no retries.
  backoff: exponential | linear | fixed
```

Backoff delays:
- **exponential:** 1s, 2s, 4s, 8s, ...
- **linear:** 1s, 2s, 3s, 4s, ...
- **fixed:** 1s, 1s, 1s, ...

The step is re-executed from scratch on each attempt. Previous attempt output is discarded. If all attempts fail, the step result is the last failure. Retry applies to both run and agent steps.

### 7.5 Resume [Level 2]

A Resilience-conformant runner MUST support resuming a run from a specific top-level template step ID. The external resume interface (CLI flags, API fields) is implementation-defined. When resuming:
- All steps before the specified resume target are treated as already completed.
- The workspace MUST contain their output files from a previous run.
- Execution begins at the specified resume target and continues normally.

Resume behavior for compositional steps:
- If resuming at a `parallel`, `for_each`, or `branch` step, the runner MUST resume from persisted compositional progress metadata so completed concrete executions are not re-executed.
- For resumed `parallel` and `for_each` steps, only unfinished concrete executions are scheduled.
- For a resumed `branch` step, if branch selection was already decided in the prior run, the runner MUST continue within that chosen branch (it MUST NOT re-select using potentially changed workspace data).
- If required compositional progress metadata cannot be recovered, the runner MUST fail the resume operation with a recoverability error unless the user explicitly requested a restart run.
- If resuming at a `loop` step, the runner MUST resume from the persisted loop cursor (current iteration number and current position within the loop body), not by restarting from iteration 1.
- Completed loop-body step executions from prior iterations MUST NOT be re-executed on resume unless the user explicitly requested a restart run.
- If the persisted cursor points between iterations, the runner MUST resume by evaluating `loop.condition` for the next iteration.
- If the loop cursor cannot be recovered (for example, missing metadata), the runner MUST fail the resume operation with a recoverability error instead of silently restarting the loop.

### 7.6 Structured Output Validation

When a step specifies `output_schema`:
- For **agent steps**: the schema is communicated to the agent (via `{output_schema}` placeholder and/or `AGENT_OUTPUT_SCHEMA` env var). Structured JSON MUST be read from `AGENT_STRUCTURED_OUTPUT` (§4.2, §4.3). The runner writes the text output file from `result` and a structured-output file from validated structured JSON.
- For **run steps**: the runner reads the output file as JSON and validates it against the schema.
- If validation fails, the step fails and is handled by normal `on_failure` semantics (§7.3).
- For **agent steps**, any of the following are validation failures: missing `AGENT_STRUCTURED_OUTPUT` file, empty file, invalid JSON, or schema mismatch.

Structured-output file path:
- For **agent steps**: when `output_schema` is set, `output` MUST NOT end with `.json` (§5.1). The structured-output path is the same path with extension replaced by `.json` (e.g., `problems.md` → `problems.json`).
- For **run steps**: if `output` ends with `.json`, the structured-output path is exactly `output`; otherwise it is the same path with extension replaced by `.json`.
- For **for-each steps with directory output** (`output` ends with `/`): each item uses the per-item basename from §5.6 (`001`, `002`, ...). The structured-output path is `<basename>.json` for that item.

File-writing rules:
- For **agent steps**, the runner MUST write validated JSON loaded from `AGENT_STRUCTURED_OUTPUT` to the structured-output path.
- For **run steps**, if the structured-output path differs from `output`, the runner MUST write the validated JSON to the structured-output path. If the paths are the same, no additional file is required.
- For **failed-continued steps** with `output_schema`, the runner MUST write the fallback envelope JSON to the structured-output path (and to the primary output path per §7.3).

The structured-output file is what downstream `for_each` and `branch` steps read.

### 7.7 Loop Semantics [Level 1]

Loop execution is pre-condition based:
1. Set `iteration = 1`.
2. Evaluate `loop.condition` using the loop context defined in §5.8 (and `loop.source` JSON if configured).
3. If false, mark the loop step `completed` and continue to the next top-level step.
4. If true, execute `loop.body` once (as a normal step list in the current workspace).
5. Increment `iteration` and repeat from step 2.

Additional rules:
- The loop body shares the same workspace as the parent workflow step.
- The condition MUST be re-evaluated before each iteration using current workspace data.
- `loop.max_iterations` is a hard safety bound. If the loop would require another iteration beyond that bound, the loop step fails.
- Step IDs inside a loop body are template IDs; metadata for concrete executions MUST be disambiguated by iteration number.
- Step retries and `on_failure` semantics apply to loop-body leaf steps exactly as they do outside loops (§7.3, §7.4).
- If a loop-body step fails with `on_failure: stop` (including after retries), loop execution stops immediately, remaining steps in that iteration are skipped by normal failure propagation, and the loop step is marked `failed`.
- If a loop-body step fails with `on_failure: continue`, the loop iteration continues with fallback output semantics (§7.3), and the next condition evaluation occurs after the iteration body completes.
- A loop step is marked `completed` only when the condition evaluates to false; it is marked `failed` on iteration-limit or unrecovered body failure.

## 8. Workspace

Each run gets an isolated workspace directory. All step outputs are written here. The workspace is the sole communication channel between steps.

A conformant runner MUST:
- Create an isolated workspace directory per run.
- Record **run metadata** including: run ID, workflow name, inputs provided, start time, end time, final status, and total cost.
- Record **step metadata** for each concrete execution including: template step ID, concrete step type (`run`, `agent`, `parallel`, `for_each`, `branch`, or `loop`), status, output path (if any), error message (if any), duration, and cost (for agent steps).
- For concrete executions inside `for_each` and `loop`, metadata MUST include disambiguators (`for_each.index` and/or `loop.iteration`) so repeated template IDs are uniquely identifiable.
- Preserve a copy of the workflow definition and the inputs provided to the run.
- If the observability profile is enabled, persist agent-step artifacts per §10.

The internal layout of the workspace (directory structure, metadata file format) is implementation-defined.

## 9. Budget [Level 3]

### 9.1 Declaration

```yaml
defaults:
  max_budget_usd: number         # Per agent step

budget:
  max_total_usd: number          # Entire run — halt if exceeded
  warn_at_usd: number            # Emit warning when crossed
```

### 9.2 Semantics

- **Per-step budget** (`max_budget_usd`): passed to the agent via the command template and/or environment variable. Enforcement is delegated to the agent — the runner communicates the limit but the agent is responsible for staying within it.
- **Cumulative cost**: the runner tracks total cost by summing agent-reported cost fields from §4.3 (`cost_usd`, `total_cost_usd`, `costUsd`, `totalCostUsd`). If an agent does not report cost, its cost is 0.
- **Halt threshold** (`max_total_usd`): after each step completes, the runner checks cumulative cost. If it exceeds the threshold, the run enters `aborted` state:
  - No new steps MUST be scheduled.
  - The runner MAY attempt best-effort cancellation of in-flight steps.
  - If in-flight steps cannot be cancelled, they MAY finish; no downstream dependents are started.
  - Final run status is `aborted`.
- **Warning threshold** (`warn_at_usd`): when cumulative cost exceeds this value, the runner MUST emit a warning. Execution continues.

## 10. Optional Observability Profile

This profile is enabled when `observability.persist_agent_steps: true` (§5.1). It is optional for runners, but if enabled in a workflow and supported by the runner, the following requirements apply.

For each agent step attempt (including retries), the runner MUST persist analysis artifacts under `observability.path` (default `_observability`) inside the workspace.

Minimum persisted artifacts per attempt:
- Step/run identifiers, attempt number, start/end timestamps, duration, and status.
- Effective agent settings (`model`, `max_turns`, `max_budget_usd`, `allowed_tools`, `system_prompt`).
- Input file list used for prompt assembly.
- Assembled prompt text.
- Raw stdout and raw stderr from agent invocation.
- Authoritative payload source (`stdout` or `AGENT_OUTPUT`) and raw payload bytes.
- Parsed contract fields when present (`result`, `structured`, cost aliases, turn-count aliases, `is_error`).

Additional requirements:
- Persistence MUST happen for both success and failure paths.
- Artifacts from different attempts MUST NOT overwrite each other.
- The runner SHOULD support redaction of sensitive values in persisted artifacts.

## 11. Decisions on Prior Open Questions

1. **`on_failure: continue` custom fallback values (explained).**
   - **Solution A: fixed fallback envelope only (current spec).**
     Consequences: simplest and most portable; downstream always has a predictable failure shape; less ergonomic when callers want domain-specific defaults.
   - **Solution B: per-step custom fallback value in workflow YAML.**
     Consequences: more ergonomic for workflow authors; increases validation surface; can create portability drift across runners.
   - **Solution C: schema-aware auto-generated fallback.**
     Consequences: strongest downstream type compatibility; highest implementation complexity; harder to keep deterministic across runners.
   - **Decision for this spec version:** keep Solution A as normative behavior.
   - **Policy:** the core specification will not add custom fallback fields until there are at least 2 independent implementations and 2-3 concrete workflow patterns demonstrating repeated need.
   - **Implementation guidance:** libraries/runners MAY offer custom fallback helpers as non-portable extensions.

2. **Workflow composition (workflow calling workflow).**
   - **Decision:** required direction; this should be added in a follow-up spec revision.
   - **Current status in this version:** not yet standardized in the normative schema/semantics; implementations MAY provide composition as an extension.

3. **Streaming output from agent steps.**
   - **Decision:** out of scope for this specification.

4. **Run step output channel (`stdout` vs file).**
   - **Decision:** keep file-based output. Run-step stdout is not the step output channel.

5. **Agent presets.**
   - **Decision:** not part of the core spec. Presets MAY be added by implementation libraries as optional, non-portable conveniences.

---

## Appendix A: Agent Configuration Examples

*This appendix is informative, not normative.*

```yaml
# Claude Code via wrapper script (recommended)
# The wrapper reads {prompt_file}, calls `claude`, and returns contract JSON.
# Optional settings are available via AGENT_* environment variables.
agent:
  command: ./scripts/claude-code-agent.sh {prompt_file} {output}

# CLI with explicit prompt-file argument
agent:
  command: >-
    my-agent run
    --prompt-file {prompt_file}
    --output {output}
    --model {model}
    --max-turns {max_turns}
    --max-budget-usd {max_budget_usd}
    --system-prompt {system_prompt}
    --allowed-tools {allowed_tools}
    --output-format json

# Custom wrapper script
agent:
  command: ./scripts/agent.sh {prompt_file} {output}

# Any CLI that reads a prompt file and writes JSON to stdout
agent:
  command: >-
    my-agent run
    --prompt-file {prompt_file}
    --model {model}
    --output {output}
```

## Appendix B: Example Workflows

*This appendix is informative, not normative.*

### B.1 Pure Agent Workflow (Dialectical Diagnosis)

All steps are AI reasoning. Demonstrates parallel research, structured output, for-each fan-out, and synthesis.

```yaml
name: Deep Diagnosis
description: >
  Dialectical diagnosis: research → problems → causes →
  verification → claims → challenges → verdict.

inputs:
  customer_id:
    type: string
    required: true
  deployment_url:
    type: string
    required: true

workspace: ./.orchestrator-run/${{ run_id }}

agent:
  command: >-
    my-agent run
    --prompt-file {prompt_file}
    --output {output}
    --model {model}
    --max-turns {max_turns}
    --max-budget-usd {max_budget_usd}
    --allowed-tools {allowed_tools}
    --output-format json

defaults:
  model: sonnet
  max_turns: 20
  max_budget_usd: 2.00
  allowed_tools: [Bash, Read, Glob, Grep, WebFetch]

steps:
  - id: research
    parallel:
      - id: o11y
        prompt: |
          Run observability diagnosis for customer ${{ inputs.customer_id }}.
          Summarize all anomalies, errors, and warnings.
        output: o11y.md

      - id: page-analysis
        prompt: |
          Visit ${{ inputs.deployment_url }} and analyze page structure,
          client-side errors, performance metrics, and network waterfall.
        output: page-analysis.md

      - id: billing
        prompt: |
          Analyze billing for customer ${{ inputs.customer_id }}.
          Summarize plan, usage, limits, overages, and anomalies.
        output: billing.md

  - id: consolidate
    prompt: |
      Consolidate these research documents into a single cohesive
      research summary. Preserve all data points. Do not editorialize.
    input: [o11y.md, page-analysis.md, billing.md]
    output: research.md

  - id: extract-problems
    prompt: |
      Extract all distinct problems from this research.
      Each problem should be self-contained with enough context
      to investigate independently.
    input: research.md
    output: problems.md
    output_schema:
      type: object
      properties:
        problems:
          type: array
          items:
            type: object
            properties:
              id: { type: string }
              title: { type: string }
              description: { type: string }
              severity: { type: string, enum: [critical, high, medium, low] }
            required: [id, title, description, severity]
      required: [problems]

  - id: find-causes
    for_each:
      source: problems.md
      items: problems
      as: problem
    parallel: true
    prompt: |
      List all possible causes for this problem:
      **${{ item.title }}**
      ${{ item.description }}
    output: causes/

  - id: merge-causes
    prompt: |
      Merge all cause files into a single deduplicated list.
      Group related causes. Preserve original problem references.
    input: causes/*.md
    output: causes.md
    output_schema:
      type: object
      properties:
        causes:
          type: array
          items:
            type: object
            properties:
              id: { type: string }
              cause: { type: string }
              problem_ids: { type: array, items: { type: string } }
              confidence: { type: string, enum: [high, medium, low] }
            required: [id, cause, problem_ids]
      required: [causes]

  - id: verify-causes
    for_each:
      source: causes.md
      items: causes
      as: cause
    parallel: true
    prompt: |
      Verify whether this cause is responsible for the associated problems.
      Back every claim with specific data points.

      Cause: ${{ item.cause }}
      Related problems: ${{ item.problem_ids }}
    max_turns: 30
    output: cause-data/

  - id: compile-claims
    prompt: |
      Compile all verified cause data into data-backed claims.
      Each claim must reference specific data points.
      Discard causes that could not be verified.
    input: cause-data/*.md
    output: claims.md
    output_schema:
      type: object
      properties:
        claims:
          type: array
          items:
            type: object
            properties:
              id: { type: string }
              claim: { type: string }
              evidence: { type: array, items: { type: string } }
              problem_ids: { type: array, items: { type: string } }
            required: [id, claim, evidence]
      required: [claims]

  - id: challenge-claims
    for_each:
      source: claims.md
      items: claims
      as: claim
    parallel: true
    prompt: |
      I believe the following claim is NOT true.
      Find evidence for why this claim is wrong.

      Claim: "${{ item.claim }}"
      Evidence for: ${{ item.evidence }}
    max_turns: 30
    output: antithesis/

  - id: verdict
    prompt: |
      Compare each claim against its antithesis.
      For each claim determine: CONFIRMED, REFUTED, or INCONCLUSIVE.

      Produce a final diagnosis with:
      1. Root causes (confirmed claims only)
      2. Recommended actions
      3. Claims that need further investigation
    input: [claims.md, antithesis/*.md]
    output: verdict.md
```

### B.2 Mixed Run + Agent Workflow (Data Pipeline, Hard Validation Gate)

Most steps are shell commands. One agent step generates the report only on the `then` path after validation passes.

```yaml
name: Customer Report
description: >
  Data pipeline: parallel data collection, validation gate,
  AI-generated report, save and track.

inputs:
  team_id:
    type: string
    required: true
  report_date:
    type: string
    default: "today"

workspace: ./.orchestrator-run/${{ run_id }}

agent:
  command: >-
    my-agent run
    --prompt-file {prompt_file}
    --output {output}
    --model {model}
    --max-turns {max_turns}
    --output-format json

defaults:
  model: sonnet

steps:
  - id: collect-data
    parallel:
      - id: metrics
        run: ./steps/fetch-metrics.sh
        env: { TEAM_ID: "${{ inputs.team_id }}" }
        output: metrics.json

      - id: timeline
        run: ./steps/fetch-timeline.sh
        env: { TEAM_ID: "${{ inputs.team_id }}" }
        output: timeline.json
        on_failure: continue

      - id: issues
        run: ./steps/fetch-issues.sh
        env: { TEAM_ID: "${{ inputs.team_id }}" }
        output: issues.json
        on_failure: continue

  - id: validate
    run: ./steps/check-data-sufficiency.sh
    input: [metrics.json, timeline.json, issues.json]
    output: validation.json

  - id: check-viable
    branch:
      source: validation.json
      condition: "viable === true"
      then:
        - id: generate-report
          prompt: |
            Generate a comprehensive customer health report based on the data provided.
          input: [metrics.json, timeline.json, issues.json]
          output: report.md
          max_turns: 20

        - id: finalize
          parallel:
            - id: save-report
              run: ./steps/save-report.sh
              env: { REPORT_DATE: "${{ inputs.report_date }}" }
              input: report.md
              output: report-url.json

            - id: track-run
              run: ./steps/track-run.sh
              input: [report.md, metrics.json]
              output: tracking.json
              on_failure: continue
      else:
        - id: abort
          run: echo '{"aborted":true,"reason":"Insufficient data"}' > $ORCHESTRATOR_OUTPUT
          output: abort.json
```

### B.3 Hybrid Workflow (For-Each Investigation)

Shell command for data fetching, agent for analysis, for-each with concurrency limit.

```yaml
name: Traffic Investigation
description: >
  Fetch traffic data, analyze with AI, deep-dive each concern.

inputs:
  team_id:
    type: string
    required: true
  timeframe:
    type: string
    default: "7d"

workspace: ./.orchestrator-run/${{ run_id }}

agent:
  command: >-
    my-agent run
    --prompt-file {prompt_file}
    --output {output}
    --model {model}
    --max-turns {max_turns}
    --max-budget-usd {max_budget_usd}
    --allowed-tools {allowed_tools}
    --output-format json

defaults:
  model: sonnet
  max_turns: 15
  max_budget_usd: 3.00
  allowed_tools: [Bash, Read, WebFetch]

steps:
  - id: fetch-traffic
    run: ./steps/fetch-traffic.sh
    env:
      TEAM_ID: "${{ inputs.team_id }}"
      TIMEFRAME: "${{ inputs.timeframe }}"
    output: traffic.json

  - id: analyze-patterns
    prompt: |
      Analyze this traffic data for anomalies, bot patterns,
      and suspicious activity. Identify the top concerns.
    input: traffic.json
    output: analysis.md
    output_schema:
      type: object
      properties:
        concerns:
          type: array
          items:
            type: object
            properties:
              id: { type: string }
              type: { type: string }
              severity: { type: string }
              description: { type: string }
            required: [id, type, severity, description]
      required: [concerns]

  - id: investigate
    for_each:
      source: analysis.md
      items: concerns
      as: concern
    parallel: 3
    prompt: |
      Deep-dive into this traffic concern:

      **${{ item.type }}** (severity: ${{ item.severity }})
      ${{ item.description }}

      Include specific IPs, user agents, geographic patterns.
    max_turns: 25
    output: investigations/

  - id: verdict
    prompt: |
      Compile all findings. For each concern:
      confirmed, false positive, or needs escalation.
      Include recommended mitigation steps.
    input: investigations/*.md
    output: verdict.md
```

## Appendix C: CLI Extensions

*This appendix is informative, not normative.*

Runners MAY provide non-normative CLI conveniences that do not alter workflow semantics.

Example extension:

`orchestrate run ... --print-output [selector]`

Supported selectors in this implementation:
- `last-agent` (default when `--print-output` has no explicit value)
- `last-leaf`
- `step:<id>`
- `file:<workspace-relative-path>`

This extension only controls what content is printed to terminal after the run. It does not change execution order, step contracts, or conformance semantics.
