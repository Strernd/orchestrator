import { workflow } from "../src/index.js";

export default workflow("Deep Customer Diagnosis")
  .description(
    "Full dialectical diagnosis: research \u2192 problems \u2192 causes \u2192 verification \u2192 claims \u2192 challenges \u2192 verdict. Uses adversarial claim/antithesis pattern to ensure only data-backed conclusions survive.\n"
  )
  .inputs({
    customer_id: {
      type: "string",
      required: true,
    },
    deployment_url: {
      type: "string",
      required: true,
    },
  })
  .workspace("./.orchestrator-run/${{ run_id }}")
  .agent({
    adapter: {
      name: "claude-code",
    },
  })
  .defaults({
    max_turns: 20,
    max_budget_usd: 10.0,
  })
  .steps((s) => [
    s.parallel("research", [
      s.agent("o11y", {
        prompt: `Run observability diagnosis for customer \${{ inputs.customer_id }}.
Summarize all anomalies, errors, and warnings.`,
        output: "o11y.md",
      }),
      s.agent("page-analysis", {
        prompt: `Visit \${{ inputs.deployment_url }} and analyze:
- Page structure and framework
- Client-side errors
- Performance metrics
- Network waterfall`,
        output: "page-analysis.md",
      }),
      s.agent("billing", {
        prompt: `Analyze billing for customer \${{ inputs.customer_id }}.
Summarize plan, usage, limits, overages, and anomalies.`,
        output: "billing.md",
      }),
    ]),
    s.agent("consolidate", {
      prompt: `Consolidate these research documents into a single
cohesive research summary. Preserve all data points
and specific values. Do not editorialize.`,
      input: ["o11y.md", "page-analysis.md", "billing.md"],
      output: "research.md",
    }),
    s.agent("extract-problems", {
      prompt: `Extract and list all distinct problems from this research.
Each problem should be self-contained with enough context
to investigate independently.`,
      input: "research.md",
      output: "problems.md",
      output_schema: {
        type: "object",
        properties: {
          problems: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                title: { type: "string" },
                description: { type: "string" },
                severity: {
                  type: "string",
                  enum: ["critical", "high", "medium", "low"],
                },
              },
              required: ["id", "title", "description", "severity"],
            },
          },
        },
        required: ["problems"],
      },
    }),
    s.forEach("find-causes")
      .source({
        source: "problems.md",
        items: "problems",
        as: "problem",
      })
      .parallel(true)
      .agent({
        prompt: `List all possible causes for this problem:

**\${{ problem.title }}**
\${{ problem.description }}`,
        output: "causes/",
      }),
    s.agent("merge-causes", {
      prompt: `Merge all cause files into a single deduplicated list.
Group related causes. Preserve original problem references.`,
      input: "causes/*.md",
      output: "causes.md",
      output_schema: {
        type: "object",
        properties: {
          causes: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                cause: { type: "string" },
                problem_ids: {
                  type: "array",
                  items: { type: "string" },
                },
                confidence: {
                  type: "string",
                  enum: ["high", "medium", "low"],
                },
              },
              required: ["id", "cause", "problem_ids"],
            },
          },
        },
        required: ["causes"],
      },
    }),
    s.forEach("verify-causes")
      .source({
        source: "causes.md",
        items: "causes",
        as: "cause",
      })
      .parallel(true)
      .agent({
        prompt: `Run observability queries to verify whether this cause
is responsible for the associated problems.
Back every claim with specific data points.

Cause: \${{ cause.cause }}
Related problems: \${{ cause.problem_ids }}`,
        max_turns: 30,
        output: "cause-data/",
      }),
    s.agent("compile-claims", {
      prompt: `Compile all verified cause data into data-backed claims.
Each claim must reference specific data points.
Discard causes that could not be verified.`,
      input: "cause-data/*.md",
      output: "claims.md",
      output_schema: {
        type: "object",
        properties: {
          claims: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                claim: { type: "string" },
                evidence: {
                  type: "array",
                  items: { type: "string" },
                },
                problem_ids: {
                  type: "array",
                  items: { type: "string" },
                },
              },
              required: ["id", "claim", "evidence"],
            },
          },
        },
        required: ["claims"],
      },
    }),
    s.forEach("challenge-claims")
      .source({
        source: "claims.md",
        items: "claims",
        as: "claim",
      })
      .parallel(true)
      .agent({
        prompt: `I believe the following claim is NOT true.
Find evidence with observability data for why this
claim is wrong. Try hard to disprove it.

Claim: "\${{ claim.claim }}"
Evidence for: \${{ claim.evidence }}`,
        max_turns: 30,
        output: "antithesis/",
      }),
    s.agent("verdict", {
      prompt: `Compare each claim against its antithesis.
For each claim determine: CONFIRMED, REFUTED, or INCONCLUSIVE.

Produce a final, data-backed diagnosis with:
1. Root causes (confirmed claims only)
2. Recommended actions
3. Claims that need further investigation`,
      input: ["claims.md", "antithesis/*.md"],
      output: "verdict.md",
    }),
  ]);
