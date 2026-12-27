import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "playwright";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function getFreePort() {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function readAgeNewDatabaseState(databasePath) {
  const script = `
import json, sqlite3, sys
connection = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)
connection.row_factory = sqlite3.Row
rows = connection.execute(
    "SELECT event_type, workspace_id, payload_json FROM events "
    "WHERE event_type IN (?, ?) ORDER BY rowid",
    ("browser.observation_received", "browser.tab_closed"),
).fetchall()
observations = [
    {"workspace_id": row["workspace_id"], "payload": json.loads(row["payload_json"])}
    for row in rows if row["event_type"] == "browser.observation_received"
]
tab_closures = [
    {"workspace_id": row["workspace_id"], "payload": json.loads(row["payload_json"])}
    for row in rows if row["event_type"] == "browser.tab_closed"
]
active_generation = connection.execute(
    "SELECT generation_id FROM graph_projection_active WHERE singleton = 1"
).fetchone()
if active_generation is None:
    raise RuntimeError("Context Graph has no active projection generation")
node_types = {
    row["node_type"]: row["count"]
    for row in connection.execute(
        "SELECT node_type, COUNT(*) AS count FROM graph_generation_nodes "
        "WHERE generation_id = ? GROUP BY node_type",
        (active_generation["generation_id"],),
    )
}
print(json.dumps({
    "observations": observations,
    "tab_closures": tab_closures,
    "node_types": node_types,
}))
connection.close()
`;
  return JSON.parse(execFileSync(process.env.PYTHON || "python", ["-c", script, databasePath], {
    encoding: "utf8",
  }));
}

async function waitFor(check, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("wait_for_timeout");
}

const root = path.resolve(import.meta.dirname, "../..");
const extensionDir = path.join(root, "extension", "dist");
const userDataDir = await mkdtemp(path.join(tmpdir(), "slot-advisor-e2e-"));
const ageNewDatabaseDir = path.join(userDataDir, "database");
const ageNewDbPath = path.join(ageNewDatabaseDir, "age-new.sqlite3");
const ageNewJournalDir = path.join(userDataDir, "journal");
const ageNewJournalPath = path.join(ageNewJournalDir, "tombstones.jsonl");
const requests = [];
const diagnostics = [];
const ageNewObservations = [];
const ageNewTabClosures = [];
const ageNewCommandPolls = [];
const ageNewCommandPollResponses = [];
const ageNewCommandResults = [];
const ageNewIngressLogs = [];
let holdNextAgeNewCommandResponse = false;
let releaseHeldAgeNewCommand = null;
let ageNewControlPort = null;
const ageNewControlToken = "e2e-control-" + "c".repeat(48);
const ageNewToken = "e2e-pairing-" + "a".repeat(48);
let expectedExtensionOrigin = null;
let holdAgeNewObservationForTab = null;
let releaseHeldAgeNewObservation = null;
let actionMode = "sequence";
let holdNextPlanner = false;
let plannerStarted = 0;
let releaseHeldPlanner = null;
let daemon;
let context;
let pageServer;
let ageNewServer;
let ageNewIngressProcess;
let ageNewIngressPort = null;
let llmServer;

try {
  pageServer = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (new URL(_request.url, "http://127.0.0.1").pathname === "/auto-action") {
      response.end(`<!doctype html><html><body>
        <button type="button" id="auto-button">Open</button>
        <h1 id="auto-result">Ready</h1>
        <script>
          window.autoClickCount = 0;
          document.querySelector("#auto-button").addEventListener("click", () => {
            window.autoClickCount += 1;
            document.querySelector("#auto-button").textContent = "Opened";
            document.querySelector("#auto-result").textContent = "Opened";
          });
        </script>
      </body></html>`);
      return;
    }
    if (new URL(_request.url, "http://127.0.0.1").pathname === "/redaction-test") {
      response.end(`<!doctype html><html><body>
        <main data-conversation-id="e2e-redaction-thread">
          <label>field-q <input id="field-q" value="${"Bearer " + "b".repeat(32)}"></label>
          <label>field-r <input id="field-r" value="1234567890123"></label>
          <label>field-s <input id="field-s" value="DE89370400440532013000"></label>
          <h1>Redaction fixture</h1>
        </main>
      </body></html>`);
      return;
    }
    response.end(`<!doctype html>
      <html><body>
        <main data-conversation-id="e2e-thread-1">\n        <form id="search">
          <label>Search <input id="search-input" name="search" value=""></label>
          <label>Email <input name="email" value="person@example.test"></label>
          <input type="email" id="field-a" value="a@b">
          <input type="tel" id="field-b" value="12345">
          <input type="date" id="field-c" value="2000-01-01">
          <input id="field-d" name="ssn" value="1234567">
          <input id="field-e" name="postalCode" value="12345">
          <input id="field-f" aria-label="contact person-label@example.test" value="safe">
          <input id="field-g" value="AKIA1234567890ABCDEF">
          <input id="field-h" value="ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa">
          <input id="field-i" value="-----BEGIN PRIVATE KEY-----">
          <input id="field-j" value="123-45-6789">
          <input id="field-k" type="password" value="do-not-send-password-123!">
          <input id="field-l" value="${"npm_" + "n".repeat(36)}">
          <input id="field-m" value="${"glpat-" + "g".repeat(24)}">
          <input id="field-n" value="${"AIza" + "A".repeat(35)}">
          <input id="field-o" value="${"sk_" + "live_" + "s".repeat(24)}">
          <input id="field-p" value="${"xoxb-" + "x".repeat(10)}">
          <label>Subscribe <input type="checkbox" id="subscribe-checkbox"></label>
          <span id="plan-label">Plan</span> <select id="plan-select" aria-labelledby="plan-label"><option value="starter">Starter</option><option value="pro" selected>Pro</option></select>
          <button type="button" id="action-button">Open</button>
          <button type="button" id="noop-button" aria-label="No-op">No-op</button>
          <button type="submit">Submit</button>
          <a id="navigation-link" href="/approved-destination">Open result</a>
        </form>
        <div id="result" role="status" aria-live="polite">Loading</div>
        <script>
          window.submitCount = 0;
          window.clickCount = 0;
          window.noopCount = 0;
          window.searchInputEvents = 0;
          document.querySelector("#search-input").addEventListener("input", () => window.searchInputEvents += 1);
          document.querySelector("#noop-button").addEventListener("click", () => window.noopCount += 1);
          document.querySelector("#action-button").addEventListener("click", () => {
            window.clickCount += 1;
            document.querySelector("#result").textContent = "Clicked action";
            document.querySelector("button[type=submit]").textContent = "Submit after click";
          });
          document.querySelector("form").addEventListener("submit", (event) => {
            event.preventDefault();
            window.submitCount += 1;
            document.querySelector("#result").textContent = "Submitted";
          });
        </script>
        </main>\n      </body></html>`);
  });
  const pagePort = await listen(pageServer);

  // Capture requests for assertions, but forward them to the real Age New
  // Python ingress. The upstream performs auth, schema, redaction, freshness,
  // durable event persistence, and graph projection.
  ageNewServer = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const origin = request.headers.origin ?? "";
    if (request.method === "POST" &&
        request.headers.authorization !== "Bearer " + ageNewToken) {
      response.writeHead(401, { "Content-Type": "application/json" })
        .end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (request.method === "POST" && request.url === "/v1/browser/commands/poll") {
      try { ageNewCommandPolls.push({ origin, payload: JSON.parse(raw) }); } catch {}
    }
    if (request.method === "POST" && request.url === "/v1/browser/commands/results") {
      try { ageNewCommandResults.push(JSON.parse(raw)); } catch {}
    }
    if (!ageNewIngressPort) {
      response.writeHead(503).end();
      return;
    }
    const headers = { Origin: origin };
    for (const name of [
      "authorization", "content-type",
      "access-control-request-method", "access-control-request-headers",
    ]) {
      if (request.headers[name]) headers[name] = request.headers[name];
    }
    try {
      const upstream = await fetch(
        `http://127.0.0.1:${ageNewIngressPort}${request.url}`,
        {
          method: request.method,
          headers,
          ...(request.method === "POST" ? { body: raw } : {}),
        },
      );
      const body = Buffer.from(await upstream.arrayBuffer());
      if (request.method === "POST" && request.url === "/v1/browser/commands/poll") {
        let envelope;
        try { envelope = JSON.parse(body.toString("utf8")); } catch {}
        if (envelope) ageNewCommandPollResponses.push({
          command: envelope.command ? {
            operation_id: envelope.command.operation_id,
            observation_id: envelope.command.observation_id,
            task_id: envelope.command.task_id,
          } : null,
        });
        if (envelope?.command && holdNextAgeNewCommandResponse) {
          holdNextAgeNewCommandResponse = false;
          await new Promise((resolve) => { releaseHeldAgeNewCommand = resolve; });
          releaseHeldAgeNewCommand = null;
        }
      }
      if (request.method === "POST" && upstream.status !== 202) {
        diagnostics.push("age-new-upstream-rejected:" + request.url + ":" +
          upstream.status + ":" + body.toString().slice(0, 200));
      }
      if (request.method === "POST" && upstream.status === 202) {
        let payload;
        try { payload = JSON.parse(raw); } catch {}
        if (payload) {
          const entry = {
            origin, authorization: request.headers.authorization, payload,
            ...(request.url === "/v1/browser/observations"
              ? { receipt: JSON.parse(body.toString("utf8")) } : {}),
          };
          if (request.url === "/v1/browser/tabs/closed") {
            if (upstream.status === 202) ageNewTabClosures.push(entry);
            else diagnostics.push("age-new-tab-close-rejected:" + upstream.status + ":" + body.toString().slice(0, 200));
          } else if (request.url === "/v1/browser/observations") {
            ageNewObservations.push(entry);
            if (payload.tab_id === holdAgeNewObservationForTab) {
              holdAgeNewObservationForTab = null;
              await new Promise((resolve) => { releaseHeldAgeNewObservation = resolve; });
              releaseHeldAgeNewObservation = null;
            }
          }
        }
      }
      for (const name of [
        "content-type", "cache-control", "x-content-type-options",
        "access-control-allow-origin", "access-control-allow-methods",
        "access-control-allow-headers", "access-control-max-age", "vary",
      ]) {
        const value = upstream.headers.get(name);
        if (value) response.setHeader(name, value);
      }
      response.writeHead(upstream.status);
      response.end(body);
    } catch (error) {
      response.writeHead(502, { "Content-Type": "application/json" })
        .end(JSON.stringify({ error: "age_new_upstream_unavailable" }));
      diagnostics.push("age-new-proxy:" + (error.stack || error.message));
    }
  });
  const ageNewPort = await listen(ageNewServer);

  llmServer = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const payload = JSON.parse(raw);
    const user = JSON.parse(payload.messages[1].content);
    const plannerCall = user.goal.includes("AGENT_ROLE=PLANNER");
    if (plannerCall && holdNextPlanner) {
      holdNextPlanner = false;
      plannerStarted += 1;
      await new Promise((resolve) => { releaseHeldPlanner = resolve; });
      if (response.destroyed) return;
    }
    if (!plannerCall) requests.push(payload);
    const searchSlot = user.page_data.inputs.find((slot) => slot.label.trim() === "Search");
    const buttonSlot = user.page_data.changed.find((slot) => slot.kind === "action" && slot.role === "button");
    const noOpSlot = user.page_data.changed.find((slot) =>
      slot.kind === "action" && slot.role === "button" && slot.label.trim() === "No-op");
    const submitSlot = user.page_data.changed.find((slot) => slot.kind === "action" && slot.role === "submit");
    const linkSlot = user.page_data.changed.find((slot) => slot.kind === "action" && slot.role === "link");
    const action = plannerCall
      ? { type: "none", input_target_slot_id: null, action_target_slot_id: null, value: null }
      : actionMode === "auto" && buttonSlot
      ? { type: "click", input_target_slot_id: null, action_target_slot_id: buttonSlot.slot_id, value: null }
      : actionMode === "noop" && noOpSlot
      ? { type: "click", input_target_slot_id: null, action_target_slot_id: noOpSlot.slot_id, value: null }
      : actionMode === "navigate" && linkSlot
      ? { type: "navigate", input_target_slot_id: null, action_target_slot_id: linkSlot.slot_id, value: null }
      : actionMode === "click" && buttonSlot
      ? { type: "click", input_target_slot_id: null, action_target_slot_id: buttonSlot.slot_id, value: null }
      : requests.length === 1 && searchSlot
        ? { type: "fill", input_target_slot_id: searchSlot.slot_id, action_target_slot_id: null, value: "approved query" }
        : requests.length === 2 && buttonSlot
          ? { type: "click", input_target_slot_id: null, action_target_slot_id: buttonSlot.slot_id, value: null }
          : requests.length === 3 && submitSlot
            ? { type: "submit", input_target_slot_id: null, action_target_slot_id: submitSlot.slot_id, value: null }
            : { type: "none", input_target_slot_id: null, action_target_slot_id: null, value: null };
    const card = JSON.stringify({
      intent: "Sonucu doğrula",
      target_slot_id: user.page_data.changed.find((slot) => slot.kind === "output")?.slot_id ??
        user.page_data.inputs[0]?.slot_id ?? user.page_data.changed[0]?.slot_id ?? null,
      risk: actionMode === "auto" ? "low" :
        (requests.length <= 3 || actionMode === "click" || actionMode === "noop" ? "high" : "low"),
      confidence: 1.0,
      instruction_for_user: "Sonuç listesini kontrol et",
      expected_output_slot: user.page_data.changed.find((slot) => slot.kind === "output")?.slot_id ?? null,
      action
    });
    const frame = "data: " + JSON.stringify({
      choices: [{ delta: { content: card }, finish_reason: null }]
    }) + "\n\n";
    response.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive"
    });
    response.end(frame + "data: [DONE]\n\n");
  });
  const llmPort = await listen(llmServer);

  const daemonPortServer = createServer();
  const daemonPort = await listen(daemonPortServer);
  await new Promise((resolve) => daemonPortServer.close(resolve));

  const daemonLogs = [];
  const auditPath = path.join(userDataDir, "audit_slots.jsonl");
  daemon = spawn(process.env.PYTHON || "python", [
    path.join(root, "daemon", "server.py"),
    "--host", "127.0.0.1",
    "--port", String(daemonPort),
    "--llm-url", `http://127.0.0.1:${llmPort}`,
    "--model", "e2e-fake-model",
    "--audit", auditPath
  ], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  daemon.stdout.on("data", (chunk) => daemonLogs.push(chunk.toString()));
  daemon.stderr.on("data", (chunk) => daemonLogs.push(chunk.toString()));

  const daemonBase = `http://127.0.0.1:${daemonPort}`;
  try {
    await waitFor(async () => {
      if (daemon.exitCode !== null) return false;
      try {
        const response = await fetch(daemonBase + "/health");
        return response.ok;
      } catch {
        return false;
      }
    }, 15_000);
  } catch {
    throw new Error("daemon_health_timeout exit=" + daemon.exitCode +
      " output=" + daemonLogs.join("").slice(-5000));
  }

  context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`
    ]
  });
  await context.addInitScript(() => {
    const mark = () => {
      const meta = document.createElement("meta");
      meta.name = "age-work-test-widget";
      meta.content = "true";
      document.documentElement.append(meta);
    };
    if (document.documentElement) mark();
    else document.addEventListener("DOMContentLoaded", mark, { once: true });
  });

  let worker = context.serviceWorkers()[0];
  if (!worker) worker = await context.waitForEvent("serviceworker", { timeout: 10_000 });
  const backgroundReady = await worker.evaluate(() => ({ runtimeId: chrome.runtime.id, manifest: chrome.runtime.getManifest().manifest_version }));
  expectedExtensionOrigin = "chrome-extension://" + backgroundReady.runtimeId;
  ageNewIngressPort = await getFreePort();
  await mkdir(ageNewDatabaseDir, { recursive: true });
  await mkdir(ageNewJournalDir, { recursive: true });
  // Age New intentionally refuses to auto-create a missing deletion journal.
  // Initialize an isolated genesis journal explicitly for this disposable E2E DB.
  execFileSync(process.env.PYTHON || "python", [
    "-c",
    "import sys; from age_new.persistence import TombstoneJournal; TombstoneJournal(sys.argv[1]).initialize()",
    ageNewJournalPath,
  ], { cwd: root, encoding: "utf8" });
  ageNewControlPort = await getFreePort();
  ageNewIngressProcess = spawn(process.env.PYTHON || "python", [
    path.join(root, "extension", "test", "age-new-task-fixture.py"),
  ], {
    cwd: root,
    env: {
      ...process.env,
      AGE_NEW_DB_PATH: ageNewDbPath,
      AGE_NEW_TOMBSTONE_JOURNAL_PATH: ageNewJournalPath,
      AGE_NEW_EXTENSION_ID: backgroundReady.runtimeId,
      AGE_NEW_BROWSER_BRIDGE_TOKEN: ageNewToken,
      AGE_NEW_WORKSPACE_ID: "workspace-e2e",
      AGE_NEW_BROWSER_BRIDGE_PORT: String(ageNewIngressPort),
      AGE_NEW_E2E_CONTROL_PORT: String(ageNewControlPort),
      AGE_NEW_E2E_CONTROL_TOKEN: ageNewControlToken,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  ageNewIngressProcess.stdout.on("data", (chunk) => ageNewIngressLogs.push(chunk.toString()));
  ageNewIngressProcess.stderr.on("data", (chunk) => ageNewIngressLogs.push(chunk.toString()));
  try {
    await waitFor(async () => {
      if (ageNewIngressProcess.exitCode !== null) return false;
      try {
        const response = await fetch(`http://127.0.0.1:${ageNewIngressPort}/v1/browser/observations`, {
          method: "OPTIONS",
          headers: {
            Origin: expectedExtensionOrigin,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization,content-type",
          },
        });
        return response.status === 204;
      } catch {
        return false;
      }
    }, 15_000);
  } catch {
    throw new Error("age_new_ingress_start_failed exit=" + ageNewIngressProcess.exitCode +
      " output=" + ageNewIngressLogs.join("").slice(-4000));
  }
  await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${ageNewControlPort}/status`, {
        headers: { Authorization: "Bearer " + ageNewControlToken },
      });
      return response.ok;
    } catch { return false; }
  }, 15_000);
  await worker.evaluate(({ host, port, ageNewPort, ageNewToken }) => chrome.storage.local.set({
    host,
    port,
    age_new_enabled: true,
    age_new_port: ageNewPort,
    age_new_token: ageNewToken,
  }), {
    host: "127.0.0.1",
    port: daemonPort,
    ageNewPort,
    ageNewToken,
  });
  await worker.evaluate(() => {
    chrome.runtime.onMessage.addListener((message, sender) => {
      console.log("E2E_RUNTIME_MESSAGE", JSON.stringify({
        type: message?.type,
        pageKeys: message?.page ? Object.keys(message.page).sort() : [],
        origin: message?.page?.origin,
        pageUrl: message?.page?.page_url,
        sequence: message?.page?.sequence,
        slotCount: message?.page?.slots?.length,
        reason: message?.page?.reason,
        slots: message?.page?.slots?.map(({ id, kind, label, text }) => ({ id, kind, label, text })),
        senderUrl: sender?.url,
        senderFrameId: sender?.frameId,
        senderTabId: sender?.tab?.id
      }));
    });
  });
  assert.equal(backgroundReady.manifest, 3, "mv3_service_worker_not_ready");
  assert.ok(backgroundReady.runtimeId, "extension_runtime_unavailable");
  const page = await context.newPage();
  page.on("console", (message) => diagnostics.push("page-console:" + message.text()));
  page.on("pageerror", (error) => diagnostics.push("page-error:" + (error.stack || error.message)));
  worker.on("console", (message) => diagnostics.push("worker-console:" + message.text()));
  await page.goto(`http://127.0.0.1:${pagePort}/?private_query=do-not-forward`);
  const tabInfo = await worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    return tabs.map(({ id, url, active }) => ({ id, url, active }));
  });
  const targetTab = tabInfo.find((tab) => tab.url?.startsWith("http://127.0.0.1:"));
  if (!targetTab) throw new Error("target_tab_not_found " + JSON.stringify(tabInfo));
  const tabId = targetTab.id;
  const injected = await worker.evaluate(async (id) =>
    chrome.scripting.executeScript({ target: { tabId: id }, files: ["content.js"] }), tabId);
  console.log("Browser target:", JSON.stringify(targetTab), "injection:", JSON.stringify(injected));

  try {
    await waitFor(() => requests.length >= 1);
  } catch {
    const hostCount = await page.locator("html > div").count();
    const health = await fetch(daemonBase + "/health").then((response) => response.json());
    throw new Error("no_model_request host_count=" + hostCount + " health=" + JSON.stringify(health) + " logs=" + diagnostics.join(" | "));
  }
  await waitFor(() => ageNewObservations.length >= 1);
  const firstAgeNew = ageNewObservations[0];
  assert.equal(firstAgeNew.origin, expectedExtensionOrigin);
  assert.equal(firstAgeNew.authorization, "Bearer " + ageNewToken);
  assert.match(firstAgeNew.payload.browser_session_id, /^[a-f0-9]{32}$/);
  assert.match(firstAgeNew.payload.tab_id, /^chrome-tab-[0-9]+$/);
  assert.match(firstAgeNew.payload.page_id, /^chrome-document-/);
  assert.ok(Number.isSafeInteger(firstAgeNew.payload.sequence) && firstAgeNew.payload.sequence >= 1);
  assert.equal(firstAgeNew.payload.revision, 1);
  assert.equal(firstAgeNew.payload.conversation_ref, "e2e-thread-1");
  assert.equal(firstAgeNew.payload.conversation_ref, "e2e-thread-1");
  assert.equal(firstAgeNew.payload.page_url, `http://127.0.0.1:${pagePort}/`);
  assert.equal(Object.hasOwn(firstAgeNew.payload, "goal"), false);
  assert.equal(Object.hasOwn(firstAgeNew.payload, "action"), false);
  assert.equal(JSON.stringify(firstAgeNew.payload).includes("private_query"), false);
  const redactedAgeNewSlot = firstAgeNew.payload.slots.find((slot) =>
    slot.label === "[REDACTED]" || slot.text === "[REDACTED]");
  assert.ok(redactedAgeNewSlot, "age_new_payload_missing_redacted_slots");
  assert.equal(redactedAgeNewSlot.sensitive, true);
  const firstUserMessage = JSON.parse(requests[0].messages[1].content);
  const emailSlot = firstUserMessage.page_data.inputs.find((slot) => slot.label.trim() === "Email");
  assert.equal(emailSlot?.text, "[REDACTED]");
  assert.equal(JSON.stringify(requests[0]).includes("person@example.test"), false);
  for (const sensitiveValue of ["a@b", "12345", "2000-01-01", "1234567", "person-label@example.test", "AKIA1234567890ABCDEF", "ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "-----BEGIN PRIVATE KEY-----", "123-45-6789", "do-not-send-password-123!",
    "npm_" + "n".repeat(36), "glpat-" + "g".repeat(24),
    "AIza" + "A".repeat(35), "sk_" + "live_" + "s".repeat(24),
    "xoxb-" + "x".repeat(10)]) {
    assert.equal(JSON.stringify(requests[0]).includes(sensitiveValue), false);
  }
  for (const label of ["field-a", "field-b", "field-c", "ssn", "postalCode", "field-g", "field-h", "field-i", "field-j", "field-k", "field-l", "field-m", "field-n", "field-o", "field-p"]) {
    const slot = firstUserMessage.page_data.inputs.find((item) =>
      item.label.toLowerCase().includes(label.toLowerCase()));
    assert.ok(slot && slot.text === "[REDACTED]",
      "unmasked personal input: " + label + " " + JSON.stringify(slot));
  }
  assert.ok(firstUserMessage.page_data.inputs.some((slot) =>
    slot.label === "[REDACTED]" && slot.text === "[REDACTED]"),
    "personal data embedded in a field label must be redacted");
  assert.equal(JSON.stringify(requests[0]).includes("private_query"), false);



  await waitFor(() => page.evaluate(() =>
    document.querySelector("html > div[data-feedback-id]")?.dataset.actionState === "confirming"))
    .catch(async () => {
      const state = await page.evaluate(() => {
        const host = document.querySelector("html > div");
        return host ? { ...host.dataset } : null;
      });
      throw new Error("navigation_advice_state_timeout:" + JSON.stringify(state));
    });
  const actionButtonPoint = await page.evaluate(() => {
    const host = document.querySelector("html > div[data-feedback-id]");
    return { x: Number(host.dataset.actionButtonX), y: Number(host.dataset.actionButtonY) };
  });
  await page.mouse.click(actionButtonPoint.x, actionButtonPoint.y);
  await waitFor(() => page.evaluate(() =>
    document.querySelector("html > div[data-feedback-id]")?.dataset.actionState === "confirming"));
  const actionConfirmPoint = await page.evaluate(() => {
    const host = document.querySelector("html > div[data-feedback-id]");
    return { x: Number(host.dataset.actionButtonX), y: Number(host.dataset.actionButtonY) };
  });
  await page.mouse.click(actionConfirmPoint.x, actionConfirmPoint.y);
  await waitFor(() => page.evaluate(() =>
    document.querySelector("html > div[data-feedback-id]")?.dataset.actionState === "executed"));
  assert.equal(await page.locator("#search-input").inputValue(), "approved query");
  assert.equal(await page.evaluate(() => window.searchInputEvents), 1);
  const feedbackButtonPoint = await page.evaluate(() => {
    const host = document.querySelector("html > div[data-feedback-id]");
    return { x: Number(host.dataset.feedbackButtonX), y: Number(host.dataset.feedbackButtonY) };
  });
  await page.mouse.click(feedbackButtonPoint.x, feedbackButtonPoint.y);
  try {
    await waitFor(() => page.evaluate(() => {
      const host = document.querySelector("html > div[data-feedback-id]");
      if (host?.dataset.feedbackState === "failed")
        throw new Error("feedback_failed:" + JSON.stringify({ ...host.dataset }));
      return host?.dataset.feedbackState === "recorded";
    }));
  } catch (error) {
    const state = await page.evaluate(() => {
      const host = document.querySelector("html > div[data-feedback-id]");
      return host ? { ...host.dataset } : null;
    });
    throw new Error("feedback_wait_failed " + JSON.stringify(state) +
      " runtime=" + diagnostics.join(" | ") + " cause=" + error.message);
  }
  const feedbackEvents = (await readFile(auditPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    .filter((event) => event.event === "USER_FEEDBACK");
  assert.equal(feedbackEvents.length, 1);
  assert.equal(feedbackEvents[0].rating, "helpful");
  assert.equal(typeof feedbackEvents[0].advice_id, "string");
  assert.equal("advice" in feedbackEvents[0], false);

  await page.evaluate(() => {
    history.pushState({}, "", "/spa-route?private_query=still-private");
    history.pushState({}, "", "/spa-transient?private_query=transient");
    document.querySelector("#action-button").textContent = "Open updated";
    return new Promise((resolve) => {
      addEventListener("popstate", () => {
        history.replaceState({}, "", "/spa-final?private_query=final");
        resolve();
      }, { once: true });
      history.back();
    });
  });
  await page.locator("#result").evaluate((element) => { element.textContent = "Updated results"; });
  const hasUpdatedResults = (payload) => {
    try {
      const message = JSON.parse(payload.messages[1].content);
      return message.page_data.changed.some((slot) => slot.text.includes("Updated results"));
    } catch {
      return false;
    }
  };
  try {
    await waitFor(() => requests.some(hasUpdatedResults));
  } catch {
    const health = await fetch(daemonBase + "/health").then((response) => response.json()).catch((error) => ({ error: error.message }));
    const browserState = await page.evaluate(() => ({
      url: location.href,
      result: document.querySelector("#result")?.innerText,
      submitCount: window.submitCount,
      agentHostCount: document.querySelectorAll("html > div").length
    })).catch((error) => ({ error: error.message }));
    throw new Error("spa_updated_results_model_request_missing requests=" + requests.length +
      " summaries=" + JSON.stringify(requests.map((payload) => {
        try { const message = JSON.parse(payload.messages[1].content); return message.page_data.changed.map((slot) => slot.text); }
        catch { return ["unparseable"]; }
      })) + " daemon=" + JSON.stringify(health) + " page=" + JSON.stringify(browserState) +
      " runtime=" + diagnostics.join(" | "));
  }
  const updatedResultsRequest = requests.find(hasUpdatedResults);
  assert.equal(JSON.stringify(updatedResultsRequest).includes("private_query"), false);
  assert.equal(await page.evaluate(() => location.pathname), "/spa-final");
  assert.equal(await page.evaluate(() => window.submitCount), 0);

  await waitFor(() => page.evaluate(() =>
    document.querySelector("html > div[data-feedback-id]")?.dataset.actionState === "confirming"));
  const clickButtonPoint = await page.evaluate(() => {
    const host = document.querySelector("html > div[data-feedback-id]");
    return { x: Number(host.dataset.actionButtonX), y: Number(host.dataset.actionButtonY) };
  });
  await page.mouse.click(clickButtonPoint.x, clickButtonPoint.y);
  await waitFor(() => page.evaluate(() =>
    document.querySelector("html > div[data-feedback-id]")?.dataset.actionState === "confirming"));
  const clickConfirmPoint = await page.evaluate(() => {
    const host = document.querySelector("html > div[data-feedback-id]");
    return { x: Number(host.dataset.actionButtonX), y: Number(host.dataset.actionButtonY) };
  });
  await page.mouse.click(clickConfirmPoint.x, clickConfirmPoint.y);
  try {
    await waitFor(() => page.evaluate(() =>
      document.querySelector("html > div[data-feedback-id]")?.dataset.actionState === "executed"));
  } catch {
    const debug = await page.evaluate(() => {
      const host = document.querySelector("html > div[data-feedback-id]");
      return { state: host?.dataset.actionState, error: host?.dataset.actionError,
        clickCount: window.clickCount, sequence: host?.dataset.feedbackSequence };
    });
    const audit = await readFile(auditPath, "utf8").catch(() => "");
    throw new Error("click_action_failed " + JSON.stringify(debug) + " audit=" + audit.slice(-2000));
  }
  assert.equal(await page.evaluate(() => window.clickCount), 1);
  // A verified agent action is re-observed locally but does not automatically
  // replace its advice/feedback card. A subsequent real user edit explicitly
  // requests a fresh plan against the changed page state.
  const afterClickRequestCount = requests.length;
  await page.evaluate(() => {
    window.__manualInputEvents = [];
    document.querySelector("#search-input").addEventListener("input", (event) => {
      window.__manualInputEvents.push({ trusted: event.isTrusted, value: event.target.value });
    }, true);
  });
  await page.locator("#search-input").click();
  await page.keyboard.press("Control+A");
  await page.keyboard.type("user follow-up query");
  const hasFollowUpInput = (payload) => {
    const context = JSON.parse(payload.messages[1].content).page_data;
    return context.inputs.some((slot) =>
      slot.label.trim() === "Search" && slot.text === "user follow-up query");
  };
  try {
    await waitFor(() => requests.slice(afterClickRequestCount).some(hasFollowUpInput));
  } catch (error) {
    const debug = await page.evaluate(() => ({
      value: document.querySelector("#search-input")?.value,
      activeElement: document.activeElement?.id,
      events: window.__manualInputEvents,
      host: { ...document.querySelector("html > div").dataset }
    }));
    throw new Error("manual_refresh_missing " + JSON.stringify(debug) +
      " requests=" + requests.slice(afterClickRequestCount).map((payload) =>
        JSON.parse(payload.messages[1].content).page_data.inputs).slice(-3).map((inputs) =>
        inputs.filter((slot) => slot.label.includes("Search"))) + " cause=" + error.message);
  }
  const followUpRequest = JSON.parse(requests.slice(afterClickRequestCount)
    .find(hasFollowUpInput).messages[1].content);
  assert.ok(followUpRequest.page_data.inputs.some((slot) =>
    slot.label.trim() === "Search" && slot.text === "user follow-up query"));

  await waitFor(() => page.evaluate(() =>
    document.querySelector("html > div[data-feedback-id]")?.dataset.actionState === "confirming"));
  const submitButtonPoint = await page.evaluate(() => {
    const host = document.querySelector("html > div[data-feedback-id]");
    return { x: Number(host.dataset.actionButtonX), y: Number(host.dataset.actionButtonY) };
  });
  await page.mouse.click(submitButtonPoint.x, submitButtonPoint.y);
  await waitFor(() => page.evaluate(() =>
    document.querySelector("html > div[data-feedback-id]")?.dataset.actionState === "confirming"));
  const submitConfirmPoint = await page.evaluate(() => {
    const host = document.querySelector("html > div[data-feedback-id]");
    return { x: Number(host.dataset.actionButtonX), y: Number(host.dataset.actionButtonY) };
  });
  await page.mouse.click(submitConfirmPoint.x, submitConfirmPoint.y);
  await waitFor(() => page.evaluate(() => window.submitCount === 1));
  await waitFor(() => requests.length >= 4);
  await waitFor(() => page.evaluate(() =>
    document.querySelector("html > div[data-feedback-id]")?.dataset.inferenceState === "idle"
  ), 10_000);
  const actionEvents = (await readFile(auditPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    .filter((event) => event.event === "ACTION_AUTHORIZED");
  assert.equal(actionEvents.length, 3);
  assert.deepEqual(actionEvents.map((event) => event.action_type), ["fill", "click", "submit"]);
  for (const event of actionEvents) {
    assert.equal(event.risk, "high");
    assert.equal(event.high_risk_confirmation, true);
    assert.equal("value" in event, false);
  }
  assert.equal(JSON.stringify(actionEvents).includes("approved query"), false);

  // Terminate the MV3 worker through CDP; a content-script message must restart it.
  const browser = context.browser();
  assert.ok(browser, "persistent_context_browser_unavailable");
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { targetInfos } = await cdp.send("Target.getTargets");
    const workerTarget = targetInfos.find((target) =>
      target.type === "service_worker" && target.url === worker.url());
    assert.ok(workerTarget, "mv3_service_worker_target_not_found");
    const workerUrl = workerTarget.url;
    await cdp.send("Target.closeTarget", { targetId: workerTarget.targetId });
    await waitFor(async () => {
      const { targetInfos: currentTargets } = await cdp.send("Target.getTargets");
      return !currentTargets.some((target) => target.targetId === workerTarget.targetId);
    }, 5_000);
    await page.locator("#result").evaluate((element) => { element.textContent = "After worker restart"; });
    await waitFor(() => requests.length >= 5);
    const { targetInfos: restartedTargets } = await cdp.send("Target.getTargets");
    assert.ok(restartedTargets.some((target) =>
      target.type === "service_worker" && target.url === workerUrl),
      "mv3_service_worker_target_absent_after_restart");
    worker = context.serviceWorkers().find((candidate) => candidate.url() === workerUrl);
    assert.ok(worker, "restarted_worker_handle_unavailable");
  } finally {
    await cdp.detach();
  }
  assert.equal(await worker.evaluate(() => chrome.runtime.id), backgroundReady.runtimeId);
  const restartedUserMessage = JSON.parse(requests[4].messages[1].content);
  assert.ok(restartedUserMessage.page_data.changed.some((slot) => slot.text.includes("After worker restart")));
  assert.equal(JSON.stringify(requests[4]).includes("private_query"), false);

  // Keep broad Age New redaction fixtures off the main form so they cannot
  // consume the existing page's 20-input observation budget.
  const redactionObservationStart = ageNewObservations.length;
  const redactionRequestStart = requests.length;
  const redactionPage = await context.newPage();
  await redactionPage.goto(`http://127.0.0.1:${pagePort}/redaction-test`);
  const redactionTab = (await worker.evaluate(async () => chrome.tabs.query({})))
    .find((tab) => tab.url?.includes("/redaction-test"));
  assert.ok(redactionTab, "redaction_fixture_tab_not_found");
  await worker.evaluate(async (id) =>
    chrome.scripting.executeScript({ target: { tabId: id }, files: ["content.js"] }), redactionTab.id);
  const redactionTabIdentity = `chrome-tab-${redactionTab.id}`;
  await waitFor(() => ageNewObservations.some((entry) =>
    entry.payload.tab_id === redactionTabIdentity));
  await waitFor(() => requests.length > redactionRequestStart);
  const redactionPayload = ageNewObservations.find((entry) =>
    entry.payload.tab_id === redactionTabIdentity).payload;
  const redactionSerialized = JSON.stringify(redactionPayload);
  const redactionRequestsSerialized = JSON.stringify(requests.slice(redactionRequestStart));
  for (const secret of [
    "Bearer " + "b".repeat(32), "1234567890123", "DE89370400440532013000",
  ]) {
    assert.equal(redactionSerialized.includes(secret), false);
    assert.equal(redactionRequestsSerialized.includes(secret), false);
  }
  for (const label of ["field-q", "field-r", "field-s"]) {
    const slot = redactionPayload.slots.find((item) => item.label === label);
    assert.ok(slot && slot.text === "[REDACTED]" && slot.sensitive,
      "Age New redaction mismatch was not normalized: " + label + " " + JSON.stringify(slot));
  }
  await redactionPage.close();
  await worker.evaluate(async (id) => chrome.tabs.update(id, { active: true }), tabId);
  await page.bringToFront();

  // An unrelated page-label change must not count as evidence that a no-op
  // click succeeded. Only a target, output, or navigation effect can verify it.
  actionMode = "noop";
  const noopRequestIndex = requests.length;
  await page.evaluate(() => {
    document.querySelector("#noop-button").textContent = "No-op ready";
    document.querySelector("#result").textContent = "Trigger no-op verification";
  });
  await waitFor(() => requests.length > noopRequestIndex);
  await waitFor(() => page.evaluate(() =>
    document.querySelector("html > div[data-feedback-id]")?.dataset.actionState === "confirming"));
  const noopActionPoint = await page.evaluate(() => {
    const host = document.querySelector("html > div[data-feedback-id]");
    return { x: Number(host.dataset.actionButtonX), y: Number(host.dataset.actionButtonY) };
  });
  await page.mouse.click(noopActionPoint.x, noopActionPoint.y);
  await waitFor(() => page.evaluate(() =>
    document.querySelector("html > div[data-feedback-id]")?.dataset.actionState === "confirming"));
  const noopConfirmPoint = await page.evaluate(() => {
    const host = document.querySelector("html > div[data-feedback-id]");
    return { x: Number(host.dataset.actionButtonX), y: Number(host.dataset.actionButtonY) };
  });
  await page.mouse.click(noopConfirmPoint.x, noopConfirmPoint.y);
  await waitFor(() => page.evaluate(() => {
    const host = document.querySelector("html > div[data-feedback-id]");
    return host?.dataset.actionState === "verifying" && window.noopCount === 1;
  }), 5_000);
  await page.evaluate(() => {
    document.querySelector("#search-input").labels[0].firstChild.textContent = "Renamed search label";
  });
  try {
    await waitFor(() => page.evaluate(() =>
      document.querySelector("html > div[data-feedback-id]")?.dataset.actionState === "unverified"), 8_000);
  } catch (error) {
    const debug = await page.evaluate(() => {
      const host = document.querySelector("html > div");
      return {
        state: host?.dataset.actionState,
        actionError: host?.dataset.actionError,
        feedbackId: host?.dataset.feedbackId,
        noopCount: window.noopCount,
        noopText: document.querySelector("#noop-button")?.textContent,
        result: document.querySelector("#result")?.textContent,
        searchLabel: document.querySelector("#search-input")?.labels[0]?.textContent,
      };
    });
    throw new Error("noop_action_verification_failed " + JSON.stringify(debug) +
      " cause=" + error.message);
  }
  const noopVerification = await page.evaluate(() => ({
    state: document.querySelector("html > div")?.dataset.actionState,
    error: document.querySelector("html > div")?.dataset.actionError,
    count: window.noopCount,
  }));
  assert.deepEqual(noopVerification, {
    state: "unverified", error: "result_not_observed", count: 1,
  });
  actionMode = "sequence";
  await page.evaluate(() => {
    document.querySelector("#search-input").labels[0].firstChild.textContent = "Search ";
  });

  // A pushState route transition with no DOM mutation must still refresh the
  // observation, otherwise advice can remain bound to the previous SPA route.
  const spaRequestIndex = requests.length;
  await page.evaluate(() => history.pushState({}, "", "/spa-history-only?private_query=must-not-leak"));
  await page.waitForFunction(() => {
    const host = document.querySelector("html > div");
    return host?.dataset.navigationState === "invalidated" && !host.dataset.feedbackId;
  }).catch(async (error) => {
    const state = await page.evaluate(() => {
      const host = document.querySelector("html > div");
      return { url: location.href, host: host ? { ...host.dataset } : null };
    });
    throw new Error("spa_navigation_invalidation_missing " + JSON.stringify(state) +
      " diagnostics=" + diagnostics.join(" | ") + " cause=" + error.message);
  });
  await waitFor(() => requests.length > spaRequestIndex);
  assert.equal(await page.evaluate(() => location.pathname), "/spa-history-only");
  assert.equal(JSON.stringify(requests[spaRequestIndex]).includes("private_query"), false);
  const spaUserMessage = JSON.parse(requests[spaRequestIndex].messages[1].content);
  assert.ok(spaUserMessage.page_data, "spa_history_navigation_did_not_refresh_observation");

  // Query-only replaceState transitions are common in SPAs and must invalidate
  // advice even when pathname and DOM remain unchanged.
  const queryRequestIndex = requests.length;
  await page.evaluate(() => history.replaceState({}, "", "/spa-history-only?private_query=must-not-leak&view=details"));
  await waitFor(() => requests.length > queryRequestIndex);
  assert.equal(await page.evaluate(() => location.pathname), "/spa-history-only");
  assert.equal(await page.evaluate(() => location.search), "?private_query=must-not-leak&view=details");
  assert.equal(JSON.stringify(requests[queryRequestIndex]).includes("private_query"), false);
  const queryUserMessage = JSON.parse(requests[queryRequestIndex].messages[1].content);
  assert.ok(queryUserMessage.page_data, "spa_query_navigation_did_not_refresh_observation");

  // Back/forward traversal through same-document history entries must also
  // invalidate route-bound advice and trigger a new daemon observation.
  await page.evaluate(() => {
    history.pushState({}, "", "/spa-history-only?state=one&private_query=must-not-leak");
    history.pushState({}, "", "/spa-history-only?state=two&private_query=must-not-leak");
  });
  const backRequestIndex = requests.length;
  await page.evaluate(() => history.back());
  await waitFor(() => requests.length > backRequestIndex);
  assert.equal(await page.evaluate(() => location.search), "?state=one&private_query=must-not-leak");
  assert.equal(JSON.stringify(requests[backRequestIndex]).includes("private_query"), false);
  const backUserMessage = JSON.parse(requests[backRequestIndex].messages[1].content);
  assert.ok(backUserMessage.page_data, "spa_history_back_did_not_refresh_observation");

  const forwardRequestIndex = requests.length;
  await page.evaluate(() => history.forward());
  await waitFor(() => requests.length > forwardRequestIndex);
  assert.equal(await page.evaluate(() => location.search), "?state=two&private_query=must-not-leak");
  assert.equal(JSON.stringify(requests[forwardRequestIndex]).includes("private_query"), false);
  const forwardUserMessage = JSON.parse(requests[forwardRequestIndex].messages[1].content);
  assert.ok(forwardUserMessage.page_data, "spa_history_forward_did_not_refresh_observation");

  // Fragment navigation is a separate webNavigation event and must refresh the
  // same-document context without requiring a DOM mutation.
  const fragmentRequestIndex = requests.length;
  await page.evaluate(() => { location.hash = "#spa-fragment-only"; });
  await waitFor(() => requests.length > fragmentRequestIndex);
  assert.equal(await page.evaluate(() => location.hash), "#spa-fragment-only");
  assert.equal(JSON.stringify(requests[fragmentRequestIndex]).includes("private_query"), false);
  const fragmentUserMessage = JSON.parse(requests[fragmentRequestIndex].messages[1].content);
  assert.ok(fragmentUserMessage.page_data, "spa_fragment_navigation_did_not_refresh_observation");

  // Feedback must remain valid after MV3 worker suspension/restart. The daemon,
  // not volatile worker memory, is authoritative for session/advice freshness.
  await page.waitForFunction(() => [...document.querySelectorAll("div")]
    .some((element) => element.dataset.feedbackId), { timeout: 5_000 });
  const feedbackResult = await worker.evaluate(async (id) => {
    const [execution] = await chrome.scripting.executeScript({
      target: { tabId: id },
      world: "ISOLATED",
      func: async () => {
        const host = [...document.querySelectorAll("div")]
          .find((element) => element.dataset.feedbackId);
        if (!host) return { error: "advice_not_rendered" };
        return chrome.runtime.sendMessage({
          type: "feedback",
          feedback: {
            origin: location.origin,
            session_id: host.dataset.sessionId,
            sequence: Number(host.dataset.feedbackSequence),
            advice_id: host.dataset.feedbackId,
            rating: "helpful"
          }
        });
      }
    });
    return execution.result;
  }, tabId);
  assert.equal(feedbackResult?.data?.recorded, true,
    "feedback_failed_after_worker_restart: " + JSON.stringify(feedbackResult));

  // A full document navigation must stop the prior document session and
  // automatically attach a fresh observer to the committed document.
  const newDocumentRequestIndex = requests.length;
  actionMode = "navigate";
  await page.goto(`http://127.0.0.1:${pagePort}/full-navigation?private_query=must-not-leak`);
  await waitFor(() => requests.length > newDocumentRequestIndex, 10_000);
  assert.equal(JSON.stringify(requests[newDocumentRequestIndex]).includes("private_query"), false);
  const newDocumentUserMessage = JSON.parse(requests[newDocumentRequestIndex].messages[1].content);
  assert.ok(newDocumentUserMessage.page_data.changed.some((slot) =>
    slot.kind === "action" && slot.role === "link"), "navigation_link_not_observed");
  assert.equal(await page.evaluate(() => window.submitCount), 0);
  await waitFor(() => page.evaluate(() =>
    document.querySelector("html > div[data-feedback-id]")?.dataset.actionState === "confirming"));
  assert.equal(await page.evaluate(() => window.clickCount), 0,
    "navigation follow-up action must wait for explicit confirmation");
  const navigationActionPoint = await page.evaluate(() => {
    const host = document.querySelector("html > div[data-feedback-id]");
    return { x: Number(host.dataset.actionButtonX), y: Number(host.dataset.actionButtonY) };
  });
  await page.mouse.click(navigationActionPoint.x, navigationActionPoint.y);
  await waitFor(() => page.evaluate(() =>
    document.querySelector("html > div[data-feedback-id]")?.dataset.actionState === "confirming"));
  const navigationConfirmPoint = await page.evaluate(() => {
    const host = document.querySelector("html > div[data-feedback-id]");
    return { x: Number(host.dataset.actionButtonX), y: Number(host.dataset.actionButtonY) };
  });
  await page.evaluate(() => {
    document.querySelector("#navigation-link").href = "/tampered-destination";
  });
  await page.mouse.click(navigationConfirmPoint.x, navigationConfirmPoint.y);
  await waitFor(() => page.evaluate(() =>
    document.querySelector("html > div[data-feedback-id]")?.dataset.actionState === "failed"));
  const staleNavigationState = await page.evaluate(() => {
    const host = document.querySelector("html > div");
    return host ? { ...host.dataset } : null;
  });
  assert.equal(await page.evaluate(() => location.pathname), "/full-navigation");
  assert.equal(staleNavigationState?.actionError, "stale_action_after_authorization");
  const retryNavigationRequestIndex = requests.length;
  await page.reload();
  await waitFor(() => requests.length > retryNavigationRequestIndex, 10_000);
  const retryUserMessage = JSON.parse(requests[retryNavigationRequestIndex].messages[1].content);
  assert.ok(retryUserMessage.page_data.changed.some((slot) =>
    slot.kind === "action" && slot.role === "link"), "fresh_navigation_link_not_observed");
  await waitFor(() => page.evaluate(() =>
    document.querySelector("html > div[data-feedback-id]")?.dataset.actionState === "confirming"));
  const retryActionPoint = await page.evaluate(() => {
    const host = document.querySelector("html > div[data-feedback-id]");
    return { x: Number(host.dataset.actionButtonX), y: Number(host.dataset.actionButtonY) };
  });
  await page.mouse.click(retryActionPoint.x, retryActionPoint.y);
  await waitFor(() => page.evaluate(() =>
    document.querySelector("html > div[data-feedback-id]")?.dataset.actionState === "confirming"));
  const retryConfirmPoint = await page.evaluate(() => {
    const host = document.querySelector("html > div[data-feedback-id]");
    return { x: Number(host.dataset.actionButtonX), y: Number(host.dataset.actionButtonY) };
  });
  await page.mouse.click(retryConfirmPoint.x, retryConfirmPoint.y);
  await page.waitForURL((url) => url.pathname === "/approved-destination", { timeout: 10_000 });
  assert.equal(await page.evaluate(() => location.pathname), "/approved-destination");
  const finalActionEvents = (await readFile(auditPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    .filter((event) => event.event === "ACTION_AUTHORIZED");
  assert.equal(finalActionEvents.length, 6);
  assert.deepEqual(finalActionEvents.map((event) => event.action_type),
    ["fill", "click", "submit", "click", "navigate", "navigate"]);

  // A clean page has no sensitive context or high-impact target. Its low-risk
  // action must execute after daemon authorization without a UI confirmation.
  const autoPage = await context.newPage();
  const autoRequestStart = requests.length;
  actionMode = "auto";
  await autoPage.goto(`http://127.0.0.1:${pagePort}/auto-action`);
  await autoPage.bringToFront();
  const autoTabId = await worker.evaluate(async () => {
    const tab = (await chrome.tabs.query({})).find((item) => item.url?.includes("/auto-action"));
    return tab?.id ?? null;
  });
  assert.ok(autoTabId, "autonomous_action_tab_not_found");
  await worker.evaluate(async (id) =>
    chrome.scripting.executeScript({ target: { tabId: id }, files: ["content.js"] }), autoTabId);
  const autonomousResult = await waitFor(() => autoPage.evaluate(() => {
    const host = document.querySelector("html > div[data-widget-collapsed]");
    if (!host?.dataset.feedbackId ||
        !["executed", "unverified", "failed"].includes(host.dataset.actionState)) return null;
    return {
      state: host.dataset.actionState,
      error: host.dataset.actionError ?? "",
      feedbackIdPresent: true,
    };
  }), 10_000).catch(async (error) => {
    const pageState = await autoPage.evaluate(() => {
      const host = document.querySelector("html > div[data-widget-collapsed]");
      return host ? {
        state: host.dataset.actionState ?? null,
        feedbackIdPresent: !!host.dataset.feedbackId,
        sessionIdPresent: !!host.dataset.sessionId,
        text: host.textContent.slice(-300),
      } : null;
    });
    const requestSummary = requests.slice(autoRequestStart).map((request) => {
      const user = JSON.parse(request.messages[1].content);
      return {
        goalRole: user.goal.includes("AGENT_ROLE=PLANNER") ? "planner" :
          user.goal.includes("AGENT_ROLE=WORKER") ? "worker" : "other",
        inputs: user.page_data.inputs.length,
        changed: user.page_data.changed.map((slot) => ({
          kind: slot.kind, role: slot.role, label: slot.label,
        })),
      };
    });
    throw new Error("autonomous_action_verification_timeout " + JSON.stringify({
      pageState, requestSummary, daemonLogs: daemonLogs.join("").slice(-2500), cause: error.message,
    }));
  });
  const autonomousEffect = await autoPage.evaluate(() => ({
    clickCount: window.autoClickCount,
    result: document.querySelector("#auto-result")?.textContent ?? "",
  }));
  const autonomousRequestSummary = requests.slice(autoRequestStart).map((request) => {
    const user = JSON.parse(request.messages[1].content);
    return {
      changed: user.page_data.changed.map((slot) => ({
        kind: slot.kind, role: slot.role, label: slot.label, slot_id: slot.slot_id,
      })),
    };
  });
  assert.equal(autonomousResult.state, "executed",
    "autonomous_action_not_executed: " + JSON.stringify({
      ...autonomousResult, effect: autonomousEffect, requests: autonomousRequestSummary,
      verification: await autoPage.evaluate(() => {
        const host = document.querySelector("html > div[data-widget-collapsed]");
        return host ? Object.fromEntries(Object.entries(host.dataset)
          .filter(([key]) => key.startsWith("verification"))) : {};
      }),
    }));
  assert.equal(autonomousEffect.clickCount, 1);
  assert.equal(await autoPage.locator("#auto-result").textContent(), "Opened");
  assert.equal(await autoPage.evaluate(() =>
    document.querySelector("html > div[data-feedback-id]")?.dataset.actionError ?? ""), "");

  // Re-injection is the explicit user stop action. The original page
  // session remains active, so assert that exactly the autonomous tab session
  // is removed rather than expecting the daemon to have no sessions at all.
  const autonomousTabHealthBeforeStop = await (await fetch(daemonBase + "/health")).json();
  assert.ok(autonomousTabHealthBeforeStop.sessions >= 1, "autonomous_session_missing_before_stop");
  await worker.evaluate(async (id) => {
    await chrome.scripting.executeScript({
      target: { tabId: id },
      func: () => { if (typeof window.__slotAgent === "function") window.__slotAgent(); },
    });
  }, autoTabId);
  await waitFor(async () => {
    const response = await fetch(daemonBase + "/health");
    const health = await response.json();
    return health.sessions === autonomousTabHealthBeforeStop.sessions - 1;
  }, 5_000);

  // The embedded chat must forward the user's message together with live page
  // context; manual form edits must independently trigger a fresh observation.
  const chatPage = await context.newPage();
  await chatPage.goto(`http://127.0.0.1:${pagePort}/chat-test`);
  const chatTab = (await worker.evaluate(async () => chrome.tabs.query({})))
    .find((tab) => tab.url?.includes("/chat-test"));
  assert.ok(chatTab, "chat_test_tab_not_found");
  const chatInitialIndex = requests.length;
  await worker.evaluate(async (id) =>
    chrome.scripting.executeScript({ target: { tabId: id }, files: ["content.js"] }), chatTab.id);
  await waitFor(() => requests.length > chatInitialIndex);
  const initialFormContext = JSON.parse(requests[chatInitialIndex].messages[1].content).page_data.inputs;
  assert.ok(initialFormContext.some((slot) => slot.label.trim() === "Subscribe" && slot.text.includes("checked=false")), "unchecked_checkbox_state_missing");
  assert.ok(initialFormContext.some((slot) => slot.label.trim() === "Plan" && slot.text.includes("selected=1:Pro:pro")), "selected_option_state_missing");
  const formStateRequestIndex = requests.length;
  await chatPage.locator("#subscribe-checkbox").check();
  await chatPage.locator("#plan-select").selectOption("starter");
  const updatedFormContext = await waitFor(() => {
    for (const request of requests.slice(formStateRequestIndex)) {
      const inputs = JSON.parse(request.messages[1].content).page_data.inputs;
      const checkboxSynced = inputs.some((slot) =>
        slot.label.trim() === "Subscribe" && slot.text.includes("checked=true"));
      const selectSynced = inputs.some((slot) =>
        slot.label.trim() === "Plan" && slot.text.includes("selected=0:Starter:starter"));
      if (checkboxSynced && selectSynced) return inputs;
    }
    return null;
  }, 10_000);
  assert.ok(updatedFormContext.some((slot) => slot.label.trim() === "Subscribe" && slot.text.includes("checked=true")), "checked_checkbox_state_not_synchronized");
  assert.ok(updatedFormContext.some((slot) => slot.label.trim() === "Plan" && slot.text.includes("selected=0:Starter:starter")), "selected_option_change_not_synchronized");
  const widget = chatPage.locator("html > div");
  const collapsePoint = await widget.evaluate((element) => ({
    x: Number(element.dataset.toggleButtonX), y: Number(element.dataset.toggleButtonY),
  }));
  await chatPage.mouse.click(collapsePoint.x, collapsePoint.y);
  await waitFor(() => widget.getAttribute("data-widget-collapsed").then((value) => value === "true"));
  await widget.evaluate((element) => {
    if (element.dataset.widgetCollapsed !== "true") throw new Error("widget_collapse_state_missing");
  });
  const expandPoint = await widget.evaluate((element) => ({
    x: Number(element.dataset.toggleButtonX), y: Number(element.dataset.toggleButtonY),
  }));
  await chatPage.mouse.click(expandPoint.x, expandPoint.y);
  await waitFor(() => widget.getAttribute("data-widget-collapsed").then((value) => value === "false"));
  const widgetBox = await widget.boundingBox();
  assert.ok(widgetBox && widgetBox.width > 300, "embedded_chat_widget_missing");
  const composerY = widgetBox.y + widgetBox.height - 30;
  await chatPage.mouse.click(widgetBox.x + 110, composerY);
  await chatPage.keyboard.type("Find the current pricing");
  await chatPage.keyboard.press("Shift+Enter");
  await chatPage.keyboard.type("on this page");
  await chatPage.keyboard.press("Enter");
  const chatRequest = await waitFor(() => {
    for (const request of requests.slice(chatInitialIndex + 1)) {
      const payload = JSON.parse(request.messages[1].content);
      if (payload.goal.includes("Find the current pricing\non this page")) return payload;
    }
    return null;
  }, 10_000);
  assert.ok(chatRequest.goal.includes("Find the current pricing\non this page"),
    "chat_message_not_forwarded_to_local_model");
  assert.ok(chatRequest.page_data.inputs.some((slot) => slot.label.trim() === "Search"),
    "chat_request_missing_live_page_context");
  const manualEditIndex = requests.length;
  await chatPage.locator("#search-input").fill("manual page edit");
  await waitFor(() => requests.length > manualEditIndex, 10_000);
  const manualEditRequest = JSON.parse(requests[manualEditIndex].messages[1].content);
  assert.ok(manualEditRequest.page_data.inputs.some((slot) =>
    slot.label.trim() === "Search" && slot.text === "manual page edit"),
    "manual_page_input_did_not_refresh_context");
  await waitFor(() => widget.getAttribute("data-inference-state").then((value) => value === "idle"), 10_000);

  // The in-page composer exposes an explicit stop control. Cancelling an
  // in-flight planner request must clear this tab's daemon session without
  // affecting sessions owned by other tabs, and chat must remain usable.
  const autoHealthBeforeStop = await fetch(daemonBase + "/health");
  const sessionsBeforeStop = (await autoHealthBeforeStop.json()).sessions;
  assert.ok(sessionsBeforeStop >= 1, "expected_active_daemon_session_before_stop");
  const expectedSessionsAfterStop = sessionsBeforeStop - 1;
  const plannerCountBeforeStop = plannerStarted;
  const requestsBeforeStop = requests.length;
  holdNextPlanner = true;
  const stopWidgetBox = await widget.boundingBox();
  assert.ok(stopWidgetBox, "chat_widget_missing_before_stop_test");
  const stopComposerY = stopWidgetBox.y + stopWidgetBox.height - 30;
  await chatPage.mouse.click(stopWidgetBox.x + 110, stopComposerY);
  await chatPage.keyboard.type("Stop this long-running task");
  await chatPage.mouse.click(stopWidgetBox.x + stopWidgetBox.width - 34, stopComposerY);
  await waitFor(() => plannerStarted > plannerCountBeforeStop, 10_000);
  await waitFor(() => widget.getAttribute("data-inference-state").then((value) => value === "running"), 5_000);
  const stopPoint = await chatPage.locator("html > div").evaluate((element) => ({
    x: Number(element.dataset.stopButtonX),
    y: Number(element.dataset.stopButtonY),
  }));
  await chatPage.evaluate(() => {
    const host = document.querySelector("html > div");
    window.stopPendingObserved = false;
    new MutationObserver(() => {
      if (host.dataset.stopPending === "true") window.stopPendingObserved = true;
    }).observe(host, { attributes: true, attributeFilter: ["data-stop-pending"] });
  });
  await chatPage.mouse.click(stopPoint.x, stopPoint.y);
  await waitFor(() => widget.getAttribute("data-inference-state").then((value) => value === "idle"), 5_000);
  await waitFor(() => widget.getAttribute("data-stop-result").then((value) => value === "confirmed"), 5_000);
  assert.equal(await chatPage.evaluate(() => window.stopPendingObserved), true);
  assert.equal(await widget.getAttribute("data-composer-disabled"), "false");
  await waitFor(async () => {
    const response = await fetch(daemonBase + "/health");
    return (await response.json()).sessions === expectedSessionsAfterStop;
  }, 5_000);
  assert.equal(await chatPage.locator("html > div").count(), 1,
    "stop_must_not_remove_the_chat_widget");
  assert.equal(requests.length, requestsBeforeStop,
    "worker_must_not_run_after_user_stops_planner");
  releaseHeldPlanner?.();
  releaseHeldPlanner = null;

  const requestsAfterStop = requests.length;
  const continuationBox = await widget.boundingBox();
  assert.ok(continuationBox, "chat_widget_unavailable_after_stop");
  const continuationY = continuationBox.y + continuationBox.height - 30;
  await chatPage.mouse.click(continuationBox.x + 110, continuationY);
  await chatPage.keyboard.type("Continue with a new task");
  await chatPage.mouse.click(continuationBox.x + continuationBox.width - 34, continuationY);
  await waitFor(() => requests.length > requestsAfterStop, 10_000);
  const continuationPayload = JSON.parse(requests[requestsAfterStop].messages[1].content);
  assert.ok(continuationPayload.goal.includes("Continue with a new task"),
    "chat_did_not_resume_after_stop");
  await chatPage.close();

  // Exercise the actual Side Panel document and its runtime.Port bridge in
  // Chromium. The panel is opened as an extension page because Playwright does
  // not expose Chrome's toolbar action gesture; active-tab routing is still
  // exercised against the real extension service worker and content script.
  const panelPage = await context.newPage();
  await panelPage.goto(`chrome-extension://${backgroundReady.runtimeId}/panel.html`);
  await page.bringToFront();
  await waitFor(() => panelPage.locator("#connection").getAttribute("data-state")
    .then((state) => state === "ready"), 10_000);
  await waitFor(() => panelPage.locator("#scopeText").textContent()
    .then((value) => value.includes("127.0.0.1")), 10_000);
  const panelRequestStart = requests.length;
  await panelPage.locator("#message").fill("Side Panel gerçek Chromium iletişim testi");
  await panelPage.locator("#send").click();
  await waitFor(() => requests.slice(panelRequestStart).some((request) =>
    JSON.parse(request.messages[1].content).goal.includes("Side Panel gerçek Chromium iletişim testi")), 10_000);
  await waitFor(() => panelPage.locator(".message.user").count().then((count) => count === 1), 5_000);
  assert.equal(await panelPage.locator(".message.user").first().textContent(),
    "Side Panel gerçek Chromium iletişim testi");

  // Stop must travel from the panel through the background/content bridge to
  // the existing daemon cancellation path, not merely change panel visuals.
  const sessionsBeforePanelStop = (await (await fetch(daemonBase + "/health")).json()).sessions;
  holdNextPlanner = true;
  const plannerBeforePanelStop = plannerStarted;
  await panelPage.locator("#message").fill("Side Panel durdurma entegrasyon testi");
  await panelPage.locator("#send").click();
  await waitFor(() => plannerStarted > plannerBeforePanelStop, 10_000);
  await waitFor(() => panelPage.locator("#stop").isDisabled().then((disabled) => !disabled), 5_000);
  await panelPage.locator("#stop").click();
  await waitFor(async () => {
    const health = await (await fetch(daemonBase + "/health")).json();
    return health.sessions < sessionsBeforePanelStop;
  }, 10_000);
  releaseHeldPlanner?.();
  releaseHeldPlanner = null;
  await waitFor(() => panelPage.locator("#stop").isDisabled(), 5_000);
  assert.equal(await panelPage.locator("#stop").isDisabled(), true,
    "side_panel_stop_control_not_reset_after_cancellation");

  // Exercise the real extension poll -> exact-document content-script click
  // -> post-action observation -> correlated result receipt path.
  await waitFor(() => panelPage.locator("#contextStart").isEnabled(), 10_000);
  const clickCountBeforeAgeNew = await page.evaluate(() => window.clickCount);
  await panelPage.evaluate(() => document.querySelector("#contextStart").click());
  await waitFor(() => ageNewObservations.some((entry) =>
    typeof entry.payload.context_source_id === "string" &&
    entry.payload.context_source_id.length === 32 &&
    entry.receipt?.event_id
  ), 15_000);
  const triggerAgeNewTask = async (entry) => {
    const response = await fetch(`http://127.0.0.1:${ageNewControlPort}/execute`, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + ageNewControlToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        tab_id: entry.payload.tab_id,
        browser_session_id: entry.payload.browser_session_id,
        observation_event_id: entry.receipt.event_id,
      }),
    });
    const body = await response.json();
    assert.equal(response.status, 202, "age_new_task_trigger_rejected: " + JSON.stringify(body));
    return body;
  };
  // First prove trusted physical input blocks dispatch without failing the Task.
  // The same Task then retries only against a newer durable observation.
  const observationsBeforeStaleCommand = ageNewObservations.length;
  holdNextAgeNewCommandResponse = true;
  await page.evaluate(() => {
    document.querySelector("#result").textContent = "Age New stale-input fixture";
  });
  await waitFor(() => ageNewObservations.length > observationsBeforeStaleCommand &&
    ageNewObservations.at(-1)?.receipt?.event_id &&
    ageNewObservations.at(-1)?.payload.context_source_id, 15_000);
  const staleTaskObservation = [...ageNewObservations].reverse().find((entry) =>
    entry.receipt?.event_id && entry.payload.context_source_id
  );
  const pollCountBeforeStaleTask = ageNewCommandPolls.length;
  await waitFor(() => ageNewCommandPolls.some((entry) =>
    entry.payload.observation_event_id === staleTaskObservation.receipt.event_id
  ), 15_000);
  await triggerAgeNewTask(staleTaskObservation);
  try {
    await waitFor(() => typeof releaseHeldAgeNewCommand === "function", 15_000);
  } catch (error) {
    const status = await fetch(
      `http://127.0.0.1:${ageNewControlPort}/status`,
      { headers: { Authorization: "Bearer " + ageNewControlToken } },
    ).then((response) => response.json());
    throw new Error("age_new_stale_command_not_claimed:" + JSON.stringify({
      execution: status.executions[0],
      new_poll_count: ageNewCommandPolls.length - pollCountBeforeStaleTask,
      recent_polls: ageNewCommandPolls.slice(-8).map((item) => item.payload),
      recent_poll_responses: ageNewCommandPollResponses.slice(-8),
      diagnostics: diagnostics.slice(-8),
      cause: error.message,
    }));
  }
  const clickCountBeforeStaleCommand = await page.evaluate(() => window.clickCount);
  await page.mouse.click(5, 5);
  releaseHeldAgeNewCommand();
  releaseHeldAgeNewCommand = null;
  await waitFor(() => ageNewCommandResults.some((result) =>
    result.dispatch_state === "not_dispatched" &&
    result.error_code === "invalid_or_stale_age_new_command"
  ), 15_000);
  assert.equal(
    await page.evaluate(() => window.clickCount),
    clickCountBeforeStaleCommand,
    "trusted_physical_input_must_prevent_browser_dispatch",
  );
  const staleTaskStatus = await waitFor(async () => {
    const status = await fetch(
      `http://127.0.0.1:${ageNewControlPort}/status`,
      { headers: { Authorization: "Bearer " + ageNewControlToken } },
    ).then((response) => response.json());
    return status.executions[0]?.outcome === "failed" ? status : false;
  }, 10_000);
  assert.equal(staleTaskStatus.executions[0]?.operation_status, "failed");
  assert.equal(staleTaskStatus.executions[0]?.error_code, "invalid_or_stale_age_new_command");
  assert.equal(staleTaskStatus.executions[0]?.tool_name, "age_work_browser_click_v1");
  assert.equal(staleTaskStatus.executions[0]?.model_call_count, 2);
  assert.equal(staleTaskStatus.executions[0]?.resource_id, "chromium-browser");
  assert.equal(staleTaskStatus.executions[0]?.resource_kind, "desktop");
  assert.equal(
    staleTaskStatus.executions[0]?.final_text,
    "The approved browser action was processed.",
  );

  // A fresh observation is mandatory before retrying the still-running Task.
  const observationsBeforeSuccessfulCommand = ageNewObservations.length;
  await page.evaluate(() => {
    document.querySelector("#result").textContent = "Age New success fixture";
  });
  await waitFor(() => ageNewObservations.length > observationsBeforeSuccessfulCommand &&
    ageNewObservations.at(-1)?.receipt?.event_id &&
    ageNewObservations.at(-1)?.payload.context_source_id, 15_000);
  const successfulTaskObservation = [...ageNewObservations].reverse().find((entry) =>
    entry.receipt?.event_id && entry.payload.context_source_id &&
    entry.receipt.event_id !== staleTaskObservation.receipt.event_id
  );
  assert.ok(successfulTaskObservation);
  const pollCountBeforeSuccessfulTask = ageNewCommandPolls.length;
  await waitFor(() => ageNewCommandPolls.some((entry) =>
    entry.payload.observation_event_id === successfulTaskObservation.receipt.event_id
  ), 15_000);
  await triggerAgeNewTask(successfulTaskObservation);
  await waitFor(() => ageNewCommandResults.some((result) =>
    result.dispatch_state === "succeeded"
  ), 20_000);
  const successfulAgeNewResult = ageNewCommandResults.find((result) =>
    result.dispatch_state === "succeeded"
  );
  assert.ok(successfulAgeNewResult?.observation_event_id);
  assert.equal(
    await page.evaluate(() => window.clickCount),
    clickCountBeforeAgeNew + 1,
    "fresh_task_command_must_dispatch_exactly_once",
  );
  assert.ok(ageNewCommandPolls.length > pollCountBeforeSuccessfulTask);
  const successfulTaskStatus = await waitFor(async () => {
    const status = await fetch(
      `http://127.0.0.1:${ageNewControlPort}/status`,
      { headers: { Authorization: "Bearer " + ageNewControlToken } },
    ).then((response) => response.json());
    return status.executions[1]?.outcome === "succeeded" ? status : false;
  }, 10_000);
  const completedExecution = successfulTaskStatus.executions[1];
  assert.equal(completedExecution.operation_status, "succeeded");
  assert.equal(completedExecution.tool_name, "age_work_browser_click_v1");
  assert.equal(completedExecution.model_call_count, 4);
  assert.equal(completedExecution.resource_id, "chromium-browser");
  assert.equal(completedExecution.resource_kind, "desktop");
  assert.equal(completedExecution.final_text, "The approved browser action was processed.");
  assert.equal(completedExecution.task_state, "Succeeded");
  assert.equal(completedExecution.verification_status, "passed");
  assert.equal(completedExecution.side_effects_reconciled, true);
  assert.equal(completedExecution.agent_state, "dormant");
  assert.equal(completedExecution.task_lease_status, "revoked");
  assert.equal(completedExecution.resource_lease_status, "revoked");
  assert.equal(completedExecution.supervisor_action, "terminal");

  await panelPage.evaluate(() => document.querySelector("#contextEnd").click());
  await waitFor(() => panelPage.locator("#contextState").textContent()
    .then((value) => value.includes("bağlı değil")), 10_000);

  // Keep the panel document alive for the focus, restricted-page and reload
  // lifecycle checks below. The browser context is closed in the outer finally.
  // The panel is associated with the browser window that owns its extension
  // page. Focusing other windows must not leak their active tab into this panel.
  const primaryTab = tabId;
  assert.ok(Number.isInteger(primaryTab), "primary_tab_for_window_focus_test_missing");
  const panelWindow = await worker.evaluate(async () => {
    const [panelTab] = await chrome.tabs.query({ url: chrome.runtime.getURL("panel.html") });
    const [activeTab] = await chrome.tabs.query({ active: true, windowId: panelTab?.windowId });
    return { windowId: panelTab?.windowId ?? null, activeTabId: activeTab?.id ?? null };
  });
  assert.ok(Number.isInteger(panelWindow.windowId), "panel_browser_window_missing");
  assert.equal(panelWindow.activeTabId, primaryTab, "panel_window_primary_tab_mismatch");
  const windowA = await worker.evaluate(async (url) =>
    chrome.windows.create({ url, focused: true }), `http://127.0.0.1:${pagePort}/window-a`);
  const windowATabId = windowA.tabs?.[0]?.id;
  assert.ok(Number.isInteger(windowATabId), "window_a_tab_missing");
  await waitFor(async () => {
    const [tab] = await worker.evaluate(async () =>
      chrome.tabs.query({ active: true, lastFocusedWindow: true }));
    return tab?.id === windowATabId;
  }, 10_000);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await panelPage.locator("#scopeText").getAttribute("data-tab-id"),
    String(primaryTab), "panel_context_leaked_from_window_a");
  assert.equal(await panelPage.locator("#scopeText").getAttribute("data-window-id"),
    String(panelWindow.windowId), "panel_window_identity_changed_on_window_a_focus");

  const windowB = await worker.evaluate(async (url) =>
    chrome.windows.create({ url, focused: true }), `http://127.0.0.1:${pagePort}/window-b`);
  const windowBTabId = windowB.tabs?.[0]?.id;
  assert.ok(Number.isInteger(windowBTabId), "window_b_tab_missing");
  await waitFor(async () => {
    const [tab] = await worker.evaluate(async () =>
      chrome.tabs.query({ active: true, lastFocusedWindow: true }));
    return tab?.id === windowBTabId;
  }, 10_000);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await panelPage.locator("#scopeText").getAttribute("data-tab-id"),
    String(primaryTab), "panel_context_leaked_from_window_b");
  assert.equal(await panelPage.locator("#scopeText").getAttribute("data-window-id"),
    String(panelWindow.windowId), "panel_window_identity_changed_on_window_b_focus");

  await worker.evaluate(async (id) => chrome.windows.update(id, { focused: true }), panelWindow.windowId);
  await waitFor(async () => {
    const [tab] = await worker.evaluate(async (id) =>
      chrome.tabs.query({ active: true, windowId: id }), panelWindow.windowId);
    return tab?.id === primaryTab;
  }, 10_000);
  assert.equal(await panelPage.locator("#scopeText").getAttribute("data-tab-id"),
    String(primaryTab), "panel_context_not_restored_to_owning_window");


  // Chrome internal pages are intentionally outside activeTab injection access.
  // Verify that the real scripting API rejects injection and that the panel
  // surfaces the access boundary instead of claiming the page is connected.
  const restrictedTab = await worker.evaluate(async () =>
    chrome.tabs.create({ url: "chrome://settings", active: true }));
  assert.ok(Number.isInteger(restrictedTab.id), "restricted_chrome_tab_not_created");
  const restrictedInjection = await worker.evaluate(async (id) => {
    try {
      await chrome.scripting.executeScript({ target: { tabId: id }, func: () => true });
      return { rejected: false, error: "" };
    } catch (error) {
      return { rejected: true, error: String(error?.message || error) };
    }
  }, restrictedTab.id);
  assert.equal(restrictedInjection.rejected, true, "chrome_internal_page_injection_unexpectedly_succeeded");
  await waitFor(() => panelPage.locator("#connection").getAttribute("data-state")
    .then((state) => state === "error"), 10_000);
  assert.match(await panelPage.locator("#statusText").textContent(), /erişim izni yok|gözlemci başlatılamadı/);

  // Reopening/reloading the extension panel document must re-query the active
  // tab and recover after returning to a user-accessible page.
  await worker.evaluate(async (id) => chrome.tabs.remove(id), restrictedTab.id);
  // Return to the original tab where the toolbar action granted activeTab.
  // Reload must recover there; access to newly created tabs remains denied.
  await worker.evaluate(async (id) => chrome.tabs.update(id, { active: true }), primaryTab);
  await panelPage.reload();
  await waitFor(() => panelPage.locator("#connection").getAttribute("data-state")
    .then((state) => state === "ready"), 10_000);
  await waitFor(() => panelPage.locator("#scopeText").textContent()
    .then((value) => value.includes("127.0.0.1")), 10_000);
  await worker.evaluate(async (ids) => {
    await chrome.windows.remove(ids[0]);
    await chrome.windows.remove(ids[1]);
  }, [windowA.id, windowB.id]);

  // Limitation: Playwright cannot synthesize the Chrome toolbar action gesture
  // that opens chrome.sidePanel.open(). This covers the real panel document,
  // Port, background routing, focus events and restricted-page failure, but
  // does not claim to automate the native Side Panel container itself.

  await waitFor(() => ageNewTabClosures.length >= 1, 5_000);
  for (const close of ageNewTabClosures) {
    const matchingObservation = ageNewObservations.find((entry) =>
      entry.payload.tab_id === close.payload.tab_id &&
      entry.payload.browser_session_id === close.payload.browser_session_id);
    assert.ok(matchingObservation, "tab_close_must_match_a_previously_observed_browser_session");
    assert.equal(close.authorization, "Bearer " + ageNewToken);
  }

  assert.ok(ageNewObservations.length >= 4, "age_new_observation_bridge_not_continuously_publishing");
  for (const entry of ageNewObservations) {
    const serialized = JSON.stringify(entry.payload);
    assert.equal(serialized.includes("private_query"), false);
    assert.equal(serialized.includes("person@example.test"), false);
    assert.equal(Object.hasOwn(entry.payload, "goal"), false);
  }

  // Reuse the already observed primary tab. This avoids introducing a new
  // document/session while testing the acknowledgement ordering boundary.
  const raceObservationStart = ageNewObservations.length;
  const raceTabId = `chrome-tab-${tabId}`;
  holdAgeNewObservationForTab = raceTabId;
  await page.locator("#result").evaluate((element) => {
    element.textContent = "close race observation";
  });
  await waitFor(() => ageNewObservations.length > raceObservationStart &&
    typeof releaseHeldAgeNewObservation === "function")
    .catch(() => {
      throw new Error("age_new_race_observation_timeout diagnostics=" + diagnostics.join(" | ") +
        " observed=" + JSON.stringify(ageNewObservations.slice(-4).map((entry) => ({
          tab_id: entry.payload.tab_id, page_url: entry.payload.page_url,
        }))) + " ingress=" + ageNewIngressLogs.join("").slice(-2000));
    });
  await worker.evaluate(async (id) => chrome.tabs.remove(id), tabId);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(ageNewTabClosures.some((close) => close.payload.tab_id === raceTabId), false,
    "tab_close_must_wait_for_pending_observation_acknowledgement");
  const acceptedRaceObservation = ageNewObservations.slice(raceObservationStart).find((entry) =>
    entry.payload.tab_id === raceTabId);
  releaseHeldAgeNewObservation?.();
  releaseHeldAgeNewObservation = null;
  await waitFor(() => ageNewTabClosures.some((close) => close.payload.tab_id === raceTabId), 5_000)
    .catch(() => {
      throw new Error("age_new_tab_close_timeout diagnostics=" + diagnostics.join(" | ") +
        " ingress=" + ageNewIngressLogs.join("").slice(-2000));
    });
  const raceClose = ageNewTabClosures.find((close) => close.payload.tab_id === raceTabId);
  assert.equal(raceClose.payload.tab_id, acceptedRaceObservation.payload.tab_id);
  assert.equal(raceClose.payload.browser_session_id, acceptedRaceObservation.payload.browser_session_id);

  const persisted = readAgeNewDatabaseState(ageNewDbPath);
  assert.equal(persisted.observations.length, ageNewObservations.length);
  assert.equal(persisted.tab_closures.length, ageNewTabClosures.length);
  assert.ok(persisted.node_types.BrowserTab >= 1);
  assert.ok(persisted.node_types.Page >= 1);
  assert.ok(persisted.node_types.Observation >= persisted.observations.length);
  for (const event of [...persisted.observations, ...persisted.tab_closures]) {
    assert.equal(event.workspace_id, "workspace-e2e");
    const serialized = JSON.stringify(event.payload);
    for (const secret of [
      "Bearer " + "b".repeat(32), "1234567890123", "DE89370400440532013000",
      "a@b", "12345", "2000-01-01", "1234567", "person-label@example.test",
      "AKIA1234567890ABCDEF", "ghp_" + "a".repeat(36), "-----BEGIN PRIVATE KEY-----",
      "123-45-6789", "do-not-send-password-123!", "npm_" + "n".repeat(36),
      "glpat-" + "g".repeat(24), "AIza" + "A".repeat(35),
      "sk_" + "live_" + "s".repeat(24), "xoxb-" + "x".repeat(10),
      "person@example.test", "private_query",
    ]) assert.equal(serialized.includes(secret), false);
  }
  console.log("Browser E2E passed against the real Age New ingress: authenticated extension delivery, server-side validation, durable event persistence, graph projection, tab-close lifecycle, and fail-closed redaction.");
} finally {
  releaseHeldAgeNewObservation?.();
  if (context) await context.close().catch(() => {});
  if (daemon && daemon.exitCode === null) {
    daemon.kill("SIGTERM");
    await Promise.race([once(daemon, "exit"), new Promise((resolve) => setTimeout(resolve, 2000))]);
  }
  if (pageServer) await new Promise((resolve) => pageServer.close(resolve));
  if (llmServer) await new Promise((resolve) => llmServer.close(resolve));
  if (ageNewIngressProcess && ageNewIngressProcess.exitCode === null) {
    ageNewIngressProcess.kill("SIGTERM");
    await Promise.race([
      once(ageNewIngressProcess, "exit"),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
  }
  if (ageNewServer) await new Promise((resolve) => ageNewServer.close(resolve));
  await rm(userDataDir, { recursive: true, force: true });
}
