import test from "node:test";
import assert from "node:assert/strict";
import { SessionCoordinator } from "../src/session.js";

const page = (session_id, sequence) => ({ session_id, sequence });

test("newer observation aborts prior inference and owns the lease", () => {
  const sessions = new SessionCoordinator();
  const first = sessions.begin(7, page("a", 1));
  assert.equal(first.accepted, true);
  const second = sessions.begin(7, page("a", 2));
  assert.equal(first.controller.signal.aborted, true);
  assert.equal(second.accepted, true);
  assert.equal(sessions.isCurrent(7, "a", 1, first.controller), false);
  assert.equal(sessions.isCurrent(7, "a", 2, second.controller), true);
});

test("rejects duplicate and out-of-order sequences", () => {
  const sessions = new SessionCoordinator();
  sessions.begin(7, page("a", 4));
  assert.deepEqual(sessions.begin(7, page("a", 4)), {
    accepted: false, reason: "stale_observation"
  });
  assert.equal(sessions.begin(7, page("a", 3)).accepted, false);
});

test("session replacement and tab removal abort active work", () => {
  const sessions = new SessionCoordinator();
  const first = sessions.begin(7, page("a", 1));
  const second = sessions.begin(7, page("b", 1));
  assert.equal(first.controller.signal.aborted, true);
  sessions.remove(7);
  assert.equal(second.controller.signal.aborted, true);
  assert.equal(sessions.isCurrent(7, "b", 1, second.controller), false);
});

test("old session stop cannot cancel replacement session", () => {
  const sessions = new SessionCoordinator();
  const current = sessions.begin(7, page("new", 1));
  assert.equal(sessions.remove(7, "old"), false);
  assert.equal(sessions.isCurrent(7, "new", 1, current.controller), true);
});

test("session map remains bounded", () => {
  const sessions = new SessionCoordinator(2);
  const first = sessions.begin(1, page("a", 1));
  sessions.begin(2, page("b", 1));
  sessions.begin(3, page("c", 1));
  assert.equal(first.controller.signal.aborted, true);
  assert.equal(sessions.sessions.size, 2);
});

test("rejects invalid capacity", () => {
  assert.throws(() => new SessionCoordinator(0), /invalid_session_limit/);
});
