import { workflow, ref } from "../../src/dsl/index.js";

workflow("Type Misuse")
  .steps((s) => [
    s.run("invalid-ref", {
      run: "echo nope > $ORCHESTRATOR_OUTPUT",
      input: ref(123),
      output: "invalid-ref.txt",
    }),

    s.run("missing-run", {
      output: "missing-run.txt",
    }),

    s.run("mixed-mode", {
      run: "echo mixed > $ORCHESTRATOR_OUTPUT",
      prompt: "not allowed",
      output: "mixed.txt",
    }),

    s.parallel("invalid-parallel", [
      s.branch("branch-child")
        .source("decision.json")
        .condition("true")
        .then((b) => [
          b.run("then-step", {
            run: "echo yes > $ORCHESTRATOR_OUTPUT",
            output: "yes.txt",
          }),
        ])
        .done(),
    ]),
  ]);
