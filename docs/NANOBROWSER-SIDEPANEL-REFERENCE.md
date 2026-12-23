# Age_work — NanoBrowser Side Panel reference

**Status:** User-approved implementation baseline (2026-12-22).  
**Repository base:** `16b6309246769724fa5adcea67b22063c5c32c2e`

## Product decision

The primary everyday interface is Chrome's native right-hand **Side Panel**. The active website remains in the main browser viewport. Do not build a full-page dashboard, a full-page web application, or an injected page overlay as the primary UI. The extension Options page remains a separate configuration surface.

## UI capability inventory

### P0 — first implementation boundary
- Side Panel entry point and active-tab scope.
- Natural-language chat composer and transcript.
- Live agent status and activity events.
- Run state, errors, and a real stop/cancel path.
- Advice and action cards, including explicit helpful/not-helpful feedback.
- Explicit approval affordance for high-risk actions.
- Local daemon/model connection status and Options shortcut.

### P1 — subsequent bounded increments
- Conversation history and resume.
- File/image attachment and screenshot context.
- Result export (Markdown/CSV where supported).
- Clear active-tab context and tab switching.

### P2 — not part of this P0 implementation
- Voice input.
- Saved prompt library.
- Multiple model-provider catalog.
- Advanced reasoning-effort selector.
These require separate scope approval or a later product phase.

## Runtime architecture

```text
Chrome Side Panel (chat, transcript, controls, approval cards)
          |
          | typed chrome.runtime.Port messages
          v
MV3 background service worker (tab routing, event fan-out)
          |
          | chrome.tabs.sendMessage / validated runtime messages
          v
Content script (DOM observation, privacy filtering, typed actions)
          |
          v
Local Python daemon (authoritative orchestration and risk policy)
          |
          v
Local llama.cpp endpoint
```

- The Side Panel is a view/controller, not the source of truth for task execution.
- The daemon remains the authoritative policy and orchestration boundary.
- The content script observes the active page and executes only the existing typed, freshness-bound action contract.
- UI messages and page events are untrusted input. Render text with `textContent`; never inject HTML from page/model data.
- The UI must not claim an action succeeded until the content script has re-observed and verified the effect.
- A Side Panel disconnect/reload must not be interpreted as a task cancellation. The UI reconnects to the MV3 worker and rehydrates the active tab's bounded in-memory transcript/advice state.

## Security and compatibility invariants

- Preserve origin/session/sequence/slot freshness checks, privacy masking, bounded payloads, one-time advice IDs, deterministic authorization, and result verification.
- Preserve high-risk explicit confirmation; low/medium-risk actions remain subject to daemon authorization.
- Keep local daemon host permissions restricted to loopback.
- Do not add `debugger`, `<all_urls>`, broad host permissions, or unnecessary browser permissions.
- CI, build, and tests use GitHub-hosted runners only; self-hosted runner remains disabled.
- Existing Options page remains separate. No full-page dashboard is introduced.

## Implementation order

1. Native Side Panel entry point, shell, typed Port bridge, active-tab binding.
2. Content-script event bridge for chat, status, advice, approval, action result, and stop.
3. Remove page-injected UI as a user-facing surface once the Side Panel flow is verified.
4. Add P0 regression/E2E coverage on GitHub-hosted Chromium.
5. P1/P2 remain deferred until P0 acceptance and explicit scope decision.

## Acceptance criteria for P0

- Clicking the extension action opens Chrome's right Side Panel adjacent to the active page.
- No user-facing chat overlay is rendered inside the website.
- User messages, agent responses, status, advice, approval, and action outcomes appear in the Side Panel.
- Stop reaches the existing cancellation path; the UI does not merely stop an animation.
- High-risk action requires explicit user confirmation and daemon authorization.
- Action success is shown only after fresh page observation verifies the result.
- Side Panel reload/close does not cancel an in-flight daemon task.
- Existing unit tests, build, manifest validation, and relevant Chromium E2E checks pass.
