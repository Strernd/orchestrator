import { workflow } from "../src/index.js";

export default workflow("Sonnet Quick Sanity")
  .description("Fast smoke test for Claude Sonnet adapter + agent pipeline.")
  .inputs({})
  .workspace("./.orchestrator-run/${{ run_id }}")
  .agent({
    adapter: {
      name: "claude-code",
    },
  })
  .defaults({
    model: "sonnet",
    max_turns: 4,
    max_budget_usd: 2.0,
  })
  .steps((s) => [
    s.run("seed-brief", {
      run: () => `cat > "$ORCHESTRATOR_OUTPUT" <<'EOF'
Product: Team Notes Assistant
Audience: Internal engineering teams
Problem: Meeting notes are scattered; decisions get lost.
Constraints:
- MVP in 6 weeks
- 1 full-stack engineer, 1 designer
- Must integrate with Slack
EOF
`,
      output: "brief.md",
    }),
    s.agent("analyze-brief", {
      timeout: 240,
      input: "brief.md",
      prompt: `Analyze this brief and provide:
1) Top 3 product risks
2) Top 3 MVP scope cuts
3) A 6-week execution outline (weekly bullets)

Keep it concise and practical.`,
      output: "analysis.md",
    }),
    s.agent("draft-update", {
      timeout: 240,
      input: "analysis.md",
      prompt: `Turn this into a stakeholder update with:
- One short paragraph summary
- Bullet list of risks
- Bullet list of next steps

Keep it under 220 words.`,
      output: "update.md",
    }),
  ]);
