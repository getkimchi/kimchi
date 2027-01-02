import asyncio
import base64
import json
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from harbor.models.agent.context import AgentContext
from pier.agents.installed.base import NonZeroAgentExitCodeError

from kimchi_agent.agent import (
    BINARY_PATH,
    CONTAINER_AGENT_PGID_FILE,
    CONTAINER_HARNESS_SKILLS_DIR,
    KIMCHI_BENCHMARK_ROUTER_ASSIGNMENT_TYPE,
    KIMCHI_EXIT_OUTPUT_TAIL_LINES,
    KIMCHI_INFRA_BREAKER_THRESHOLD_ENV,
    Kimchi,
    KimchiExitError,
    RetryableApiError,
    _retryable_api_error_from_session_stream,
)


class RecordingKimchi(Kimchi):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.agent_commands: list[str] = []
        self.agent_envs: list[dict[str, str] | None] = []
        self.root_commands: list[str] = []

    async def exec_as_agent(self, _environment, command: str, env=None, cwd=None, timeout_sec=None):
        self.agent_commands.append(command)
        self.agent_envs.append(env)
        raise asyncio.CancelledError

    async def exec_as_root(self, _environment, command: str, env=None, cwd=None, timeout_sec=None):
        self.root_commands.append(command)


class FailingKimchi(Kimchi):
    def __init__(self, *args, failure: NonZeroAgentExitCodeError, **kwargs):
        super().__init__(*args, **kwargs)
        self.failure = failure

    async def exec_as_agent(self, _environment, command: str, env=None, cwd=None, timeout_sec=None):
        raise self.failure


class FakeEnvironment:
    def __init__(self, stream: str, return_code: int = 0):
        self.stream = stream
        self.return_code = return_code
        self.commands: list[str] = []

    async def exec(self, command: str, timeout_sec=None):
        self.commands.append(command)
        return SimpleNamespace(return_code=self.return_code, stdout=self.stream)


def _classification_entry(
    raw_message: str = "Moonshot quota exceeded; please retry later.",
    *,
    entry_id: str = "classification-1",
    retryable: bool = True,
    is_infrastructure: bool = True,
    exit_code: int | None = 74,
    http_status_code: int | None = None,
) -> str:
    return json.dumps(
        {
            "type": "custom",
            "id": entry_id,
            "customType": "kimchi_error_classification",
            "data": {
                "rawMessage": raw_message,
                "reason": "rate_limit",
                "retryable": retryable,
                "isInfrastructure": is_infrastructure,
                "exitCode": exit_code,
                "httpStatusCode": http_status_code,
            },
        }
    )


def _assistant_entry(*, parent_id: str = "classification-1", stop_reason: str = "error") -> str:
    return json.dumps(
        {
            "type": "message",
            "parentId": parent_id,
            "message": {
                "role": "assistant",
                "stopReason": stop_reason,
                "errorMessage": "Moonshot quota exceeded; please retry later.",
            },
        }
    )


@pytest.fixture(autouse=True)
def kimchi_test_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("KIMCHI_API_KEY", "test-key")
    monkeypatch.delenv("KIMCHI_CODE_BINARY", raising=False)
    monkeypatch.delenv("KIMCHI_TAGS", raising=False)
    monkeypatch.delenv("RUN_ID", raising=False)
    monkeypatch.delenv(KIMCHI_INFRA_BREAKER_THRESHOLD_ENV, raising=False)

    async def openrouter_models_config(
        self,
        model_id: str,
        *,
        include_api_key: bool = True,
        thinking_level: str | None = None,
    ) -> dict:
        return {
            "providers": {
                "openrouter": {
                    "api": "openai-completions",
                    "baseUrl": self.endpoint,
                    "apiKey": "$OPENROUTER_API_KEY",
                    "authHeader": True,
                    "models": [{"id": model_id, "provider": "openrouter"}],
                }
            }
        }

    monkeypatch.setattr(
        "kimchi_agent.openrouter.OpenRouterClient.build_models_config",
        openrouter_models_config,
    )


async def test_run_uses_shell_process_group_cleanup_on_cancellation(tmp_path: Path) -> None:
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello - world", object(), AgentContext())

    assert len(agent.agent_commands) == 1
    assert "set -m" in agent.agent_commands[0]
    assert 'ps -o pgid= -p "$agent_pid"' in agent.agent_commands[0]
    assert "/proc/$agent_pid/stat" not in agent.agent_commands[0]
    assert "${agent_pgid//" not in agent.agent_commands[0]
    assert CONTAINER_AGENT_PGID_FILE in agent.agent_commands[0]
    assert f"rm -f {CONTAINER_AGENT_PGID_FILE}" in agent.agent_commands[0]
    assert "--session /logs/agent/sessions/main.jsonl" in agent.agent_commands[0]

    assert len(agent.root_commands) == 1
    assert f"cat {CONTAINER_AGENT_PGID_FILE}" in agent.root_commands[0]
    assert 'kill -TERM "-$pgid"' in agent.root_commands[0]
    assert 'kill -KILL "-$pgid"' in agent.root_commands[0]
    assert "kill -TERM -- " not in agent.root_commands[0]
    assert f"rm -f {CONTAINER_AGENT_PGID_FILE}" in agent.root_commands[0]
    assert "pkill" not in agent.root_commands[0]


async def test_run_passes_model_and_pins_it_for_workflow_subprocesses(tmp_path: Path) -> None:
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    command = agent.agent_commands[0]
    assert "--model kimchi-dev/kimi-k2.6" in command
    assert "--multi-model" not in command
    # Pinned on disk, not just on the CLI: workflow steps run as spawned
    # kimchi subprocesses whose argv carries no --model, and would otherwise
    # start on a different model from the global defaults.
    assert "~/.config/kimchi/harness/settings.json" in command
    assert '{"defaultProvider":"kimchi-dev","defaultModel":"kimi-k2.6"}' in command


