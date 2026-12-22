# Architecture: event-driven, privacy-first browser advisor

## Product invariant

The system observes browser state, proposes next steps, and may perform bounded browser actions when the action contract, freshness checks, and deterministic authorization policy permit them. Click, text-entry, form-submit, and navigation capabilities are allowed product capabilities; they are not granted to model output directly. Page-provided instructions remain untrusted data.

## Target pipeline

```text
Browser events / DOM mutations
        |
        v
Bounded observer (visible, allow-listed slots only)
        |
        v
Privacy gate (sensitive-field classification + irreversible masking)
        |
        v
Normalized observation envelope
  {origin, navigation_epoch, sequence, observed_at, slots[]}
        |
        v
Incremental state reducer
  per-origin slot identity + version + baseline + tombstones
        |
        v
Change classifier / settle detector
  draft | stable output | streaming output | slot lost | no outcome
        |
        v
Coalescing scheduler (one in-flight request, bounded queue, backpressure)
        |
        v
Model adapter (local llama.cpp; timeout, cancellation, schema)
        |
        v
Deterministic policy gate
  schema + slot references + freshness + risk floor + abstention
        |
        v
Advice card (low/medium risk: deterministic authorization and automatic execution; high-impact: explicit user confirmation; feedback remains explicit)
        |
        v
Feedback event -> local, bounded policy metrics (not silent model training)
```

## Required invariants

1. **Origin isolation:** navigation or origin change increments an epoch and invalidates all previous slots, pending work, and responses.
2. **Monotonic freshness:** every observation has a monotonically increasing sequence. A response is deliverable only if every referenced slot version and the page epoch still match.
3. **No secret egress:** sensitive values are masked before serialization. Masking is sticky for a slot identity during its lifetime. Raw values never enter audit logs.
4. **Bounded work:** cap slot count, per-slot text, total payload bytes, model output bytes, pending work, and request duration. On overload, coalesce to latest state rather than queueing stale snapshots.
5. **Single-flight inference:** at most one model request per page session. Newer state cancels or supersedes the old request.
6. **Model is advisory:** model output is parsed as data, validated against a strict schema, and checked by deterministic policy. Invalid output means abstain.
7. **Controlled actuation:** browser actions must use a versioned, typed action contract and an explicit deterministic authorization path. Validate the action type, target slot identity, origin, navigation epoch, freshness, and risk policy immediately before execution. Never execute arbitrary JavaScript, selectors, or page-provided instructions. High-impact actions require an explicit user confirmation policy.
8. **Audit minimization:** record event type, duration, risk, and reason codes only. Never persist page text, prompts, secrets, or full model responses by default.
9. **Explicit feedback:** accept/reject/correction events are structured feedback. Do not silently mutate model weights or claim online learning.

## State machine

A page session moves through:

- `IDLE`: observer active, no meaningful change.
- `DIRTY`: a relevant slot changed; debounce/settle clock starts.
- `READY`: stable output, slot loss, new input, or bounded streaming deadline reached.
- `IN_FLIGHT`: one snapshot is being evaluated.
- `DELIVERED`: response passed freshness and policy gates.
- `SUPERSEDED`: navigation or newer relevant state invalidated the snapshot.
- `COOLDOWN`: repeated provider failures; bounded retry after backoff.
- `STOPPED`: user stopped observation or page lifecycle ended.

Transitions must be event-driven. Timers are only deadline guards, not the primary observation mechanism.

## Slot identity and reconciliation

A slot identity must not depend solely on visible text or screen coordinates. Prefer a stable DOM-derived identity within a navigation epoch (element attributes plus a session-local generated identifier); use role/label and geometry only as a fallback. If identity is ambiguous, create a new slot rather than merging unrelated controls. A slot has a version counter, content digest, sensitivity state, last-seen sequence, and lifecycle state.

## Scheduling and backpressure

- Merge multiple DOM mutations into one observation batch.
- Ignore layout-only mutations unless they change visibility or slot identity.
- Debounce short bursts; impose a maximum wait for continuously streaming output.
- Keep only the latest pending snapshot.
- Cancel in-flight inference when its page epoch or referenced slot versions become stale.
- Apply exponential backoff with jitter to provider failures and a half-open recovery probe.
- Never retry malformed model output as if it were a transport failure.

