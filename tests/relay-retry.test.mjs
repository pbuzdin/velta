import test from "node:test";
import assert from "node:assert/strict";
import { otherRelayChoices } from "../app/js/relay-retry.js";

const transports = [
  { addr: "a@one.test" },
  { addr: "b@two.test" },
  { addr: "c@three.test" },
];

test("skips the relay that failed and paused relays", () => {
  const states = [
    { addr: "a@one.test", enabled: true },
    { addr: "b@two.test", enabled: false },
    { addr: "c@three.test", enabled: true },
  ];
  assert.deepEqual(otherRelayChoices(transports, states, "A@one.test"), ["c@three.test"]);
});

test("keeps every live relay when nothing has failed yet", () => {
  assert.deepEqual(otherRelayChoices(transports, [], ""), [
    "a@one.test",
    "b@two.test",
    "c@three.test",
  ]);
});
