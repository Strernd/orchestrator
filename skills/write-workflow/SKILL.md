---
name: write-workflow
description: Write spec-conformant orchestrator workflow YAML from user requirements. Agent-agnostic by default. Always anchor decisions to `SPEC.md` in this repository.
metadata:
  author: local
  version: "1.9"
---

## Purpose

Create or revise workflow YAML files that conform to this repo's spec while remaining agent-agnostic.

## Source of Truth

Before writing any workflow, read:

- `references/SPEC.md`

If further information is needed while drafting or validating a workflow, continue consulting:

- `references/SPEC.md`

If there is any conflict between this skill and other guidance, follow `SPEC.md`.

## Agent-Agnostic Rules (Required)

1. Do not assume a vendor-specific agent runtime.
2. Do not hardcode provider-specific model names unless the user explicitly requests them.
3. Prefer generic `agent.command` templates with spec placeholders:
   - `{prompt_file}`
   - `{output}`
   - `{model}`
   - `{max_turns}`
   - `{max_budget_usd}`
   - `{system_prompt}`
   - `{allowed_tools}`
   - `{output_schema}`
4. Keep prompts, tool names, and defaults portable unless user requirements demand provider-specific behavior.
5. Prefer built-in `agent.adapter` values when available over long inline shell command templates.

## Command Compatibility Guardrails (Required)

1. Never assume a specific agent CLI supports generic flags.
2. If the user requests a specific runtime/alias, first check for a built-in `agent.adapter` and use it when available.
3. Optional placeholders (`{model}`, `{max_turns}`, `{max_budget_usd}`, `{system_prompt}`, `{allowed_tools}`, `{output_schema}`) must be standalone argv tokens. Do not place them inside quoted shell scripts.
4. If no adapter exists and `agent.command` is wrapped in a shell command string (`sh -lc`, `fish -ic`, etc.), keep only required placeholders (`{prompt_file}`, `{output}`) outside the quoted script and pass optional settings via environment variables (`AGENT_MODEL`, `AGENT_MAX_TURNS`, `AGENT_MAX_BUDGET_USD`, `AGENT_SYSTEM_PROMPT`, `AGENT_ALLOWED_TOOLS`, `AGENT_OUTPUT_SCHEMA`).
5. For Claude CLI specifically (`claude` or a wrapper), do not use `--prompt-file`/`--output` flags unless explicitly confirmed available.
6. When passing prompt text as a positional argument to CLI agents, insert `--` before the prompt argument so prompt content starting with `-` is not parsed as an option.
7. If the user wants to use a shell function/alias as the adapter binary, route through the shell executable and pass a `--` separator in shell args so agent flags are not parsed as shell flags.
8. When a step uses `output_schema`, make the prompt explicitly request the schema root shape (for example, "return a JSON object with key `scenarios` containing an array"), not just a bare list.

## Operational Learnings (Required)

Apply these patterns when generating or revising workflows:

1. Do not hardcode user-specific shell aliases/functions as if they were binaries. If a command is only defined in Fish config, it is not directly spawnable.
2. For Fish function wrappers, use:
   - `bin: fish`
   - `args: ["-ic", "<function> $argv", "--"]`
   The trailing `--` is required so adapter flags are not parsed as Fish flags.
3. For Claude runtime, prefer `agent.adapter.name: claude-code`. Do not invent unsupported flags such as `--prompt-file` or `--output`.
4. Do not manually add adapter-owned flags (for example Claude adapter permission/JSON flags) in workflow `args` unless there is a proven override need.
5. When `output_schema` is set, the agent must write structured JSON compatible with the schema to `AGENT_STRUCTURED_OUTPUT`. Plain prose-only responses are invalid for that step.
6. `for_each` fan-out requires structured data (JSON or structured sidecar). Markdown-only source is not sufficient under the current spec.
7. If a run is resumed with `--resume-from`, the runner uses the workflow snapshot in `<workspace>/_meta/workflow.yaml`. Workflow edits made after that run started are not applied on resume.
8. After changing adapter config, prompts, or schemas, prefer starting a fresh run instead of resuming an old run.
9. Before finalizing a runtime-specific example, verify CLI flag support from the local help output (`<command> --help`) rather than assuming common flags.
10. For `output_schema` steps, write structured JSON to `AGENT_STRUCTURED_OUTPUT` (file channel). Do not rely on stdout `structured` fields; the runner uses file-based structured data.

## Workflow Authoring Checklist

Use this checklist every time:

1. Define `name`, optional `description`, and `inputs` with explicit types/defaults.
2. Keep `workspace`, `input`, `output`, `for_each.source`, `branch.source`, and `loop.source` workspace-relative.
3. Ensure each leaf step has exactly one of `run` or `prompt`.
4. For agent steps, include `agent.command` or `agent.adapter`; if using `agent.command`, ensure placeholder usage follows the spec token rules.
5. Use `output_schema` only when structured validation is needed; avoid `.json` primary output for agent steps with `output_schema`.
6. For `for_each` non-directory outputs, ensure interpolated outputs are unique per item.
7. Use `on_failure`, `retry`, `approve`, and budget fields intentionally and consistently.
8. Ensure branch/loop conditions use supported expression syntax only.
9. Ensure composition semantics (`parallel`, `for_each`, `branch`, `loop`) match intended execution order.
10. Validate workflow with `orchestrate validate <workflow>` after authoring or edits.
11. For steps with `output_schema`, verify the expected root type in prompt text matches schema (`object` vs `array`) to avoid runtime validation failures.

## Output Contract

When asked to produce a workflow:

1. Return complete YAML.
2. Include only fields required by the use case.
3. Keep examples deterministic and portable.
4. If assumptions are needed, state them briefly before the YAML.

## Agent-Agnostic Starter

Use this as a baseline when no provider is specified:

```yaml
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
    --output-schema {output_schema}
```

## Built-In Adapters

Use these when the user requests Codex or Claude Code runtimes:

```yaml
agent:
  adapter:
    name: claude-code
```

Optional alias/bin override:

```yaml
agent:
  adapter:
    name: claude-code
    bin: my-claude-wrapper
```

Fish function/alias wrapper:

```yaml
agent:
  adapter:
    name: claude-code
    bin: fish
    args:
      - -ic
      - '<alias-name> $argv'
      - --
```

Codex adapter:

```yaml
agent:
  adapter:
    name: codex
```
