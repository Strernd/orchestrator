# TypeScript DSL Authoring

Use the DSL to author workflows in TypeScript, then compile to YAML for execution.

## Authoring Flow

1. Create a workflow module (for example `workflows/sonnet-quick-sanity.ts`).
2. Export a default DSL workflow builder.
3. Run or validate directly from TypeScript (no pre-compilation step required):

```bash
orchestrate validate workflows/sonnet-quick-sanity.ts
orchestrate run workflows/sonnet-quick-sanity.ts
```

4. Or compile to YAML when needed:

```bash
orchestrator compile workflows/sonnet-quick-sanity.ts --out workflows/sonnet-quick-sanity.yaml
# alias: orchestrate compile ...
```

5. Validate/run the compiled YAML:

```bash
orchestrator validate workflows/sonnet-quick-sanity.yaml
orchestrator run workflows/sonnet-quick-sanity.yaml
```

## Minimal Example

```ts
import { workflow } from "@vercel/orchestrator";

export default workflow("Quick Sanity")
  .agent({
    adapter: { name: "claude-code" },
  })
  .steps((s) => [
    s.run("seed-brief", {
      run: () => "echo 'Brief' > $ORCHESTRATOR_OUTPUT",
      output: "brief.md",
    }),
    s.agent("analyze-brief", {
      input: "brief.md",
      prompt: "Summarize the brief in 3 bullets.",
      output: "analysis.md",
    }),
  ]);
```

## Migration Example (YAML -> DSL)

YAML:

```yaml
steps:
  - id: write-usecases
    for-each:
      source: scenarios.md
      items: scenarios
      as: scenario
    parallel: true
    prompt: "Write for ${{ scenario.title }}"
    output: usecases/
```

DSL:

```ts
steps((s) => [
  s.forEach("write-usecases")
    .source({
      source: "scenarios.md",
      items: "scenarios",
      as: "scenario",
    })
    .parallel(true)
    .agent({
      prompt: (ctx) => `Write for ${ctx.alias("title")}`,
      output: "usecases/",
    }),
]);
```

## Branch/Loop Example

```ts
import { cond, loopVar, refStructured } from "@vercel/orchestrator";

steps((s) => [
  s.branch("decide")
    .source(refStructured("extract"))
    .condition(cond`steps.extract.output != ""`)
    .then((b) => [
      b.run("apply", {
        run: "echo apply > $ORCHESTRATOR_OUTPUT",
        output: "apply.txt",
      }),
    ])
    .done(),
  s.loop("retry")
    .condition(cond`${loopVar("iteration")} < 3`)
    .maxIterations(5)
    .body((l) => [
      l.run("attempt", {
        run: "echo try > $ORCHESTRATOR_OUTPUT",
        output: "attempt-${{ loop.iteration }}.txt",
      }),
    ])
    .done(),
]);
```

