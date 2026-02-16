# @vercel/orchestrator

Deterministic workflow orchestration for AI agent tasks.

`orchestrate` runs YAML workflows with run steps, agent steps, and composition primitives (`parallel`, `for_each`, `branch`, `loop`) while keeping file-based contracts between steps.

## Requirements

- Node.js 20+
- An installed agent runtime if your workflow uses agent steps (for example `claude` or `codex`)

## Quickstart

```bash
npm install
npm run build
npm link
```

Then verify the CLI is available:

```bash
orchestrate --help
```

## Run Examples

Validate the bundled examples:

```bash
orchestrate validate workflows/sonnet-quick-sanity.yaml
orchestrate validate workflows/isr-deep-dive.yaml
```

Run the fast sanity workflow:

```bash
orchestrate run workflows/sonnet-quick-sanity.yaml
```

Run the ISR deep-dive workflow:

```bash
orchestrate run workflows/isr-deep-dive.yaml
```

Print final output directly:

```bash
orchestrate run workflows/sonnet-quick-sanity.yaml --print-output
```

## TypeScript DSL

Author workflows in TypeScript and either run directly or compile to YAML:

```bash
# Run directly (no pre-compilation step)
orchestrate run workflows/my-workflow.ts
orchestrate validate workflows/my-workflow.ts

# Or compile to YAML
orchestrator compile workflows/my-workflow.ts --out workflows/my-workflow.yaml
# alias: orchestrate compile ...
```

See `docs/typescript-dsl.md` for authoring and migration examples.

## Agent Runtime Configuration

Workflows can define either `agent.command` or `agent.adapter`.

### Built-in adapters

```yaml
agent:
  adapter:
    name: claude-code
```

```yaml
agent:
  adapter:
    name: codex
```

### Use a local alias/wrapper binary

If your machine exposes a wrapper command as a real executable, override `bin`:

```yaml
agent:
  adapter:
    name: claude-code
    bin: claude-vercel
```

### Use a Fish function (not directly spawnable)

If `claude-vercel` only exists as a Fish function in `config.fish`, route through Fish:

```yaml
agent:
  adapter:
    name: claude-code
    bin: fish
    args:
      - -ic
      - 'claude-vercel $argv'
      - --
```

## Permissions Flags

For the `claude-code` adapter, orchestrator adds adapter-owned flags automatically, including `--dangerously-skip-permissions`.

- You should not add this flag manually in workflow YAML for `agent.adapter.name: claude-code`.
- If you use `agent.command` directly, include whatever flags your runtime requires in that command template.

## Structured Output

When a step sets `output_schema`, the agent must write structured JSON to the file path in `AGENT_STRUCTURED_OUTPUT`.

- Text output still comes from the normal agent payload (`result`) and is written to the step `output` file.
- The runner validates `AGENT_STRUCTURED_OUTPUT` JSON against `output_schema` and writes the normalized structured sidecar (`<output>.json`).

## Development

```bash
npm test
npm run typecheck
npm run build
```

## License

MIT