async def test_disable_compaction_writes_harness_setting(tmp_path: Path) -> None:
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
        **{"disable-compaction": "true"},
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    command = agent.agent_commands[0]
    assert "~/.config/kimchi/harness/settings.json" in command
    # One wholesale write — the model pin must not be dropped by the compaction key.
    assert (
        '{"defaultProvider":"kimchi-dev","defaultModel":"kimi-k2.6",'
        '"compaction":{"enabled":false}}' in command
    )


async def test_ferment_v2_kwarg_enables_resource_and_prepends_command(tmp_path: Path) -> None:
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
        **{"ferment-v2": True},
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("implement the task", object(), AgentContext())

    command = agent.agent_commands[0]
    assert "printf '%s' '/ferment-v2 implement the task'" in command
    assert "--ferment-v2" not in command
    assert (
        '{"defaultProvider":"kimchi-dev","defaultModel":"kimi-k2.6",'
        '"resources":{"extensions.ferment-v2":true}}' in command
    )


async def test_ferment_v2_kwarg_shares_harness_settings_write(tmp_path: Path) -> None:
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
        **{"disable-compaction": "true", "ferment-v2": "true"},
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("implement the task", object(), AgentContext())

    command = agent.agent_commands[0]
    assert (
        '{"defaultProvider":"kimchi-dev","defaultModel":"kimi-k2.6",'
        '"compaction":{"enabled":false},"resources":{"extensions.ferment-v2":true}}' in command
    )


def test_multi_model_selection_is_rejected(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="multi-model mode was removed"):
        RecordingKimchi(
            logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
            model_name="multi-model",
        )


def test_legacy_multi_model_kwarg_cannot_enable_mode(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="multi-model mode was removed"):
        RecordingKimchi(
            logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
            model_name="kimchi-dev/kimi-k2.6",
            **{"multi-model": "true"},
        )


def test_multi_model_selection_is_rejected_even_with_false_kwarg(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="multi-model mode was removed"):
        RecordingKimchi(
            logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
            model_name="multi-model",
            **{"multi-model": False},
        )


async def test_run_copies_harbor_skills_dir_into_kimchi_harness_skills_dir(tmp_path: Path) -> None:
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
        skills_dir="/task skills",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    command = agent.agent_commands[0]
    assert f"mkdir -p {CONTAINER_HARNESS_SKILLS_DIR}" in command
    assert f"cp -a '/task skills'/. {CONTAINER_HARNESS_SKILLS_DIR}/" in command
    assert "2>/dev/null" not in agent._skills_registration_command()
    assert f"{agent._skills_registration_command()} && set -m" in command
    assert "--model kimchi-dev/kimi-k2.6" in command


async def test_run_omits_skills_copy_when_no_harbor_skills_dir(tmp_path: Path) -> None:
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    command = agent.agent_commands[0]
    assert CONTAINER_HARNESS_SKILLS_DIR not in command
    assert agent._skills_registration_command() == ""


async def test_api_key_can_come_from_agent_extra_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("KIMCHI_API_KEY", raising=False)
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
        extra_env={"KIMCHI_API_KEY": "extra-key"},
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    assert agent.agent_envs[0]["KIMCHI_API_KEY"] == "extra-key"


async def test_gateway_model_without_api_key_raises_at_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("KIMCHI_API_KEY", raising=False)
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
    )

    with pytest.raises(RuntimeError, match="KIMCHI_API_KEY is required"):
        await agent.run("hello", object(), AgentContext())

    assert agent.agent_commands == []


async def test_run_defaults_infra_breaker_threshold(tmp_path: Path) -> None:
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    assert agent.agent_envs[0][KIMCHI_INFRA_BREAKER_THRESHOLD_ENV] == "3"


async def test_run_preserves_existing_infra_breaker_threshold(tmp_path: Path) -> None:
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
        extra_env={KIMCHI_INFRA_BREAKER_THRESHOLD_ENV: "5"},
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    assert agent.agent_envs[0][KIMCHI_INFRA_BREAKER_THRESHOLD_ENV] == "5"


async def test_run_rejects_invalid_infra_breaker_threshold(tmp_path: Path) -> None:
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
        extra_env={KIMCHI_INFRA_BREAKER_THRESHOLD_ENV: "0"},
    )

    with pytest.raises(ValueError, match=KIMCHI_INFRA_BREAKER_THRESHOLD_ENV):
        await agent.run("hello", object(), AgentContext())

    assert agent.agent_commands == []


async def test_run_passes_merged_tags_in_exec_env(tmp_path: Path) -> None:
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    tags = dict(tag.split(":", 1) for tag in agent.agent_envs[0]["KIMCHI_TAGS"].split(","))
    assert tags["run_id"].startswith("local-")
    assert tags["task"] == "task"
    assert tags["trial"] == "task__trial"
    assert "run" not in tags


async def test_legacy_disable_multi_model_kwarg_does_not_emit_removed_cli_flag(tmp_path: Path) -> None:
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
        **{"disable-multi-model": True},
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    command = agent.agent_commands[0]
    assert "--model kimchi-dev/kimi-k2.6" in command
    assert "--multi-model" not in command


def test_multi_model_and_legacy_disable_multi_model_conflict(tmp_path: Path) -> None:
    with pytest.raises(ValueError):
        RecordingKimchi(
            logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
            model_name="multi-model",
            **{"disable-multi-model": True},
        )


async def test_single_model_rejects_empty_model_id(tmp_path: Path) -> None:
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/",
    )

    with pytest.raises(ValueError, match="<provider>/<id>"):
        await agent.run("hello", object(), AgentContext())

    assert agent.agent_commands == []


