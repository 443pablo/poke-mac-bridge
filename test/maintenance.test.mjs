import { test } from "node:test";
import assert from "node:assert/strict";
import { selectEvictions, shouldRotateAudit } from "../dist/maintenance.js";

const NOW = Date.parse("2026-06-09T12:00:00Z");
const MIN = 60_000;

// Helper to build a finished job that ended `agoMin` minutes before NOW.
const finished = (id, agoMin) => ({
  id,
  status: "exited",
  startedAt: new Date(NOW - (agoMin + 1) * MIN).toISOString(),
  endedAt: new Date(NOW - agoMin * MIN).toISOString(),
});
const running = (id) => ({ id, status: "running", startedAt: new Date(NOW - MIN).toISOString() });

test("never evicts running jobs, even very old ones", () => {
  const jobs = [{ id: "r", status: "running", startedAt: new Date(NOW - 999 * MIN).toISOString() }];
  assert.deepEqual(selectEvictions(jobs, NOW, 30 * MIN, 50), []);
});

test("evicts finished jobs older than retention, keeps recent ones", () => {
  const jobs = [finished("old", 45), finished("fresh", 5), running("live")];
  const evict = selectEvictions(jobs, NOW, 30 * MIN, 50);
  assert.deepEqual(evict, ["old"]);
});

test("count cap evicts oldest finished beyond maxFinished", () => {
  // 4 finished jobs, all within retention; cap at 2 → drop the 2 oldest.
  const jobs = [finished("a", 1), finished("b", 2), finished("c", 3), finished("d", 4)];
  const evict = selectEvictions(jobs, NOW, 30 * MIN, 2).sort();
  assert.deepEqual(evict, ["c", "d"]); // c (3min) and d (4min) are oldest
});

test("age and count caps combine without double-counting", () => {
  const jobs = [finished("stale", 90), finished("a", 1), finished("b", 2), finished("c", 3)];
  // stale evicted by age; of the 3 survivors, cap=1 keeps newest (a), drops b,c.
  const evict = selectEvictions(jobs, NOW, 30 * MIN, 1).sort();
  assert.deepEqual(evict, ["b", "c", "stale"]);
});

test("nothing evicted when under both limits", () => {
  const jobs = [finished("a", 1), finished("b", 2), running("r")];
  assert.deepEqual(selectEvictions(jobs, NOW, 30 * MIN, 50), []);
});

test("shouldRotateAudit triggers strictly above the cap", () => {
  assert.equal(shouldRotateAudit(5 * 1024 * 1024, 5 * 1024 * 1024), false);
  assert.equal(shouldRotateAudit(5 * 1024 * 1024 + 1, 5 * 1024 * 1024), true);
  assert.equal(shouldRotateAudit(0, 5 * 1024 * 1024), false);
});
