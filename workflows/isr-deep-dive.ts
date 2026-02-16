import { workflow } from "../src/index.js";

export default workflow("Next.js ISR Deep Dive")
  .description(
    "Research Next.js ISR documentation, generate 4 real-world use cases, create code examples for each, and produce a Slidev presentation.\n"
  )
  .inputs({})
  .workspace("./.orchestrator-run/${{ run_id }}")
  .agent({
    adapter: {
      name: "claude-code",
    },
  })
  .defaults({
    max_turns: 15,
    max_budget_usd: 10.0,
  })
  .steps((s) => [
    s.agent("research-isr", {
      timeout: 900,
      prompt: `Research the Next.js Incremental Static Regeneration (ISR)
documentation on a high level. Cover:

- What ISR is and how it works
- The revalidate API (time-based and on-demand)
- How ISR works with the Next.js App Router
- Configuration options and caching behavior
- Limitations and caveats
- Best practices

Produce a comprehensive, well-structured reference document.`,
      output: "isr-docs.md",
    }),
    s.agent("extract-scenarios", {
      timeout: 600,
      prompt: `Based on this ISR documentation, identify exactly 4 distinct,
real-world scenarios where ISR is the ideal rendering strategy.

Each scenario should be meaningfully different. For each,
explain why ISR is the right choice over SSR, SSG, or
client-side rendering.

Structured output requirements:
- Return a JSON object at the root (not a bare array).
- Use the top-level key \`scenarios\`.
- \`scenarios\` must be an array with exactly 4 objects.
- Each object must include: id, title, description, why_isr.`,
      input: "isr-docs.md",
      output: "scenarios.md",
      output_schema: {
        type: "object",
        properties: {
          scenarios: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                title: { type: "string" },
                description: { type: "string" },
                why_isr: { type: "string" },
              },
              required: ["id", "title", "description", "why_isr"],
            },
          },
        },
        required: ["scenarios"],
      },
    }),
    s.forEach("write-usecases")
      .source({
        source: "scenarios.md",
        items: "scenarios",
        as: "scenario",
      })
      .parallel(true)
      .agent({
        timeout: 900,
        prompt: `Write a detailed use case document for the following ISR scenario.

**\${{ scenario.title }}**
\${{ scenario.description }}

Why ISR: \${{ scenario.why_isr }}

Include:
- Detailed problem statement
- Why ISR solves it better than alternatives
- Architecture overview
- Revalidation strategy (time-based vs on-demand, and why)
- Edge cases and considerations`,
        output: "usecases/",
      }),
    s.forEach("write-code-examples")
      .source({
        source: "scenarios.md",
        items: "scenarios",
        as: "scenario",
      })
      .parallel(true)
      .agent({
        timeout: 1200,
        input: "usecases/*.md",
        prompt: `You are given use case documents as input context. Find the one
matching this scenario and create a complete Next.js code example.

**\${{ scenario.title }}**
\${{ scenario.description }}

The code must use the Next.js App Router and include:
- The page component with proper data fetching
- The revalidation configuration (export const revalidate or
  revalidateTag/revalidatePath for on-demand)
- Any API routes needed (e.g. for on-demand revalidation webhooks)
- TypeScript types

Write clean, well-commented code with realistic data structures.
Format as a single markdown doc with clearly labeled code blocks
for each file path (e.g. \`\`\`tsx title="app/products/[id]/page.tsx").`,
        output: "code-examples/",
      }),
    s.agent("create-presentation", {
      timeout: 1200,
      prompt: `Read all files in usecases/ and code-examples/ from the current
working directory.

Use /vslides to create a Slidev presentation with these slides:

1. Title slide: "Next.js ISR Deep Dive"
2. Overview slide: what ISR is and how it works
3-10. For each of the 4 scenarios, two slides:
    - One slide explaining the use case and why ISR fits
    - One slide with the key code snippet from that scenario
11. Closing slide: "When to choose ISR" - a decision framework
    comparing ISR vs SSR vs SSG vs client-side

Make it polished, technical, and visually clean.`,
      input: ["usecases/*.md", "code-examples/*.md"],
      output: "presentation.md",
      max_turns: 25,
      allowed_tools: ["Bash", "Read", "Write", "Glob", "Grep", "Skill"],
    }),
  ]);