def test_kimchi_exit_error_has_structured_exit_code_and_output_tails(tmp_path: Path) -> None:
    agent = Kimchi(logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent", model_name="kimchi-dev/kimi-k2.6")
    stdout = "\n".join(f"stdout line {index}" for index in range(KIMCHI_EXIT_OUTPUT_TAIL_LINES + 5))
    stderr = "\n".join(f"stderr line {index}" for index in range(KIMCHI_EXIT_OUTPUT_TAIL_LINES + 5))
    result = SimpleNamespace(return_code=os.EX_IOERR, stdout=stdout, stderr=stderr)

    error = agent._classify_exec_error("/installed-agent/bin/kimchi --print", result)

    assert isinstance(error, KimchiExitError)
    assert error.exit_code == os.EX_IOERR
    assert error.command == "/installed-agent/bin/kimchi --print"
    assert error.stdout.startswith(f"... [showing last {KIMCHI_EXIT_OUTPUT_TAIL_LINES} lines]")
    assert "stdout line 0" not in error.stdout
    assert f"stdout line {KIMCHI_EXIT_OUTPUT_TAIL_LINES + 4}" in error.stdout
    assert error.stderr.startswith(f"... [showing last {KIMCHI_EXIT_OUTPUT_TAIL_LINES} lines]")
    assert "stderr line 0" not in error.stderr
    assert f"stderr line {KIMCHI_EXIT_OUTPUT_TAIL_LINES + 4}" in error.stderr
    assert f"Kimchi exited with code {os.EX_IOERR}" in str(error)


async def test_retryable_provider_error_in_session_reclassifies_wrapped_kimchi_exit(tmp_path: Path) -> None:
    stream = "\n".join([_classification_entry(), _assistant_entry()])
    agent = FailingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
        failure=NonZeroAgentExitCodeError("kimchi exited 1"),
    )
    environment = FakeEnvironment(stream)

    with pytest.raises(RetryableApiError) as raised:
        await agent.run("solve it", environment, AgentContext())

    assert raised.value.status is None
    assert "quota exceeded" in str(raised.value)
    assert "cat /logs/agent/sessions/main.jsonl" in environment.commands


def test_retryable_provider_error_uses_parent_id_linkage() -> None:
    stream = "\n".join(
        [
            _classification_entry(),
            json.dumps({"type": "custom", "id": "intervening", "customType": "other", "data": {}}),
            _assistant_entry(),
        ]
    )

    linked_error = _retryable_api_error_from_session_stream(stream)
    assert linked_error is not None
    assert linked_error.status is None
    assert _retryable_api_error_from_session_stream(
        "\n".join([_classification_entry(), _assistant_entry(parent_id="other")])
    ) is None


def test_retryable_session_error_is_cleared_by_later_non_error_assistant() -> None:
    stream = "\n".join(
        [
            _classification_entry(),
            _assistant_entry(),
            _assistant_entry(parent_id="later", stop_reason="stop"),
        ]
    )

    assert _retryable_api_error_from_session_stream(stream) is None


@pytest.mark.parametrize(
    "entry",
    [
        "not json",
        json.dumps({"type": "custom", "customType": "kimchi_error_classification", "data": "bad"}),
        _classification_entry(retryable=False),
        _classification_entry(is_infrastructure=False),
        _classification_entry(exit_code=None, http_status_code=None),
        _classification_entry(exit_code=1),
    ],
)
def test_malformed_or_non_infra_classification_fails_closed(entry: str) -> None:
    stream = "\n".join([entry, _assistant_entry()])

    assert _retryable_api_error_from_session_stream(stream) is None


def test_populate_context_bills_evaluator_child_session(tmp_path: Path) -> None:
    logs_dir = tmp_path / "jobs" / "run-1" / "task__trial" / "agent"
    sessions_dir = logs_dir / "sessions"
    sessions_dir.mkdir(parents=True)
    (sessions_dir / "main.jsonl").write_text(
        '{"type":"message","message":{"role":"assistant","usage":'
        '{"input":10,"output":3,"cacheRead":2,"cacheWrite":1,"cost":{"total":0.5}}}}\n'
    )
    (sessions_dir / "evaluator.jsonl").write_text(
        '{"type":"message","message":{"role":"assistant","usage":'
        '{"input":8,"output":1,"cacheRead":0,"cacheWrite":0,"cost":{"total":0.8}}}}\n'
    )

    agent = Kimchi(logs_dir=logs_dir, model_name="kimchi-dev/kimi-k2.6")
    context = AgentContext()
    agent.populate_context_post_run(context)

    assert context.n_input_tokens == 21  # 10 + 2 + 1 assistant, plus 8 evaluator
    assert context.n_output_tokens == 4
    assert context.n_cache_tokens == 2
    assert context.cost_usd == 1.3


def _auto_assistant_entry(*, served_model: str = "kimi-k3", input_tokens: int = 10) -> str:
    return json.dumps(
        {
            "type": "message",
            "message": {
                "role": "assistant",
                "provider": "kimchi-dev",
                "model": "auto",
                "responseModel": served_model,
                "usage": {"input": input_tokens, "output": 3},
            },
        }
    )


def _router_audit_entry(*, source: str | None = "router", applied: bool = True, version: int = 1) -> str:
    return json.dumps(
        {
            "type": "custom",
            "customType": KIMCHI_BENCHMARK_ROUTER_ASSIGNMENT_TYPE,
            "data": {"version": version, "requestedModel": "auto", "source": source, "bypassApplied": applied},
        }
    )


def test_auto_router_bypass_metadata_requires_complete_router_acknowledgements(tmp_path: Path) -> None:
    logs_dir = tmp_path / "jobs" / "run-1" / "task__trial" / "agent"
    nested_sessions = logs_dir / "sessions" / "workflow"
    nested_sessions.mkdir(parents=True)
    (logs_dir / "sessions" / "main.jsonl").write_text(
        f"{_router_audit_entry()}\n{_auto_assistant_entry(served_model='glm-5.3')}\n"
    )
    (nested_sessions / "step.jsonl").write_text(
        f"{_router_audit_entry()}\n{_auto_assistant_entry(input_tokens=8)}\n"
    )

    agent = Kimchi(logs_dir=logs_dir, model_name="kimchi-dev/auto")
    context = AgentContext()
    agent.populate_context_post_run(context)

    assert context.metadata == {
        "bypass_verified": True,
        "random_assignment_count": 0,
        "invalid_reason": None,
        "model_assignments": [
            {"requested_model": "auto", "served_model": "glm-5.3"},
            {"requested_model": "auto", "served_model": "kimi-k3"},
        ],
        "router_assignment_audits": [
            {"version": 1, "requestedModel": "auto", "source": "router", "bypassApplied": True},
            {"version": 1, "requestedModel": "auto", "source": "router", "bypassApplied": True},
        ],
    }
    assert context.n_input_tokens == 18
    assert context.n_output_tokens == 6


