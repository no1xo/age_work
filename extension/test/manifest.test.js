import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const manifest = JSON.parse(
  readFileSync(new URL("../static/manifest.json", import.meta.url), "utf8")
);

test("manifest permissions remain least-privilege and explicit", () => {
  assert.deepEqual([...manifest.permissions].sort(), [
    "activeTab", "scripting", "sidePanel", "storage", "webNavigation",
  ]);
  assert.equal(manifest.permissions.includes("tabs"), false);
  assert.equal(manifest.permissions.includes("debugger"), false);
  assert.equal(manifest.permissions.includes("clipboardRead"), false);
  assert.equal(manifest.permissions.includes("clipboardWrite"), false);
  assert.equal(manifest.permissions.includes("<all_urls>"), false);
});

test("manifest grants only the two supported local daemon origins", () => {
  assert.deepEqual(manifest.host_permissions, [
    "http://127.0.0.1/*",
    "http://localhost/*",
  ]);
  assert.equal(Object.hasOwn(manifest, "optional_host_permissions"), false);
});

test("manifest uses Chrome's native Side Panel as the primary UI", () => {
  assert.deepEqual(manifest.side_panel, { default_path: "panel.html" });
  assert.equal(manifest.permissions.includes("sidePanel"), true);
  assert.equal(manifest.action?.default_popup, undefined);
});