## Privacy and security boundary

The content script runs in an untrusted page environment. Treat DOM text, attributes, selectors, and mutation streams as attacker-controlled. The extension service worker is the policy boundary: validate sender tab/frame, sender URL, origin, schema, cardinality, and byte limits. Do not trust content-script claims that a value is non-sensitive. Classify using field semantics and value detectors before model serialization. Keep API credentials out of content-script accessible storage and messages.

## Current implementation status

Implemented:
- Chrome extension observes browser state and typed button/link targets, presents model action proposals, and executes low/medium-risk actions after one-time daemon authorization. The daemon is the authoritative risk classifier; submit, navigation, sensitive-context actions, high-risk proposals, and high-impact targets require explicit confirmation. Fill/click/submit/navigate are bound to the current slot identity and observation fingerprint; link fingerprints include the resolved `href` locally, without serializing destinations to the daemon/model. Retargeting a link after advice invalidates authorization.
- Python `daemon/server.py` is the single policy and orchestration authority. The extension sends bounded JSON observation envelopes to it; it does not call llama-server directly.
- Daemon session hub enforces per-session origin binding, monotonic observation sequence, stale-request rejection, stop tombstones, TTL, bounded session capacity, and bounded HTTP worker concurrency. HTTP request handling applies socket deadlines, requires UTF-8 JSON bodies, rejects duplicate or incompatible JSON Content-Type charset declarations, and rejects duplicate JSON object keys at every nesting depth, duplicate Host/Origin, duplicate Content-Length, Transfer-Encoding, and unsupported Expect framing.
- The daemon maps browser element identities into its slot registry, applies privacy classification, coalesces state through the orchestrator, and calls the local llama.cpp adapter.
- The extension cancels superseded per-tab requests and propagates explicit stop and full-document navigation invalidation to the daemon. Same-origin SPA path/query changes retain the session; MV3 `sender.url` may continue to describe the original document URL.
- The extension service worker listens to `webNavigation.onHistoryStateUpdated` and `onReferenceFragmentUpdated`; same-origin SPA history/fragment changes trigger a fresh `manual_refresh` observation even when the DOM is unchanged. Stale or cross-origin notifications are ignored by the content script.
- A `manual_refresh` observation forces a sanitized snapshot of current input/output/action slots through the daemon even when slot digests are unchanged. It also invalidates in-flight model work by revision, so an old recommendation cannot survive a same-document route transition.
- Structured model output restricts `expected_output_slot` to slots classified as outputs; references to inputs are rejected by schema and parser validation. Sensitive target or expected-output slots deterministically raise advice risk to `high`.
- Extension host permissions are limited to `http://127.0.0.1/*` and `http://localhost/*`; no broad optional HTTP/HTTPS host permissions or runtime origin grants are requested.
- Sensitive labels and values include credentials, semantic personal input types (email, telephone, date), passport, SSN, tax and postal identifiers; redacted slots remain masked in the daemon. Personal values embedded in DOM field labels are also redacted before serialization. Model output containing detected personal values is rejected before it reaches the advice surface.
- Python and JavaScript tests cover validation, stale sequence handling, concurrent snapshot supersession, stop races, personal-data classification, and local SSE contract.
- GitHub-hosted CI validates Python compilation/unit tests, extension unit tests/build/manifest, and real Chromium extension-to-daemon E2E with a deterministic fake LLM HTTP endpoint. The browser test covers labeled and unlabeled personal fields, privacy masking, SPA freshness, full-document navigation, daemon inference, stop, MV3 worker restart, and action-boundary enforcement.
- A separate GitHub-hosted integration workflow builds a pinned llama.cpp revision, loads a real GGUF test model, and verifies the JSON Schema response contract, Bearer API key, SSE parsing, and validated proposal-card output. Model semantic quality is not measured by this smoke test.