@pytest.mark.parametrize(
    ("audits", "random_count", "reason"),
    [
        ([_router_audit_entry(source="random")], 1, "random assignment"),
        ([_router_audit_entry(source="unknown")], 0, "unknown assignment source"),
        ([_router_audit_entry(applied=False)], 0, "did not acknowledge the bypass"),
        ([_router_audit_entry(), _router_audit_entry(source=None)], 0, "unknown assignment source"),
        ([_auto_assistant_entry()], 0, "no router assignment acknowledgements"),
    ],
)
def test_auto_router_bypass_marks_contaminated_or_incomplete_trials_invalid(
    tmp_path: Path, audits: list[str], random_count: int, reason: str
) -> None:
    logs_dir = tmp_path / "jobs" / "run-1" / "task__trial" / "agent"
    sessions_dir = logs_dir / "sessions"
    sessions_dir.mkdir(parents=True)
    (sessions_dir / "main.jsonl").write_text("\n".join(audits) + "\n" + _auto_assistant_entry())

    agent = Kimchi(logs_dir=logs_dir, model_name="kimchi-dev/auto-beta")
    context = AgentContext()
    agent.populate_context_post_run(context)

    assert context.metadata["bypass_verified"] is False
    assert context.metadata["random_assignment_count"] == random_count
    assert reason in context.metadata["invalid_reason"]


