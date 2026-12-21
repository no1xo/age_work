export class SessionCoordinator {
  constructor(maxSessions = 128) {
    if (!Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 4096)
      throw new RangeError("invalid_session_limit");
    this.maxSessions = maxSessions;
    this.sessions = new Map();
  }

  begin(tabId, page) {
    if (!Number.isInteger(tabId) || tabId < 0) throw new TypeError("invalid_tab");
    let state = this.sessions.get(tabId);
    if (!state || state.sessionId !== page.session_id) {
      state?.controller?.abort();
      if (!state && this.sessions.size >= this.maxSessions) {
        const oldestTab = this.sessions.keys().next().value;
        this.remove(oldestTab);
      }
      state = { sessionId: page.session_id, sequence: 0, controller: null };
      this.sessions.set(tabId, state);
    }
    if (page.sequence <= state.sequence) return { accepted: false, reason: "stale_observation" };
    state.controller?.abort();
    const controller = new AbortController();
    state.sequence = page.sequence;
    state.controller = controller;
    return { accepted: true, controller, state };
  }

  isCurrent(tabId, sessionId, sequence, controller) {
    const state = this.sessions.get(tabId);
    return !!state && state.sessionId === sessionId && state.sequence === sequence &&
      state.controller === controller && !controller.signal.aborted;
  }

  sessionIdFor(tabId) {
    return this.sessions.get(tabId)?.sessionId ?? null;
  }

  sequenceFor(tabId) {
    return this.sessions.get(tabId)?.sequence ?? 0;
  }

  remove(tabId, sessionId = null) {
    const state = this.sessions.get(tabId);
    if (state && sessionId !== null && state.sessionId !== sessionId) return false;
    state?.controller?.abort();
    this.sessions.delete(tabId);
    return !!state;
  }

  clear() {
    for (const tabId of this.sessions.keys()) this.remove(tabId);
  }
}