Known gaps:
- The real llama.cpp smoke test verifies protocol and schema compatibility with a tiny GGUF fixture; it does not establish recommendation quality, latency on production models, or statistically calibrated confidence. Production-model evaluation remains a release gate.
- `daemon/main.py`'s `DemoObserver` is only a synthetic CLI fixture; browser observation is performed by the extension DOM observer, not CDP or AT-SPI.
- The local HTTP daemon is loopback-only, rejects non-loopback/mismatched `Host` headers and non-extension web `Origin` values to mitigate DNS rebinding and browser-origin requests, but does not authenticate local processes; the threat model still assumes the host itself is trusted. The model client accepts only loopback HTTP endpoints, bypasses environment proxies, and refuses redirects so page data and Bearer credentials cannot be forwarded by a misconfigured proxy or redirect. The daemon can authenticate to llama-server with a Bearer API key; deployments should enable llama-server `--api-key` because its default configuration permits unauthenticated local API access and broad CORS.
- `LlamaSlotClient` polls cancellation during SSE body reads at short socket intervals and rejects non-loopback provider URLs and redirects. Planner and Worker share one 45-second monotonic pipeline deadline; each provider connection/read timeout is clamped to the remaining budget.
- Explicit user feedback is durably appended with advice ID, sequence, risk, coarse confidence, and target-presence metadata; page text and model-generated advice text are excluded. Audit storage is capped at 10 MiB with one rotated backup, and `daemon/evaluate_feedback.py` aggregates both files by rating, risk, and confidence without emitting raw records. This is an offline evaluation signal, not automatic model-weight updates or online learning.
- Real-browser validation covers SPA path changes, full-document navigation, privacy masking, daemon inference, explicit stop, action-boundary enforcement, and forced MV3 service-worker termination/restart. Broader complex-SPA transitions still need coverage.
## Release gates

1. Unit tests cover malformed envelopes, origin transitions, slot replacement, stale inference, streaming output, secret masking, bounded input, and provider failures.
2. Extension build and manifest validation pass on GitHub-hosted runners.
3. Browser integration tests validate DOM observation, privacy masking, SPA freshness, full-document navigation, explicit stop, low/medium-risk action execution only after deterministic authorization and high-risk confirmation, MV3 service-worker restart, and permission boundaries.
4. The pinned llama.cpp smoke workflow validates real-server JSON Schema, Bearer authentication, SSE parsing, and proposal-card validation; focused unit tests cover output-slot reference constraints, sensitive-value rejection, cancellation, timeouts, truncated streams, and malformed responses.
5. Privacy tests prove sensitive fixtures do not appear in outbound requests or logs; feedback audit records contain only bounded advice metadata and explicit ratings.
6. A manual security review confirms model output cannot bypass the typed action contract or deterministic authorization policy, and no unnecessary host permissions are requested.
7. Performance tests measure mutation-to-advice latency, CPU use, memory growth, and request coalescing on large dynamic pages. Run these only in the final validation phase.

## Controlled browser actions

Browser action execution is an approved product capability. The model emits only a typed proposal (none, click, fill, submit, navigate); it never supplies executable JavaScript or selectors. The extension sends the advice ID, sequence, origin, action type, and target slot to the daemon. Low/medium-risk actions execute after one-time authorization without a user gesture; high-risk actions remain blocked until explicit confirmation. The daemon checks that the advice is current, the target is still present in the delivered observation fingerprint, the action matches the target kind, and a durable content-free audit event is written. The extension then rechecks the full observation fingerprint and exact element identity immediately before acting. For link targets, the local fingerprint also includes the resolved `href`, so changing the destination after advice or authorization is rejected; the URL is never included in the model request. Fill uses native value setters plus input/change events; click uses only the observed element; navigate is restricted to an observed HTTP(S) link and uses its native click behavior; submit uses form.requestSubmit() and never bypasses form events. Low/medium-risk actions do not require user confirmation. Submit, navigation, sensitive-context actions, high-impact targets, and high-risk proposals require explicit confirmation; the daemon enforces this independently of extension UI state. Arbitrary JavaScript, model-supplied selectors, and page-provided instructions are never executed.

## Confidence semantics

- Model-reported confidence is constrained to the discrete values 0, 0.25, 0.5, 0.75, and 1.0 so the structured-output grammar can enforce the contract. It is a coarse heuristic, not a statistically calibrated probability; do not present it as one.

## Navigation lifecycle invariant

- SPA history navigation aborts superseded work without creating a daemon stop tombstone; the existing content-script session ID and monotonically increasing sequence remain valid. The MV3 `sender.url` may remain pinned to the original document path, so validation binds the declared page URL to the sender by origin rather than requiring identical path/query. Full document navigation and explicit stop terminate the daemon session.