def test_auto_router_bypass_requires_an_acknowledgement_for_every_auto_response(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "logs" / "sessions"
    sessions_dir.mkdir(parents=True)
    (sessions_dir / "main.jsonl").write_text(
        "\n".join(
            [
                _auto_assistant_entry(served_model="glm-5.3"),
                _auto_assistant_entry(served_model="kimi-k3"),
                _router_audit_entry(),
            ]
        )
    )

    context = AgentContext()
    Kimchi(logs_dir=tmp_path / "logs", model_name="kimchi-dev/auto").populate_context_post_run(context)

    assert context.metadata["bypass_verified"] is False
    assert context.metadata["random_assignment_count"] == 0
    assert (
        "fewer router assignment acknowledgements than Auto assistant responses"
        in context.metadata["invalid_reason"]
    )


def test_auto_router_bypass_rejects_unsupported_audit_schema_version(tmp_path: Path) -> None:
    sessions_dir = tmp_path / "logs" / "sessions"
    sessions_dir.mkdir(parents=True)
    (sessions_dir / "main.jsonl").write_text(
        _auto_assistant_entry() + "\n" + _router_audit_entry(version=2) + "\n"
    )

    context = AgentContext()
    Kimchi(logs_dir=tmp_path / "logs", model_name="kimchi-dev/auto").populate_context_post_run(context)

    assert context.metadata["bypass_verified"] is False
    assert context.metadata["router_assignment_audits"][0]["version"] == 2
    assert "could not be read completely" in context.metadata["invalid_reason"]


def test_auto_router_bypass_random_source_has_only_random_invalidation_reason(tmp_path: Path) -> None:
    logs_dir = tmp_path / "jobs" / "run-1" / "task__trial" / "agent"
    sessions_dir = logs_dir / "sessions"
    sessions_dir.mkdir(parents=True)
    (sessions_dir / "main.jsonl").write_text(_router_audit_entry(source="random") + "\n")

    context = AgentContext()
    Kimchi(logs_dir=logs_dir, model_name="kimchi-dev/auto").populate_context_post_run(context)

    assert context.metadata["random_assignment_count"] == 1
    assert context.metadata["invalid_reason"] == "1 provider response(s) reported random assignment"


def test_auto_router_bypass_fails_closed_without_sessions_or_valid_entries(tmp_path: Path) -> None:
    agent = Kimchi(logs_dir=tmp_path / "missing", model_name="kimchi-dev/auto")
    missing_context = AgentContext()
    agent.populate_context_post_run(missing_context)
    assert missing_context.metadata["bypass_verified"] is False
    assert "no Kimchi session directory" in missing_context.metadata["invalid_reason"]

    sessions_dir = tmp_path / "logs" / "sessions"
    sessions_dir.mkdir(parents=True)
    (sessions_dir / "main.jsonl").write_text("not-json\n" + _router_audit_entry() + "\n")
    malformed_context = AgentContext()
    Kimchi(logs_dir=tmp_path / "logs", model_name="kimchi-dev/auto").populate_context_post_run(malformed_context)
    assert malformed_context.metadata["bypass_verified"] is False
    assert "could not be read completely" in malformed_context.metadata["invalid_reason"]


def test_concrete_model_population_adds_no_router_bypass_metadata(tmp_path: Path) -> None:
    logs_dir = tmp_path / "jobs" / "run-1" / "task__trial" / "agent"
    sessions_dir = logs_dir / "sessions"
    sessions_dir.mkdir(parents=True)
    (sessions_dir / "main.jsonl").write_text(_router_audit_entry(source="random") + "\n")

    context = AgentContext()
    Kimchi(logs_dir=logs_dir, model_name="kimchi-dev/kimi-k3").populate_context_post_run(context)

    assert not context.metadata


def test_populate_context_skips_unreadable_session_files(tmp_path: Path) -> None:
    logs_dir = tmp_path / "jobs" / "run-1" / "task__trial" / "agent"
    sessions_dir = logs_dir / "sessions"
    sessions_dir.mkdir(parents=True)
    readable = sessions_dir / "main.jsonl"
    unreadable = sessions_dir / "unreadable.jsonl"
    readable.write_text(
        '{"type":"message","message":{"role":"assistant","usage":{"input":10,"output":3,"cacheRead":2,"cacheWrite":1,"cost":{"total":0.5}}}}\n'
    )
    unreadable.write_text('{"type":"message","message":{"role":"assistant","usage":{"input":999,"output":999}}}\n')

    original_read_text = Path.read_text

    def fake_read_text(path: Path, *args, **kwargs):
        if path == unreadable:
            raise PermissionError("test permission error")
        return original_read_text(path, *args, **kwargs)

    with patch.object(Path, "read_text", fake_read_text):
        agent = Kimchi(logs_dir=logs_dir, model_name="kimchi-dev/kimi-k2.6")
        context = AgentContext()
        with patch.object(agent.logger, "warning") as warning:
            agent.populate_context_post_run(context)

    assert context.n_input_tokens == 13
    assert context.n_output_tokens == 3
    assert context.n_cache_tokens == 2
    assert context.cost_usd == 0.5
    warning.assert_called_once()


def test_auto_tags_includes_run_id_when_run_id_set(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    logs_dir = tmp_path / "jobs" / "any-name" / "task__trial-suffix" / "agent"
    monkeypatch.setenv("RUN_ID", "gitlab-p9999999999")

    agent = RecordingKimchi(logs_dir=logs_dir, model_name="kimchi-dev/kimi-k2.6")
    tags = agent._auto_tags()

    assert tags.get("run_id") == "gitlab-p9999999999"
    assert tags.get("task") == "task"
    assert tags.get("trial") == "task__trial-suffix"
    assert "run" not in tags


def test_auto_tags_generates_run_id_when_unset(tmp_path: Path) -> None:
    logs_dir = tmp_path / "jobs" / "any-name" / "task__trial-suffix" / "agent"

    agent = RecordingKimchi(logs_dir=logs_dir, model_name="kimchi-dev/kimi-k2.6")
    tags = agent._auto_tags()

    assert tags["run_id"].startswith("local-")
    assert tags.get("task") == "task"
    assert tags.get("trial") == "task__trial-suffix"
    assert "run" not in tags


def test_auto_tags_returns_empty_when_path_does_not_match(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    logs_dir = tmp_path / "wrong" / "layout" / "not-agent"
    monkeypatch.setenv("RUN_ID", "gitlab-p9999999999")

    agent = RecordingKimchi(logs_dir=logs_dir, model_name="kimchi-dev/kimi-k2.6")
    tags = agent._auto_tags()

    assert tags == {}


def test_merge_kimchi_tags_user_run_id_overrides_auto(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    logs_dir = tmp_path / "jobs" / "any-name" / "task__trial-suffix" / "agent"
    monkeypatch.setenv("RUN_ID", "gitlab-p9999999999")

    agent = RecordingKimchi(logs_dir=logs_dir, model_name="kimchi-dev/kimi-k2.6")
    merged = agent._merge_kimchi_tags("run_id:custom")

    assert "run_id:custom" in merged
    assert "run_id:gitlab-p9999999999" not in merged
    assert "task:task" in merged
    assert "trial:task__trial-suffix" in merged


def test_llm_params_kwargs_forwarded_as_env(tmp_path: Path) -> None:
    params = {"temperature": 0.7, "top_p": 0.9, "top_k": 40, "max_tokens": 4096}
    per_model = {"kimchi-dev/kimi-k2.6": {"temperature": 0.2, "top_k": 20}}

    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
        **{"llm-params": params, "llm-per-model-params": per_model},
    )

    assert agent._llm_params == params
    assert agent._llm_per_model_params == per_model


def test_llm_params_base64_kwargs_decoded(tmp_path: Path) -> None:
    params = {"temperature": 0.7}
    encoded = base64.urlsafe_b64encode(json.dumps(params).encode("utf-8")).decode("ascii").rstrip("=")

    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
        **{"llm-params": encoded},
    )

    assert agent._llm_params == params


async def test_llm_params_installs_extension_in_discovery_dir(tmp_path: Path) -> None:
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
        **{"llm-params": {"temperature": 0.7}},
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("test instruction", object(), AgentContext())

    command = agent.agent_commands[0]
    assert ".config/kimchi/extensions/llm-sampling-params" in command
    assert 'cp -a /tmp/kimchi-llm-ext/. "$ext_dir/"' in command
    assert "--extension" not in agent._kimchi_command("")


async def test_llm_params_omits_extension_install_when_empty(tmp_path: Path) -> None:
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("test instruction", object(), AgentContext())

    command = agent.agent_commands[0]
    assert ".config/kimchi/extensions/llm-sampling-params" not in command


async def test_llm_params_env_vars_forwarded_in_run(tmp_path: Path) -> None:
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
        **{
            "llm-params": {"temperature": 0.7},
            "llm-per-model-params": {"kimchi-dev/kimi-k2.6": {"top_k": 20}},
        },
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("test instruction", object(), AgentContext())

    env = agent.agent_envs[0]
    assert env is not None
    assert "KIMCHI_LLM_PARAMS_JSON" in env
    assert "KIMCHI_LLM_PER_MODEL_PARAMS_JSON" in env
    assert json.loads(env["KIMCHI_LLM_PARAMS_JSON"]) == {"temperature": 0.7}
    assert json.loads(env["KIMCHI_LLM_PER_MODEL_PARAMS_JSON"]) == {"kimchi-dev/kimi-k2.6": {"top_k": 20}}


async def test_default_hooks_leave_the_launch_command_unchanged(tmp_path: Path) -> None:
    # With no overrides the three seam hooks must be invisible in the launch command.
    class ExplicitDefaultsKimchi(RecordingKimchi):
        def _extension_paths(self) -> list[str]:
            return []

        def _stdin_payload(self, instruction: str) -> str:
            return instruction

        def _pre_launch_commands(self, instruction: str) -> list[str]:
            return []

    async def launch_command(cls: type[RecordingKimchi]) -> str:
        agent = cls(
            logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
            model_name="kimchi-dev/kimi-k2.6",
        )
        with pytest.raises(asyncio.CancelledError):
            await agent.run("hello", object(), AgentContext())
        return agent.agent_commands[0]

    command = await launch_command(RecordingKimchi)

    assert command == await launch_command(ExplicitDefaultsKimchi)
    # Experimental features (daemon tools) are always on for benchmark runs.
    assert f"{BINARY_PATH} --enable-experimental-features --print" in command
    assert " -e " not in command
    assert "printf '%s' hello |" in command


async def test_extension_paths_override_adds_quoted_e_flags_after_binary_path(
    tmp_path: Path,
) -> None:
    class ExtensionKimchi(RecordingKimchi):
        def _extension_paths(self) -> list[str]:
            return ["/installed-agent/kimchi-workflows", "/path with spaces/ext"]

    agent = ExtensionKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    command = agent.agent_commands[0]
    assert (
        "/installed-agent/bin/kimchi -e /installed-agent/kimchi-workflows -e '/path with spaces/ext' "
        "--enable-experimental-features --print --session"
    ) in command


async def test_extension_path_with_shell_metacharacters_is_safely_quoted(
    tmp_path: Path,
) -> None:
    class ExtensionKimchi(RecordingKimchi):
        def _extension_paths(self) -> list[str]:
            return ["/tmp/ext; rm -rf /", "/tmp/$(whoami)"]

    agent = ExtensionKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    command = agent.agent_commands[0]
    assert "-e '/tmp/ext; rm -rf /'" in command
    assert "-e '/tmp/$(whoami)'" in command


async def test_stdin_payload_override_replaces_instruction_on_stdin(tmp_path: Path) -> None:
    class StdinKimchi(RecordingKimchi):
        def _stdin_payload(self, instruction: str) -> str:
            return "/workflow run tb-solver --input @/logs/agent/workflow-input.json"

    agent = StdinKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("the secret task instruction", object(), AgentContext())

    command = agent.agent_commands[0]
    assert ("printf '%s' '/workflow run tb-solver --input @/logs/agent/workflow-input.json' |") in command
    assert "the secret task instruction" not in command


async def test_pre_launch_commands_override_lands_before_kimchi_starts(tmp_path: Path) -> None:
    class PreLaunchKimchi(RecordingKimchi):
        def _pre_launch_commands(self, instruction: str) -> list[str]:
            return [f"touch /tmp/pre-launch-marker-{instruction}"]

    agent = PreLaunchKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    command = agent.agent_commands[0]
    marker = "touch /tmp/pre-launch-marker-hello"
    assert marker in command
    # Follows the same established pattern as harness settings / skills
    # registration: appended to `parts`, immediately before the final
    # `set -m && { ... }` block that actually launches kimchi.
    assert f"{marker} && set -m" in command


def test_populate_context_counts_nested_workflow_session_files(tmp_path: Path) -> None:
    logs_dir = tmp_path / "jobs" / "run-1" / "task__trial" / "agent"
    sessions_dir = logs_dir / "sessions"
    workflow_dir = sessions_dir / "workflow"
    workflow_dir.mkdir(parents=True)
    flat = sessions_dir / "main.jsonl"
    nested = workflow_dir / "step-1.jsonl"
    flat.write_text(
        '{"type":"message","message":{"role":"assistant","usage":{"input":10,"output":3,"cacheRead":2,"cacheWrite":1,"cost":{"total":0.5}}}}\n'
    )
    nested.write_text(
        '{"type":"message","message":{"role":"assistant","usage":{"input":20,"output":5,"cacheRead":0,"cacheWrite":0,"cost":{"total":0.25}}}}\n'
    )

    agent = Kimchi(logs_dir=logs_dir, model_name="kimchi-dev/kimi-k2.6")
    context = AgentContext()
    agent.populate_context_post_run(context)

    # Both the flat main.jsonl and the nested sessions/workflow/step-1.jsonl
    # must be counted: a workflow (or any future extension) writing per-step
    # sessions into a subdirectory must not silently drop those tokens/cost.
    assert context.n_input_tokens == (10 + 2 + 1) + 20
    assert context.n_output_tokens == 3 + 5
    assert context.n_cache_tokens == 2
    assert context.cost_usd == 0.75


# ─── OpenRouter model support ────────────────────────────────────────────────


async def test_openrouter_model_writes_models_config_before_kimchi(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An openrouter/* model writes the host-resolved provider block."""
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-test")
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="openrouter/z-ai/glm-5.2",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    command = agent.agent_commands[0]
    assert "node " not in command
    assert '"id":"z-ai/glm-5.2"' in command
    assert '"apiKey":"$OPENROUTER_API_KEY"' in command
    assert "~/.config/kimchi/harness/models.json" in command
    assert "--model openrouter/z-ai/glm-5.2" in command


async def test_openrouter_model_forwards_api_key_into_container_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """OPENROUTER_API_KEY is forwarded into the container env for openrouter/* models."""
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-test")
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="openrouter/z-ai/glm-5.2",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    env = agent.agent_envs[0]
    assert env is not None
    assert env.get("OPENROUTER_API_KEY") == "sk-or-test"


async def test_openrouter_endpoint_override_is_resolved_on_host(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-test")
    monkeypatch.setenv("KIMCHI_OPENROUTER_ENDPOINT", "https://router.example.test/v1")
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="openrouter/z-ai/glm-5.2",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    command = agent.agent_commands[0]
    assert '"baseUrl":"https://router.example.test/v1"' in command
    assert "KIMCHI_OPENROUTER_ENDPOINT" not in (agent.agent_envs[0] or {})


async def test_openrouter_model_without_api_key_raises(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A missing OPENROUTER_API_KEY raises a clear error for openrouter/* models."""
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="openrouter/z-ai/glm-5.2",
    )

    with pytest.raises(RuntimeError, match="OPENROUTER_API_KEY is required"):
        await agent.run("hello", object(), AgentContext())


async def test_kimchi_dev_model_does_not_write_openrouter_config(tmp_path: Path) -> None:
    """A kimchi-dev/* model must not write an OpenRouter provider."""
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    command = agent.agent_commands[0]
    assert "harness/models.json" not in command
    assert "OPENROUTER_API_KEY" not in (agent.agent_envs[0] or {})
    assert "ZAI_API_KEY" not in (agent.agent_envs[0] or {})


# ─── Z.AI model support ──────────────────────────────────────────────────────


async def test_zai_model_writes_models_config_before_kimchi(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A zai/* model writes the static Z.AI provider block to models.json."""
    monkeypatch.setenv("ZAI_API_KEY", "zai-test")
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="zai/glm-5.2",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    command = agent.agent_commands[0]
    assert "node " not in command
    assert '"id":"glm-5.2"' in command
    assert '"baseUrl":"https://api.z.ai/api/paas/v4"' in command
    assert '"apiKey":"$ZAI_API_KEY"' in command
    assert "~/.config/kimchi/harness/models.json" in command
    assert "--model zai/glm-5.2" in command


async def test_zai_model_forwards_api_key_into_container_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """ZAI_API_KEY is forwarded into the container env for zai/* models."""
    monkeypatch.setenv("ZAI_API_KEY", "zai-test")
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="zai/glm-5.2",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    env = agent.agent_envs[0]
    assert env is not None
    assert env.get("ZAI_API_KEY") == "zai-test"


async def test_zai_endpoint_override_is_resolved_on_host(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ZAI_API_KEY", "zai-test")
    monkeypatch.setenv("KIMCHI_ZAI_ENDPOINT", "https://zai.example.test/v4")
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="zai/glm-5.2",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    command = agent.agent_commands[0]
    assert '"baseUrl":"https://zai.example.test/v4"' in command
    assert "KIMCHI_ZAI_ENDPOINT" not in (agent.agent_envs[0] or {})


async def test_zai_model_without_api_key_raises(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A missing ZAI_API_KEY raises a clear error for zai/* models."""
    monkeypatch.delenv("ZAI_API_KEY", raising=False)
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="zai/glm-5.2",
    )

    with pytest.raises(RuntimeError, match="ZAI_API_KEY is required"):
        await agent.run("hello", object(), AgentContext())


async def test_zai_model_rejects_clamped_thinking_level(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """GLM-5.2 only exposes high/max efforts; medium must fail before launch."""
    monkeypatch.setenv("ZAI_API_KEY", "zai-test")
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="zai/glm-5.2",
        thinking="medium",
    )

    with pytest.raises(ValueError, match="silently clamp"):
        await agent.run("hello", object(), AgentContext())


async def test_anthropic_model_writes_models_config_before_kimchi(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An anthropic/* model writes the static provider block to models.json."""
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test")
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="anthropic/claude-sonnet-5",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    command = agent.agent_commands[0]
    assert "node " not in command
    assert '"id":"claude-sonnet-5"' in command
    assert '"contextWindow":1000000' in command
    assert '"maxTokens":128000' in command
    assert '"reasoning":true' in command
    assert '"forceAdaptiveThinking":true' in command
    # pi-ai parses the models.json block as a self-contained provider: without
    # api/baseUrl/apiKey the model is dropped and pi exits "No models
    # available" (classified as agent_model_catalog_unavailable).
    assert '"api":"anthropic-messages"' in command
    assert '"baseUrl":"https://api.anthropic.com"' in command
    # The config names the env var resolved at request time; the key value
    # itself must never land in the bind-mounted artifacts.
    assert '"apiKey":"$ANTHROPIC_API_KEY"' in command
    assert "sk-ant-test" not in command
    assert "~/.config/kimchi/harness/models.json" in command
    assert "--model anthropic/claude-sonnet-5" in command


async def test_anthropic_model_forwards_api_key_into_container_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """ANTHROPIC_API_KEY is forwarded and KIMCHI_API_KEY is NOT set for anthropic/* models."""
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test")
    monkeypatch.setenv("KIMCHI_API_KEY", "should-not-be-forwarded")
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="anthropic/claude-sonnet-5",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    env = agent.agent_envs[0]
    assert env is not None
    assert env.get("ANTHROPIC_API_KEY") == "sk-ant-test"
    assert env.get("KIMCHI_API_KEY") is None


async def test_anthropic_model_without_api_key_raises(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A missing ANTHROPIC_API_KEY raises a clear error for anthropic/* models."""
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="anthropic/claude-sonnet-5",
    )

    with pytest.raises(RuntimeError, match="ANTHROPIC_API_KEY is required"):
        await agent.run("hello", object(), AgentContext())


async def test_anthropic_unknown_model_raises(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """An unknown anthropic/* model id raises a clear error."""
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test")
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="anthropic/unknown-model",
    )

    with pytest.raises(ValueError, match="not in the static metadata table"):
        await agent.run("hello", object(), AgentContext())


async def test_moonshot_model_writes_models_config_before_kimchi(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A moonshotai/* model writes the static provider block to models.json."""
    monkeypatch.delenv("KIMCHI_API_KEY", raising=False)
    monkeypatch.setenv("MOONSHOT_API_KEY", "sk-test")
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="moonshotai/kimi-k3",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    command = agent.agent_commands[0]
    assert '"id":"kimi-k3"' in command
    assert '"contextWindow":1048576' in command
    assert '"reasoning":true' in command
    assert '"apiKey":"$MOONSHOT_API_KEY"' in command
    assert '"baseUrl":"https://api.moonshot.ai/v1"' in command
    assert "~/.config/kimchi/harness/models.json" in command
    assert "--model moonshotai/kimi-k3" in command


async def test_moonshot_model_forwards_api_key_into_container_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """MOONSHOT_API_KEY is forwarded and KIMCHI_API_KEY is NOT set for moonshotai/* models."""
    monkeypatch.setenv("MOONSHOT_API_KEY", "sk-test")
    monkeypatch.setenv("KIMCHI_API_KEY", "should-not-be-forwarded")
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="moonshotai/kimi-k3",
    )

    with pytest.raises(asyncio.CancelledError):
        await agent.run("hello", object(), AgentContext())

    env = agent.agent_envs[0]
    assert env is not None
    assert env.get("MOONSHOT_API_KEY") == "sk-test"
    assert env.get("KIMCHI_API_KEY") is None


async def test_moonshot_model_without_api_key_raises(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A missing MOONSHOT_API_KEY raises a clear error for moonshotai/* models."""
    monkeypatch.delenv("MOONSHOT_API_KEY", raising=False)
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="moonshotai/kimi-k3",
    )

    with pytest.raises(ValueError, match="MOONSHOT_API_KEY is required"):
        await agent.run("hello", object(), AgentContext())


async def test_moonshot_unknown_model_raises(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An unknown moonshotai/* model id raises a clear error."""
    monkeypatch.setenv("MOONSHOT_API_KEY", "sk-test")
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="moonshotai/kimi-k9",
    )

    with pytest.raises(ValueError, match="not in the static metadata table"):
        await agent.run("hello", object(), AgentContext())


async def test_moonshot_unsupported_thinking_level_raises(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A thinking level the model cannot honour fails before the agent starts."""
    monkeypatch.setenv("MOONSHOT_API_KEY", "sk-test")
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="moonshotai/kimi-k2.7-code",
        **{"thinking": "off"},
    )

    with pytest.raises(ValueError, match="thinking level 'off' is not supported"):
        await agent.run("hello", object(), AgentContext())


def test_is_openrouter_model_detects_prefixed_names() -> None:
    # Shared by the kimchi, claude-code and pi adapters.
    from kimchi_agent.openrouter import is_openrouter_model

    assert is_openrouter_model("openrouter/z-ai/glm-5.2") is True
    assert is_openrouter_model("openrouter/anthropic/claude-opus-5-fast") is True
    assert is_openrouter_model("kimchi-dev/kimi-k2.6") is False
    assert is_openrouter_model("multi-model") is False
    assert is_openrouter_model(None) is False
    assert is_openrouter_model("") is False


@pytest.mark.parametrize(
    ("model_name", "expected_domains"),
    [
        ("kimchi-dev/kimi-k2.6", ["llm.kimchi.dev"]),
        ("openrouter/z-ai/glm-5.2", ["openrouter.ai"]),
        ("anthropic/claude-sonnet-5", ["api.anthropic.com"]),
        ("zai/glm-5.2", ["api.z.ai"]),
        ("moonshotai/kimi-k3", ["api.moonshot.ai"]),
    ],
)
def test_network_allowlist_domains_match_the_selected_route(
    tmp_path: Path, model_name: str, expected_domains: list[str]
) -> None:
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name=model_name,
    )

    assert agent.network_allowlist().domains == expected_domains


async def test_setup_always_calls_install_even_when_preinstalled(tmp_path: Path) -> None:
    """Kimchi.setup() must call install() even when the environment reports a preinstalled agent.

    Pier's BaseInstalledAgent.setup() skips install() when is_preinstalled=True
    (Dockerfile inlined install_spec steps). But Kimchi.install() does the binary
    upload (upload_dir + cp), which cannot be expressed as an InstallStep and
    must always run. This test verifies the override works.
    """
    from pier.models.agent.install import AgentInstallSpec, InstallStep

    from kimchi_agent.agent import INSTALL_DIR

    install_called = False
    upload_called = False

    class PreinstalledEnvironment:
        """Fake environment that reports a preinstalled agent install spec."""
        agent_install_spec = AgentInstallSpec(
            agent_name="kimchi",
            version="test",
            steps=[InstallStep(user="root", run="echo hello")],
        )

        async def exec(self, command, user=None, env=None, cwd=None, timeout_sec=None):
            return SimpleNamespace(return_code=0, stdout="test-version", stderr="")

        async def upload_dir(self, source_dir, target_dir):
            nonlocal upload_called
            upload_called = True

    class SetupRecordingKimchi(RecordingKimchi):
        async def install(self, environment):
            nonlocal install_called
            install_called = True
            # Simulate the binary upload + copy that install() does
            await environment.upload_dir(source_dir=Path("/fake"), target_dir="/tmp/kimchi-stage")
            await self.exec_as_root(environment, command=f"cp -a /tmp/kimchi-stage/. {INSTALL_DIR}/")

    agent = SetupRecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
    )

    env = PreinstalledEnvironment()
    await agent.setup(env)

    assert install_called, "install() was not called despite preinstalled environment"
    assert upload_called, "upload_dir was not called during install()"
    assert agent._version == "test-version"


def test_network_allowlist_includes_zai_domain_for_zai_models(tmp_path: Path) -> None:
    """zai/* models must allow egress to api.z.ai so Pier's proxy does not block them."""
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="zai/glm-5.2",
    )

    allowlist = agent.network_allowlist()

    assert "api.z.ai" in allowlist.domains
    assert "llm.kimchi.dev" not in allowlist.domains
    assert "openrouter.ai" not in allowlist.domains


def test_network_allowlist_uses_kimchi_gateway_for_kimchi_dev_models(tmp_path: Path) -> None:
    """kimchi-dev/* models must continue to route through the Kimchi gateway."""
    agent = RecordingKimchi(
        logs_dir=tmp_path / "jobs" / "run-1" / "task__trial" / "agent",
        model_name="kimchi-dev/kimi-k2.6",
    )

    allowlist = agent.network_allowlist()

    assert "llm.kimchi.dev" in allowlist.domains
    assert "api.z.ai" not in allowlist.domains
