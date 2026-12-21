# Architecture: event-driven, privacy-first browser advisor

## Product invariant

The system observes browser state and proposes a next step. It never clicks, types, submits, navigates, or executes page-provided instructions. The user remains the only actuator. Model output is untrusted and cannot change this invariant.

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
Advice card (user confirms / rejects / corrects)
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
7. **No implicit actuation:** extension permissions and code must not enable page interaction or arbitrary script execution based on model output.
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

Implemented in repository:
- Local llama.cpp adapter and schema-constrained response path.
- Origin-scoped slot reducer with settle/max-wait logic and privacy masking.
- Extension-side sender/origin checks, bounded slot payload validation, deterministic risk floor.
- Python and JavaScript unit test suites.
- GitHub-hosted CI workflow definition.

Known gaps that must remain explicit until implemented and tested:
- The browser extension is the real DOM observer; `daemon/server.py` is now the shared HTTP policy and orchestration authority. `DemoObserver` remains only a synthetic CLI fixture.
- The extension uses MutationObserver and input/change/submit events, with bounded slot collection, debounce/max-wait scheduling, and page lifecycle teardown.
- Session-local DOM slot identities, observation sequence numbers, top-level navigation invalidation, and SPA history invalidation are implemented across the extension/daemon boundary.
- Real Chrome + llama-server end-to-end tests are not yet present; daemon HTTP/session concurrency tests are being added.
- No online weight updates are implemented; user feedback must remain explicit and auditable.
- CI execution has not yet been observed from the connected GitHub integration. A workflow file existing in the repository is not proof that jobs passed.

## Release gates

1. Unit tests cover malformed envelopes, origin transitions, slot replacement, stale inference, streaming output, secret masking, bounded input, and provider failures.
2. Extension build and manifest validation pass on GitHub-hosted runners.
3. Browser integration tests validate MV3 lifecycle, navigation invalidation, dynamic DOM, and permission boundaries.
4. Local llama.cpp contract tests validate supported JSON schema format, cancellation, timeouts, truncated streams, and malformed responses.
5. Privacy tests prove sensitive fixtures do not appear in outbound requests or logs.
6. A manual security review confirms no model-controlled page actions and no unnecessary host permissions.
7. Performance tests measure mutation-to-advice latency, CPU use, memory growth, and request coalescing on large dynamic pages. Run these only in the final validation phase.
