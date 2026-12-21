import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium } from "playwright";

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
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
const requests = [];
const diagnostics = [];
let actionMode = "none";
let daemon;
let context;
let pageServer;
let llmServer;

try {
  pageServer = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(`<!doctype html>
      <html><body>
        <form id="search">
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
          <button type="button" id="action-button">Run action</button>
          <button type="submit" id="submit-button">Submit</button>
        </form>
        <div id="result" role="status" aria-live="polite">Loading</div>
        <script>
          window.submitCount = 0;
          window.actionCount = 0;
          document.querySelector("#action-button").addEventListener("click", () => { window.actionCount += 1; });
          document.querySelector("form").addEventListener("submit", (event) => {
            event.preventDefault();
            window.submitCount += 1;
          });
        </script>
      </body></html>`);
  });
  const pagePort = await listen(pageServer);

  llmServer = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const payload = JSON.parse(raw);
    requests.push(payload);
    const userMessage = JSON.parse(payload.messages[1].content);
    const candidates = [...(userMessage.page_data.inputs || []), ...(userMessage.page_data.changed || [])];
    const requestedTarget = actionMode === "click"
      ? candidates.find((slot) => slot.kind === "action" && slot.role === "button")
      : null;
    const action = requestedTarget
      ? { type: "click", input_target_slot_id: null,
          action_target_slot_id: requestedTarget.slot_id, value: null }
      : { type: "none", input_target_slot_id: null, action_target_slot_id: null, value: null };
    const card = JSON.stringify({
      intent: "Sonucu doğrula",
      target_slot_id: "s7",
      risk: "low",
      confidence: 1.0,
      instruction_for_user: "Sonuç listesini kontrol et",
      expected_output_slot: null,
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

  let worker = context.serviceWorkers()[0];
  if (!worker) worker = await context.waitForEvent("serviceworker", { timeout: 10_000 });
  const backgroundReady = await worker.evaluate(() => ({ runtimeId: chrome.runtime.id, manifest: chrome.runtime.getManifest().manifest_version }));
  await worker.evaluate(({ host, port }) => chrome.storage.local.set({ host, port }), {
    host: "127.0.0.1", port: daemonPort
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
  page.on("pageerror", (error) => diagnostics.push("page-error:" + error.message));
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
  const firstUserMessage = JSON.parse(requests[0].messages[1].content);
  assert.equal(firstUserMessage.page_data.inputs[0].text, "[REDACTED]");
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

  await waitFor(() => page.evaluate(() => {
    const host = document.querySelector("html > div[data-feedback-id]");
    return host?.dataset.feedbackState === "pending";
  }));
  const feedbackButtonPoint = await page.evaluate(() => {
    const host = document.querySelector("html > div[data-feedback-id]");
    const rect = host.getBoundingClientRect();
    return { x: rect.x + 52, y: rect.y + rect.height - 34 };
  });
  await page.mouse.click(feedbackButtonPoint.x, feedbackButtonPoint.y);
  await waitFor(() => page.evaluate(() =>
    document.querySelector("html > div[data-feedback-id]")?.dataset.feedbackState === "recorded"));
  const feedbackEvents = (await readFile(auditPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    .filter((event) => event.event === "USER_FEEDBACK");
  assert.equal(feedbackEvents.length, 1);
  assert.equal(feedbackEvents[0].rating, "helpful");
  assert.equal(typeof feedbackEvents[0].advice_id, "string");
  assert.equal("advice" in feedbackEvents[0], false);

  await page.evaluate(() => {
    history.pushState({}, "", "/spa-route?private_query=still-private");
    history.pushState({}, "", "/spa-transient?private_query=transient");
    return new Promise((resolve) => {
      addEventListener("popstate", () => {
        history.replaceState({}, "", "/spa-final?private_query=final");
        resolve();
      }, { once: true });
      history.back();
    });
  });
  await page.locator("#result").evaluate((element) => { element.textContent = "Updated results"; });
  try {
    await waitFor(() => requests.length >= 2);
  } catch {
    const health = await fetch(daemonBase + "/health").then((response) => response.json()).catch((error) => ({ error: error.message }));
    const browserState = await page.evaluate(() => ({
      url: location.href,
      result: document.querySelector("#result")?.innerText,
      submitCount: window.submitCount,
      agentHostCount: document.querySelectorAll("html > div").length
    })).catch((error) => ({ error: error.message }));
    throw new Error("spa_second_model_request_missing requests=" + requests.length +
      " daemon=" + JSON.stringify(health) + " page=" + JSON.stringify(browserState) +
      " runtime=" + diagnostics.join(" | "));
  }
  const secondUserMessage = JSON.parse(requests[1].messages[1].content);
  assert.equal(JSON.stringify(requests[1]).includes("private_query"), false);
  assert.equal(await page.evaluate(() => location.pathname), "/spa-final");
  assert.ok(secondUserMessage.page_data.changed.some((slot) => slot.text.includes("Updated results")));
  assert.equal(await page.evaluate(() => window.submitCount), 0);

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
    await waitFor(() => requests.length >= 3);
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
  const restartedUserMessage = JSON.parse(requests[2].messages[1].content);
  assert.ok(restartedUserMessage.page_data.changed.some((slot) => slot.text.includes("After worker restart")));
  assert.equal(JSON.stringify(requests[2]).includes("private_query"), false);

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

  // A full document navigation must stop the prior document's daemon session.
  await page.goto(`http://127.0.0.1:${pagePort}/full-navigation?private_query=must-not-leak`);
  await waitFor(async () => {
    const response = await fetch(daemonBase + "/health");
    const health = await response.json();
    return health.sessions === 0;
  }, 5_000);

  // A fresh document can establish a new session after navigation.
  actionMode = "click";
  await worker.evaluate(async (id) => {
    await chrome.scripting.executeScript({ target: { tabId: id }, files: ["content.js"] });
  }, tabId);
  await waitFor(() => requests.length >= 4);
  assert.equal(JSON.stringify(requests[3]).includes("private_query"), false);
  await waitFor(() => page.evaluate(() =>
    document.querySelector("html > div[data-action-type='click']")?.dataset.actionState === "pending"));
  assert.equal(await page.evaluate(() => window.actionCount), 0,
    "browser action must not execute before explicit user confirmation");
  await waitFor(() => page.evaluate(() => {
    const host = document.querySelector("html > div[data-action-type='click']");
    return Number.isFinite(Number(host?.dataset.actionButtonX)) &&
      Number.isFinite(Number(host?.dataset.actionButtonY));
  }));
  const actionButtonPoint = await page.evaluate(() => {
    const host = document.querySelector("html > div[data-action-type='click']");
    return { x: Number(host.dataset.actionButtonX), y: Number(host.dataset.actionButtonY) };
  });
  assert.ok(Number.isFinite(actionButtonPoint.x) && actionButtonPoint.x > 0 &&
    Number.isFinite(actionButtonPoint.y) && actionButtonPoint.y > 0,
    "action confirmation button coordinates unavailable");
  await page.mouse.click(actionButtonPoint.x, actionButtonPoint.y);
  await waitFor(() => page.evaluate(() => {
    const host = document.querySelector("html > div[data-action-type='click']");
    return host && !["pending", "authorizing"].includes(host.dataset.actionState);
  }));
  const actionOutcome = await page.evaluate(() => {
    const host = document.querySelector("html > div[data-action-type='click']");
    return { state: host?.dataset.actionState, error: host?.dataset.actionError };
  });
  assert.equal(actionOutcome.state, "applied", "action authorization/execution failed: " + JSON.stringify(actionOutcome));
  assert.equal(await page.evaluate(() => window.actionCount), 1,
    "confirmed action must execute exactly once");
  const actionEvents = (await readFile(auditPath, "utf8")).trim().split("\n")
    .map((line) => JSON.parse(line)).filter((event) => event.event === "ACTION_AUTHORIZED");
  assert.equal(actionEvents.length, 1);
  assert.equal(actionEvents[0].action_type, "click");
  assert.equal(await page.evaluate(() => window.submitCount), 0);

  // Re-injection is the explicit user stop action.
  await worker.evaluate(async (id) => {
    await chrome.scripting.executeScript({ target: { tabId: id }, files: ["content.js"] });
  }, tabId);
  await waitFor(async () => {
    const response = await fetch(daemonBase + "/health");
    const health = await response.json();
    return health.sessions === 0;
  }, 5_000);

  console.log("Browser E2E passed: DOM observation, privacy masking, SPA freshness, full navigation, daemon inference, user-confirmed click authorization, and stop.");
} finally {
  if (context) await context.close().catch(() => {});
  if (daemon && daemon.exitCode === null) {
    daemon.kill("SIGTERM");
    await Promise.race([once(daemon, "exit"), new Promise((resolve) => setTimeout(resolve, 2000))]);
  }
  if (pageServer) await new Promise((resolve) => pageServer.close(resolve));
  if (llmServer) await new Promise((resolve) => llmServer.close(resolve));
  await rm(userDataDir, { recursive: true, force: true });
}
