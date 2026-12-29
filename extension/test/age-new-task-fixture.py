"""Loopback-only Age New Task/PolicyRuntime fixture for the Age Work Chromium E2E."""
from __future__ import annotations
from dataclasses import replace
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json, os, threading
from pathlib import Path

from age_new.agent_runtime import AgentRuntime
from age_new.context_compiler import (
    ContextBudget, ContextCompilationRequest, ContextCompiler, ContextLayer,
    ContextSegment, TokenCount,
)
from age_new.artifacts import LocalFilesystemArtifactStorage
from age_new.age_work_browser_provider import AgeWorkBrowserProvider
from age_new.browser_command_broker import BrowserCommandBroker
from age_new.browser_ingress import _recover_context_graph_before_serving, create_browser_ingress_server
from age_new.domain import (
    AcceptanceCriterion, AttemptId, CriterionVerification, ExecutionSessionId,
    Task, TaskContract, TaskId, TaskState, VerificationStatus, WorkflowId, WorkspaceId,
)
from age_new.domain.contexts import ContextAssembly
from age_new.domain.events import DomainEvent
from age_new.domain.graph import ScopeRef, ScopeType
from age_new.domain.ids import ContextAssemblyId, ContextQueryId, ModelId
from age_new.domain.resource_leases import ResourceAccessMode
from age_new.model_registry import (
    InferenceDispatcher, InferenceRequest, InferenceResponse, ModelCapability,
    ModelDescriptor, ModelModality, ModelRegistry, ProviderRegistry, ToolCallProposal,
)
from age_new.native_tool_calls import NativeToolCallCoordinator
from age_new.persistence import OutboxDispatcher, SQLiteDatabase, TombstoneJournal
from age_new.policy_runtime import PolicyPrincipal, PolicyRules, PolicyRuntime
from age_new.resource_lease_manager import ResourceLeaseManager, ResourceLeaseRequest
from age_new.task_assignment import TaskAssignmentService
from age_new.task_leases import TaskLeaseManager
from age_new.task_supervisor import TaskSupervisor, TaskSupervisorTransport
from age_new.task_cancellation import TaskCancellationRegistry
from age_new.task_execution import TaskExecutionService
from age_new.tool_executor import ToolExecutionContext, ToolExecutionError, ToolExecutor
from age_new.token_usage import TokenUsageRecord, TokenUsageSource
from age_new.tool_registry import ToolRegistry

class _WordCounter:
    def count_tokens(self, text):
        return TokenCount(len(text.split()), "age-work-native-fixture-tokenizer", True)

APPROVAL_REFERENCE = "age-work-e2e-explicit-confirmation"

