# Age Work Async & Context Modernization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Modernize `age_work` daemon and architecture to resolve context size bottlenecks (delta-based slot observations), latency/timeout bottlenecks (asyncio concurrency model), and security boundary concerns (authenticated sidecar proxy).

**Architecture:** Shift from synchronous `ThreadingHTTPServer` and global `threading.Lock` to an `asyncio`-based actor model with non-blocking concurrency. Implement delta-based slot observation hashing to optimize context size sent to the local model. Add local sidecar auth for llama-server.

**Tech Stack:** Python standard library (`asyncio`, `http.server` async equivalents or custom `asyncio.start_server`), `unittest`, local `llama.cpp`.

**Spec:** ARCHITECTURE.md and current `daemon/` implementation.

## Global Constraints

- Python 3.10+ standard library only (no external pip dependencies for the daemon).
- All communication must remain loopback-only (`127.0.0.1` / `localhost`).
- Strict JSON validation, no duplicate keys, strict origin and session checks.

## Review Focus

1. Concurrency under high tab load: ensuring `asyncio` locks prevent race conditions without deadlocks.
2. Delta slot observation accuracy: ensuring unchanged slots are omitted or referenced correctly without losing critical context.
3. Sidecar proxy request forwarding: ensuring bearer tokens are correctly injected and unauthorized local requests are rejected.
4. Timeout and cancellation propagation: ensuring slow LLM responses cancel correctly without hanging worker sockets.
5. Backward compatibility with the Chrome extension message payload contract.

---

### Task 1: AsyncIO Migration for Daemon Server (`daemon/server.py`)

**Files:**
- Modify: `daemon/server.py`
- Test: `daemon/test_server.py`

**Interfaces:**
- Consumes: Existing validation functions and `SessionHub` logic.
- Produces: Asynchronous HTTP request handler and server loop using `asyncio`.

- [ ] **Step 1: Write the failing test for async server endpoints**

```python
import unittest
import asyncio
# Add test verifying async handling of observe/health
```

- [ ] **Step 2: Run test to verify it fails**

Run: `python -m unittest daemon/test_server.py -v`
Expected: FAIL or missing async server implementation

- [ ] **Step 3: Implement async server loop and request handlers in `daemon/server.py`**

Refactor `BoundedThreadingHTTPServer` and `make_handler` to use `asyncio` streams and coroutines, replacing `threading.Lock` with `asyncio.Lock`.

- [ ] **Step 4: Run test to verify it passes**

Run: `python -m unittest daemon/test_server.py -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add daemon/server.py daemon/test_server.py
git commit -m "refactor(daemon): migrate server to asyncio and async handlers"
Co-Authored-By: Claude Code <noreply@anthropic.com>
```

---

### Task 2: Delta-Based Slot Observation Engine (`daemon/orchestrator.py`)

**Files:**
- Modify: `daemon/orchestrator.py`
- Modify: `daemon/agents.py`
- Test: `daemon/test_agents.py`

**Interfaces:**
- Consumes: Slot observations from `daemon/server.py`.
- Produces: Filtered/delta slot payload for LLM inference to stay within context limits.

- [ ] **Step 1: Write failing test for slot delta compression**

```python
def test_slot_delta_compression():
    # Verify unchanged slots are marked or omitted from model prompt
    pass
```

- [ ] **Step 2: Run test to verify it fails**

Run: `python -m unittest daemon/test_agents.py -v`
Expected: FAIL

- [ ] **Step 3: Implement delta hashing and diffing in `daemon/orchestrator.py`**

Compare incoming slot hashes against last delivered state, retaining only modified or newly added slots in the prompt payload while maintaining epoch freshness.

- [ ] **Step 4: Run test to verify it passes**

Run: `python -m unittest daemon/test_agents.py -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add daemon/orchestrator.py daemon/agents.py daemon/test_agents.py
git commit -m "feat(orchestrator): implement delta-based slot observation compression"
Co-Authored-By: Claude Code <noreply@anthropic.com>
```

---

### Task 3: Sidecar Proxy and Authentication Hardening (`daemon/server.py`)

**Files:**
- Modify: `daemon/server.py`
- Modify: `daemon/llama_client.py`
- Test: `daemon/test_server.py`

**Interfaces:**
- Consumes: `LLAMA_API_KEY` and loopback connection parameters.
- Produces: Validated bearer token injection and strict loopback checks.

- [ ] **Step 1: Write failing test for proxy/bearer injection**

```python
def test_llama_bearer_injection():
    pass
```

- [ ] **Step 2: Run test to verify it fails**

Run: `python -m unittest daemon/test_server.py -v`
Expected: FAIL

- [ ] **Step 3: Implement strict auth validation and sidecar header forwarding in `daemon/server.py` and `daemon/llama_client.py`**

Ensure all requests to `llama-server` carry the configured Bearer token and reject any non-loopback or unauthenticated local attempts.

- [ ] **Step 4: Run test to verify it passes**

Run: `python -m unittest daemon/test_server.py -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add daemon/server.py daemon/llama_client.py daemon/test_server.py
git commit -m "security(daemon): harden llama-server client with strict bearer auth and loopback checks"
Co-Authored-By: Claude Code <noreply@anthropic.com>
```
