import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const manifest = JSON.parse(
  readFileSync(new URL("../static/manifest.json", import.meta.url), "utf8")
);

test("manifest grants only the two supported local daemon origins", () => {
  assert.deepEqual(manifest.host_permissions, [
    "http://127.0.0.1/*",
    "http://localhost/*",
  ]);
  assert.equal(Object.hasOwn(manifest, "optional_host_permissions"), false);
});