class Fixture:
    def __init__(self):
        self.workspace = WorkspaceId(os.environ["AGE_NEW_WORKSPACE_ID"])
        self.database = SQLiteDatabase(
            Path(os.environ["AGE_NEW_DB_PATH"]),
            tombstone_journal=TombstoneJournal(Path(os.environ["AGE_NEW_TOMBSTONE_JOURNAL_PATH"])),
        )
        self.database.initialize()
        _recover_context_graph_before_serving(self.database)
        self.broker = BrowserCommandBroker(max_poll_wait_seconds=10)
        self.ingress = create_browser_ingress_server(
            self.database, extension_id=os.environ["AGE_NEW_EXTENSION_ID"],
            pairing_token=os.environ["AGE_NEW_BROWSER_BRIDGE_TOKEN"],
            workspace_id=self.workspace, command_broker=self.broker,
            port=int(os.environ["AGE_NEW_BROWSER_BRIDGE_PORT"]),
        )
        self.lock = threading.RLock()
        self.runtime = None
        self.scope = None
        self.executions = []

    def _initialize_runtime(self, accepted):
        obs = accepted.observation
        now = datetime.now(timezone.utc)
        task_id = TaskId("age-work-browser-e2e-task")
        execution_id = ExecutionSessionId("age-work-browser-e2e-session")
        agent = AgentRuntime(self.database).ensure_primary_agent(
            self.workspace, obs.tab_id, obs.conversation_id,
        )
        task = Task(
            TaskContract(
                task_id=task_id, workspace_id=self.workspace,
                goal="Execute one explicitly approved click in the attached Age Work browser tab",
                scope=f"One attached Chrome tab {obs.tab_id} at origin {obs.origin.value}",
                acceptance_criteria=(AcceptanceCriterion(
                    "browser-click-verified",
                    "The click is dispatched once and verified by a fresh post-action observation",
                    ("tool-operation-succeeded", "post-action-observation-verified"),
                ),),
                permissions=("browser.click",),
            ),
            workflow_id=WorkflowId("age-work-browser-e2e-workflow"),
            created_at=now, updated_at=now,
        )
        with self.database.transaction() as unit:
            unit.create_task(task, DomainEvent.now(
                event_type="task.created", sequence=1,
                payload={"state": task.state.value},
                workspace_id=self.workspace, task_id=task_id,
            ))
            for state in (TaskState.PLANNED, TaskState.READY):
                current = unit.get_task(task_id)
                updated = current.task.transition(state, at=now)
                unit.update_task(updated, DomainEvent.now(
                    event_type="task.state_changed",
                    sequence=unit.next_task_event_sequence(task_id),
                    payload={"state": updated.state.value},
                    workspace_id=self.workspace, task_id=task_id,
                ), expected_version=current.version)
        assignment = TaskAssignmentService(self.database).assign(
            task_id, agent.agent.contract.agent_id,
            AttemptId("age-work-browser-e2e-attempt"), execution_id,
            lease_ttl_seconds=300,
        )
        task_lease = assignment.lease.lease
        resource_manager = ResourceLeaseManager(self.database)
        provider = AgeWorkBrowserProvider(
            self.broker, allowed_origins=(obs.origin.value,),
            max_observation_age_seconds=30,
        )
        resource_id = provider.resource_id({
            "tab_id": str(obs.tab_id),
            "browser_session_id": str(obs.browser_session_id),
            "target_ref": "slot-1",
        })
        resource = resource_manager.acquire(
            task_id, task_lease.agent_id, task_lease.attempt_id,
            task_lease.execution_session_id, task_lease.lease_id,
            task_lease.fencing_token,
            ResourceLeaseRequest(resource_id, provider.resource_kind, ResourceAccessMode.EXCLUSIVE),
            ttl_seconds=300,
        )
        if resource.lease.resource_kind is not provider.resource_kind:
            raise RuntimeError("age_work_resource_kind_mismatch")
        cancellation_registry = TaskCancellationRegistry()
        registry = ToolRegistry()
        provider.register_tools(registry)
        policy = PolicyRuntime(
            PolicyRules(
                policy_version="age-work-browser-e2e-policy-v1",
                allowed_capabilities=frozenset({"browser.click"}),
                allowed_origins=frozenset({obs.origin.value}),
                max_observation_age_seconds=30, max_decision_age_seconds=20,
            ),
            approval_verifier=lambda ref, _request: ref == APPROVAL_REFERENCE,
        )
        principal = PolicyPrincipal(
            principal_id="age-work-browser-e2e-principal",
            workspace_id=str(self.workspace),
            capabilities=frozenset({"browser.click"}),
            resource_scopes=frozenset({f"workspace:{self.workspace}"}),
        )
        snapshot = registry.freeze()
        executor = ToolExecutor(
            snapshot, policy, TaskLeaseManager(self.database),
            resource_manager, self.database,
            LocalFilesystemArtifactStorage(
                Path(os.environ["AGE_NEW_DB_PATH"]).parent / "artifacts",
                max_bytes=2_000_000,
            ),
        )
        task_execution = TaskExecutionService(
            self.database,
            TaskLeaseManager(self.database),
            executor,
            cancellation_registry=cancellation_registry,
        )
        started = task_execution.start(
            task_id, task_lease.lease_id, task_lease.fencing_token,
        )
        if started.task.state is not TaskState.RUNNING:
            raise RuntimeError("age_work_task_execution_did_not_start")
        model_id = ModelId("age-work-native-browser-model")
        descriptor = ModelDescriptor(
            model_id=model_id, provider_ref="age-work-deterministic-model",
            provider_model_ref="age-work-fixture-model",
            context_window_tokens=2048, max_output_tokens=128,
            tokenizer_id="age-work-native-fixture-tokenizer",
            capabilities=(ModelCapability.TEXT_GENERATION, ModelCapability.TOOL_CALLING),
            input_modalities=(ModelModality.TEXT,), output_modalities=(ModelModality.TEXT,),
        )
        class LocalModelFixture:
            provider_ref = "age-work-deterministic-model"
            def __init__(self):
                self.calls = []
                self.pending_proposal = None
            def generate(self, selected_model, request):
                self.calls.append(request.request_ref)
                tool_calls = ()
                text = "The approved browser action was processed."
                finish_reason = "stop"
                if not request.tool_history:
                    if self.pending_proposal is None:
                        raise RuntimeError("model_fixture_has_no_task_proposal")
                    tool_calls = (self.pending_proposal,)
                    self.pending_proposal = None
                    text = "Execute the approved click against the current attached-tab observation."
                    finish_reason = "tool_calls"
                usage = TokenUsageRecord(
                    provider_ref=self.provider_ref,
                    model_ref=selected_model.provider_model_ref,
                    request_ref=request.request_ref,
                    input_tokens=request.context.input_tokens,
                    output_tokens=12,
                    total_tokens=request.context.input_tokens + 12,
                    source=TokenUsageSource.PROVIDER_REPORTED,
                    observed_at=datetime.now(timezone.utc),
                )
                return InferenceResponse(
                    request_ref=request.request_ref, model_id=selected_model.model_id,
                    provider_request_ref=f"age-work-model-fixture-{len(self.calls)}",
                    output_text=text, finish_reason=finish_reason, usage=usage,
                    received_at=datetime.now(timezone.utc), tool_calls=tool_calls,
                )
        local_model = LocalModelFixture()
        models = ModelRegistry()
        models.register(descriptor)
        providers = ProviderRegistry()
        providers.register(local_model)
        dispatcher = InferenceDispatcher(models, providers)
        scope = ScopeRef(ScopeType.WORKSPACE, self.workspace)
        assembly = ContextAssembly(
            assembly_id=ContextAssemblyId("age-work-native-browser-assembly"),
            query_id=ContextQueryId("age-work-native-browser-query"),
            scopes=(scope,), facts=(), snapshot_version="age-work-native-browser-snapshot",
            assembled_at=now, complete=True,
        )
        compilation_request = ContextCompilationRequest(
            assembly, ContextBudget(2048, 128, 16),
            (ContextSegment(
                "task-goal", ContextLayer.TASK,
                "Perform one explicitly approved click in the attached Chrome tab and verify a fresh observation.",
                required=True,
            ),),
        )
        token_counter = _WordCounter()
        compiled_context = ContextCompiler().compile(compilation_request, token_counter)
        inference_request = InferenceRequest(
            request_ref="age-work-native-browser-request",
            model_id=model_id, context=compiled_context, max_output_tokens=128,
            required_capabilities=(ModelCapability.TEXT_GENERATION, ModelCapability.TOOL_CALLING),
            tools=snapshot.definitions,
        )
        coordinator = NativeToolCallCoordinator(
            executor, ContextCompiler(), max_calls_per_response=1,
            max_rounds=2, max_total_calls=2,
        )
        self.runtime = {
            "task_id": task_id, "task_lease": task_lease,
            "resource": resource.lease, "executor": executor,
            "task_execution": task_execution,
            "cancellation_registry": cancellation_registry,
            "principal": principal, "model": local_model,
            "dispatcher": dispatcher, "coordinator": coordinator,
            "inference_request": inference_request,
            "compilation_request": compilation_request,
            "token_counter": token_counter,
        }
        self.scope = (
            str(obs.tab_id), str(obs.browser_session_id),
            accepted.observation_source_id, str(obs.context_id),
        )

    def start_execution(self, request):
        if not isinstance(request, dict) or set(request) != {"tab_id", "browser_session_id", "observation_event_id"}:
            raise ValueError("invalid_execute_request")
        accepted = self.broker.latest_for_tab(str(request["tab_id"]), str(request["browser_session_id"]))
        if accepted is None or accepted.event_id != request["observation_event_id"]:
            raise ValueError("requested_observation_is_not_latest")
        obs = accepted.observation
        if obs.context_id is None or accepted.observation_source_id is None or obs.conversation_id is None:
            raise ValueError("browser_context_identity_missing")
        if not self.broker.is_attached(
            accepted.observation_source_id, str(obs.tab_id),
            str(obs.browser_session_id), str(obs.context_id),
        ):
            raise ValueError("browser_context_is_not_explicitly_attached")
        with self.lock:
            scope = (str(obs.tab_id), str(obs.browser_session_id), accepted.observation_source_id, str(obs.context_id))
            if self.scope is not None and self.scope != scope:
                raise ValueError("e2e_fixture_scope_changed")
            if self.runtime is None:
                self._initialize_runtime(accepted)
            if any(item["outcome"] == "running" for item in self.executions):
                raise RuntimeError("tool_execution_already_running")
            run_id = len(self.executions) + 1
            item = {
                "run_id": run_id, "task_id": str(self.runtime["task_id"]),
                "observation_event_id": accepted.event_id, "outcome": "running",
                "operation_status": None, "error_code": None,
            }
            self.executions.append(item)
            threading.Thread(target=self._execute, args=(run_id, accepted), daemon=True).start()
            return {"accepted": True, "run_id": run_id, "task_id": item["task_id"]}

    def _execute(self, run_id, accepted):
        obs = accepted.observation
        runtime = self.runtime
        target = next((slot for slot in obs.slots
            if slot.kind.value == "action" and slot.role == "button"
            and slot.text == "Open" and not slot.sensitive), None)
        if target is None:
            self._finish(run_id, "failed", "failed", "approved_button_slot_missing")
            return
        runtime["model"].pending_proposal = ToolCallProposal(
            f"age-work-browser-e2e-call-{run_id}", "age_work_browser_click_v1",
            json.dumps({
                "tab_id": str(obs.tab_id),
                "browser_session_id": str(obs.browser_session_id),
                "target_ref": target.slot_ref,
            }, sort_keys=True, separators=(",", ":")),
        )
        context = ToolExecutionContext(
            principal=runtime["principal"],
            task_lease_id=runtime["task_lease"].lease_id,
            task_fencing_token=runtime["task_lease"].fencing_token,
            resource_lease_id=runtime["resource"].lease_id,
            resource_fencing_token=runtime["resource"].fencing_token,
            approval_reference=APPROVAL_REFERENCE,
            tab_id=str(obs.tab_id), origin=obs.origin.value,
            observation_id=accepted.event_id, observation_version=obs.revision,
            observed_at=obs.observed_at,
        )
        try:
            request = replace(
                runtime["inference_request"],
                request_ref=f"age-work-native-request-{run_id}",
            )
            run = runtime["task_execution"].run_model_turn(
                runtime["task_id"],
                runtime["task_lease"].lease_id,
                runtime["task_lease"].fencing_token,
                runtime["coordinator"],
                runtime["dispatcher"],
                request,
                runtime["compilation_request"],
                runtime["token_counter"],
                lambda _proposal: context,
                request_ref_factory=lambda _previous, index: f"age-work-native-request-{run_id}-followup-{index}",
            )
            if len(run.tool_rounds) != 1 or len(run.tool_rounds[0].tool_results) != 1:
                raise RuntimeError("native_tool_round_missing")
            tool_result = run.tool_rounds[0].tool_results[0]
            outcome = tool_result.status.value
            lifecycle = (
                self._complete_task(run_id, tool_result)
                if tool_result.status.value == "succeeded" else None
            )
            self._finish(
                run_id, outcome, outcome, tool_result.error_code,
                final_text=run.final_response.output_text,
                model_call_count=len(runtime["model"].calls),
                tool_name=tool_result.name,
                resource_id=runtime["resource"].resource_id.value,
                resource_kind=runtime["resource"].resource_kind.value,
                lifecycle=lifecycle,
            )
        except ToolExecutionError as error:
            self._finish(run_id, "failed", error.status.value, error.error_code or "tool_execution_failed")
        except Exception as error:
            self._finish(run_id, "failed", "failed", type(error).__name__)

    def _complete_task(self, run_id, tool_result):
        runtime = self.runtime
        payload = json.loads(tool_result.output_json)
        evidence = payload.get("result")
        if not isinstance(evidence, dict):
            raise RuntimeError("browser_action_result_missing")
        evidence_ref = evidence.get("evidence_ref")
        operation_id = evidence.get("operation_id")
        if (
            not isinstance(evidence_ref, str) or not evidence_ref.startswith("event:")
            or not isinstance(operation_id, str) or not operation_id
        ):
            raise RuntimeError("browser_action_evidence_or_operation_missing")

        verified_at = datetime.now(timezone.utc)
        verification = CriterionVerification(
            criterion_id="browser-click-verified",
            status=VerificationStatus.PASSED,
            evidence_refs=(f"operation:{operation_id}", evidence_ref),
            verifier_id="age-work-browser-e2e-independent-verifier",
            checked_at=verified_at,
        )
        completed = runtime["task_execution"].complete(
            runtime["task_id"],
            runtime["task_lease"].lease_id,
            runtime["task_lease"].fencing_token,
            (verification,),
        )
        if completed.task.state is not TaskState.SUCCEEDED:
            raise RuntimeError("age_new_task_execution_did_not_complete")
        released = TaskLeaseManager(self.database).release(
            runtime["task_lease"].lease_id,
            runtime["task_lease"].fencing_token,
        )
        if released.lease.status.value != "revoked":
            raise RuntimeError("age_new_task_lease_not_revoked_after_completion")
        supervisor = TaskSupervisor(
            self.database,
            cancellation_registry=runtime["cancellation_registry"],
        )
        transport = TaskSupervisorTransport(supervisor)
        outbox = OutboxDispatcher(
            self.database, transport, worker_id="age-work-browser-e2e",
        )
        delivery = outbox.dispatch_once()
        if delivery.delivered < 1:
            raise RuntimeError("age_new_task_supervisor_outbox_not_delivered")
        with self.database.transaction() as unit:
            terminal_event = next(
                event for event in unit.events.list_for_task(
                    unit.connection, runtime["task_id"],
                )
                if event.event_type == "task.state_changed"
                and event.payload.get("state") == TaskState.SUCCEEDED.value
            )
        decision = supervisor.handle_event(terminal_event.event_id)
        if decision.decision.action.value != "terminal" or not decision.duplicate:
            raise RuntimeError("age_new_task_supervisor_did_not_accept_terminal_task")

        with self.database.transaction() as unit:
            final_task = unit.get_task(runtime["task_id"])
            final_agent = unit.get_agent(runtime["task_lease"].agent_id)
            final_task_lease = unit.get_task_lease(runtime["task_lease"].lease_id)
            final_resource_lease = unit.get_resource_lease(runtime["resource"].lease_id)
        if (
            final_task is None
            or final_task.task.state is not TaskState.SUCCEEDED
            or final_task.task.verification_status is not VerificationStatus.PASSED
            or not final_task.task.side_effects_reconciled
            or final_agent is None
            or final_agent.agent.state.value != "dormant"
            or final_task_lease is None
            or final_task_lease.lease.status.value != "revoked"
            or final_resource_lease is None
            or final_resource_lease.lease.status.value != "revoked"
        ):
            raise RuntimeError("age_new_task_terminal_lifecycle_not_reconciled")
        return {
            "task_state": final_task.task.state.value,
            "verification_status": final_task.task.verification_status.value,
            "side_effects_reconciled": final_task.task.side_effects_reconciled,
            "agent_state": final_agent.agent.state.value,
            "task_lease_status": final_task_lease.lease.status.value,
            "resource_lease_status": final_resource_lease.lease.status.value,
            "supervisor_action": decision.decision.action.value,
        }

    def _finish(
        self, run_id, outcome, operation_status, error_code,
        *, final_text=None, model_call_count=None, tool_name=None,
        resource_id=None, resource_kind=None, lifecycle=None,
    ):
        with self.lock:
            item = next(item for item in self.executions if item["run_id"] == run_id)
            item.update(
                outcome=outcome, operation_status=operation_status,
                error_code=error_code, final_text=final_text,
                model_call_count=model_call_count, tool_name=tool_name,
                resource_id=resource_id, resource_kind=resource_kind,
                **(lifecycle or {}),
            )


