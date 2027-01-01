import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildVectorDoc } from "../tools/gen-relay-pool-vectors.mjs";
import { runScenario, compareJson } from "./vectors/relay-pool-vector-lib.mjs";

const fileUrl = new URL("./vectors/relay-pool-vectors.json", import.meta.url);

test("relay-pool shared vectors file is freshly generated", () => {
  const current = readFileSync(fileUrl, "utf8");
  const fresh = JSON.stringify(buildVectorDoc(), null, 2) + "\n";
  assert.equal(current, fresh, "run node tools/gen-relay-pool-vectors.mjs to regenerate vectors");
});

test("JS relay-pool twin matches every shared vector step", () => {
  const doc = JSON.parse(readFileSync(fileUrl, "utf8"));
  assert.ok(doc.scenarios.length >= 10);
  const failures = [];
  let stepCount = 0;
  for (const s of doc.scenarios) {
    const actuals = runScenario({ initial: s.initial, steps: s.steps });
    s.steps.forEach((step, i) => {
      stepCount++;
      const err = compareJson(step.expect, actuals[i], `${s.name}[${i}]`);
      if (err) failures.push(err);
    });
  }
  assert.ok(stepCount >= 50, `expected >=50 vector steps, ran ${stepCount}`);
  assert.deepEqual(failures, []);
});