fixture = Fixture()
control_token = os.environ["AGE_NEW_E2E_CONTROL_TOKEN"]

class ControlHandler(BaseHTTPRequestHandler):
    def log_message(self, _format, *_args):
        return
    def _authorized(self):
        return self.headers.get("Authorization") == "Bearer " + control_token
    def _send(self, status, body):
        encoded = json.dumps(body, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)
    def do_GET(self):
        if self.path != "/status" or not self._authorized():
            self._send(403, {"error": "forbidden"})
            return
        with fixture.lock:
            self._send(200, {"ready": True, "executions": list(fixture.executions)})
    def do_POST(self):
        if self.path != "/execute" or not self._authorized():
            self._send(403, {"error": "forbidden"})
            return
        try:
            length = self.headers.get("Content-Length", "")
            if not length.isdigit() or int(length) > 4096:
                raise ValueError("invalid_content_length")
            payload = json.loads(self.rfile.read(int(length)).decode())
            result = fixture.start_execution(payload)
        except (ValueError, KeyError, RuntimeError) as error:
            self._send(409, {"error": str(error)})
            return
        self._send(202, result)

def main():
    control = ThreadingHTTPServer(("127.0.0.1", int(os.environ["AGE_NEW_E2E_CONTROL_PORT"])), ControlHandler)
    ingress_thread = threading.Thread(target=fixture.ingress.serve_forever, daemon=True)
    ingress_thread.start()
    try:
        control.serve_forever()
    finally:
        control.shutdown()
        control.server_close()
        fixture.ingress.shutdown()
        fixture.ingress.server_close()
        ingress_thread.join(timeout=2)

if __name__ == "__main__":
    main()
