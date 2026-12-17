"""The TypeSafe AI decision client, against a `MockTransport`.

No network is touched: the client's job is to shape a System One request and to
interpret the typed reply, and both are asserted on the bytes that would have
gone over the wire.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from aid_runtime import (
    ATTRIBUTES,
    TRACE_DIR_ENV,
    ConfigurationError,
    ProviderError,
    ProviderResponseError,
)
from aid_runtime.decisions import (
    DEFAULT_GEMINI_BASE_URL,
    DEFAULT_OPENAI_BASE_URL,
    DEFAULT_TYPESAFE_BASE_URL,
    JEV_INPUT_USD_PER_MTOK,
    DecisionClient,
    DecisionQuestion,
    decision_cost_usd,
    decision_key,
    is_reproducible_model,
)

API_KEY = "ts-test-not-a-real-key"
MODEL = "jev-1.14.0"


class Recorder:
    """A transport handler that records requests and replays queued responses."""

    def __init__(self, *responses: httpx.Response) -> None:
        self.requests: list[httpx.Request] = []
        self.payloads: list[dict[str, Any]] = []
        self._responses = list(responses)

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        self.payloads.append(json.loads(request.content))
        if not self._responses:
            raise AssertionError("the client sent more requests than the test queued responses")
        return self._responses.pop(0)


def _client(recorder: Recorder, **overrides: Any) -> DecisionClient:
    transport = httpx.MockTransport(recorder.handle)
    options: dict[str, Any] = {
        "api_key": API_KEY,
        "client": httpx.AsyncClient(transport=transport),
    }
    options.update(overrides)
    return DecisionClient(**options)


def _reply(
    answers: dict[str, Any],
    *,
    model: str = MODEL,
    status: int = 200,
    headers: dict[str, str] | None = None,
) -> httpx.Response:
    return httpx.Response(
        status,
        json={
            "model": model,
            "answers": answers,
            "usage": {"input_tokens": 430, "output_tokens": 0},
        },
        headers=headers,
    )


def test_key_prefers_the_first_party_name() -> None:
    assert decision_key({"TYPESAFE_API_KEY": "a", "TYPESAFE_AI_API_KEY": "b"}) == "a"


def test_key_falls_back_to_the_vercel_spelling() -> None:
    assert decision_key({"TYPESAFE_AI_API_KEY": "b"}) == "b"


def test_an_empty_key_counts_as_unset() -> None:
    assert decision_key({"TYPESAFE_API_KEY": "", "TYPESAFE_AI_API_KEY": "b"}) == "b"
    assert decision_key({}) is None


def test_a_missing_key_is_a_configuration_error(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TYPESAFE_API_KEY", raising=False)
    monkeypatch.delenv("TYPESAFE_AI_API_KEY", raising=False)
    with pytest.raises(ConfigurationError, match="TYPESAFE_API_KEY"):
        DecisionClient()


@pytest.mark.asyncio
async def test_choice_round_trip() -> None:
    recorder = Recorder(
        _reply(
            {
                "triage": {
                    "choice": "billing",
                    "confidence": 0.91,
                    "probabilities": {"billing": 0.91, "technical": 0.09},
                }
            }
        )
    )
    client = _client(recorder)
    response = await client.decide(
        model=MODEL,
        state={"message": "I was charged twice"},
        questions={
            "triage": DecisionQuestion(
                type="choice",
                instructions="Which team should handle this",
                criteria=("billing", "technical"),
            )
        },
    )

    request = recorder.requests[0]
    assert request.method == "POST"
    assert str(request.url) == f"{DEFAULT_TYPESAFE_BASE_URL}/v1/systemone"
    assert request.headers["authorization"] == f"Bearer {API_KEY}"
    assert recorder.payloads[0] == {
        "model": MODEL,
        "state": {"message": "I was charged twice"},
        "questions": {
            "triage": {
                "type": "choice",
                "instructions": "Which team should handle this",
                "criteria": ["billing", "technical"],
            }
        },
    }

    answer = response.answers["triage"]
    assert answer.type == "choice"
    assert answer.choice == "billing"
    assert answer.confidence == 0.91
    assert answer.probabilities == {"billing": 0.91, "technical": 0.09}
    assert response.model == MODEL
    assert response.input_tokens == 430
    assert response.output_tokens == 0


@pytest.mark.asyncio
async def test_score_keeps_the_legend() -> None:
    recorder = Recorder(
        _reply(
            {
                "quality": {
                    "score": 3,
                    "confidence": 0.7,
                    "legend": "bad",
                    "probabilities": {"bad": 0.7, "good": 0.3},
                }
            }
        )
    )
    client = _client(recorder)
    response = await client.decide(
        model=MODEL,
        state="the answer",
        questions={
            "quality": DecisionQuestion(
                type="score",
                instructions="Rate the answer",
                criteria=("bad", "good"),
            )
        },
    )

    answer = response.answers["quality"]
    assert answer.score == 3
    assert answer.legend == "bad"
    assert answer.confidence == 0.7


@pytest.mark.asyncio
async def test_noul_has_no_confidence_field() -> None:
    recorder = Recorder(_reply({"urgent": {"noul": 0.12}}))
    client = _client(recorder)
    response = await client.decide(
        model=MODEL,
        state="when is this due",
        questions={
            "urgent": DecisionQuestion(type="noul", instructions="The message conveys urgency")
        },
    )

    answer = response.answers["urgent"]
    assert answer.noul == 0.12
    assert answer.confidence is None
    assert recorder.payloads[0]["questions"]["urgent"] == {
        "type": "noul",
        "instructions": "The message conveys urgency",
    }


@pytest.mark.asyncio
async def test_a_noul_answer_with_confidence_is_refused() -> None:
    recorder = Recorder(_reply({"urgent": {"noul": 0.12, "confidence": 0.9}}))
    client = _client(recorder)
    with pytest.raises(ProviderResponseError, match="must not carry 'confidence'"):
        await client.decide(
            model=MODEL,
            state="x",
            questions={"urgent": DecisionQuestion(type="noul", instructions="Is it urgent")},
        )


@pytest.mark.asyncio
async def test_a_choice_answer_without_confidence_is_refused() -> None:
    recorder = Recorder(_reply({"triage": {"choice": "billing"}}))
    client = _client(recorder)
    with pytest.raises(ProviderResponseError, match="must carry 'confidence'"):
        await client.decide(
            model=MODEL,
            state="x",
            questions={
                "triage": DecisionQuestion(
                    type="choice", instructions="Which", criteria=("billing", "technical")
                )
            },
        )


@pytest.mark.asyncio
async def test_429_is_retried_and_retry_after_is_honoured() -> None:
    recorder = Recorder(
        httpx.Response(429, headers={"retry-after": "0"}),
        _reply({"urgent": {"noul": 0.4}}),
    )
    client = _client(recorder)
    response = await client.decide(
        model=MODEL,
        state="x",
        questions={"urgent": DecisionQuestion(type="noul", instructions="Is it urgent")},
    )

    assert len(recorder.requests) == 2
    assert response.answers["urgent"].noul == 0.4


@pytest.mark.asyncio
async def test_a_4xx_is_not_retried() -> None:
    recorder = Recorder(httpx.Response(400, text="bad request"))
    client = _client(recorder)
    with pytest.raises(ProviderError, match="returned 400"):
        await client.decide(
            model=MODEL,
            state="x",
            questions={"urgent": DecisionQuestion(type="noul", instructions="Is it urgent")},
        )
    assert len(recorder.requests) == 1


@pytest.mark.asyncio
async def test_reproducible_refuses_a_moving_alias() -> None:
    client = _client(Recorder())
    with pytest.raises(ConfigurationError, match="moving alias"):
        await client.decide(
            model="jev-latest",
            state="x",
            questions={"urgent": DecisionQuestion(type="noul", instructions="Is it urgent")},
            reproducible=True,
        )


def test_question_types_are_validated() -> None:
    with pytest.raises(ConfigurationError, match="takes no criteria"):
        DecisionQuestion(type="noul", instructions="x", criteria=("a",))
    with pytest.raises(ConfigurationError, match="needs at least one criterion"):
        DecisionQuestion(type="choice", instructions="x")
    with pytest.raises(ConfigurationError, match="between 2 and 10"):
        DecisionQuestion(type="score", instructions="x", criteria=("a",))
    with pytest.raises(ConfigurationError, match="needs instructions"):
        DecisionQuestion(type="noul", instructions="  ")


def test_aliases_are_not_reproducible() -> None:
    assert is_reproducible_model("jev-1.14.0")
    assert not is_reproducible_model("jev-latest")
    assert not is_reproducible_model("jev-preview")


def test_jev_prices_input_tokens_only() -> None:
    assert JEV_INPUT_USD_PER_MTOK == 0.042
    # $42 per billion: a ~430-token classification is about $0.000018.
    assert decision_cost_usd(430) == pytest.approx(0.00001806)
    assert decision_cost_usd(1_000_000) == pytest.approx(JEV_INPUT_USD_PER_MTOK)
    assert decision_cost_usd(0) == 0.0
    # No reported usage is unknown; the caller records no cost at all rather than
    # claiming the call was free.
    assert decision_cost_usd(None) == 0.0


def _trace_lines(directory: Path) -> list[dict[str, Any]]:
    (path,) = directory.glob("trace-*.jsonl")
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


@pytest.mark.asyncio
async def test_a_decision_is_priced_on_its_span(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(TRACE_DIR_ENV, str(tmp_path))
    client = _client(
        Recorder(_reply({"triage": {"choice": "billing", "confidence": 0.91}})),
    )

    await client.decide(
        model=MODEL,
        state={"message": "I was charged twice"},
        questions={
            "triage": DecisionQuestion(
                type="choice",
                instructions="Which team should handle this",
                criteria=("billing", "technical"),
            )
        },
    )

    (record,) = _trace_lines(tmp_path)
    attributes = record["attributes"]
    assert record["name"] == f"decision {MODEL}"
    assert attributes[ATTRIBUTES["system"]] == "typesafe"
    assert attributes[ATTRIBUTES["operation"]] == "decision"
    assert attributes[ATTRIBUTES["input_tokens"]] == 430
    assert attributes[ATTRIBUTES["output_tokens"]] == 0
    assert attributes[ATTRIBUTES["cost_usd"]] == pytest.approx(0.00001806)
    assert attributes[ATTRIBUTES["response_model"]] == MODEL


@pytest.mark.asyncio
async def test_a_reply_without_usage_records_no_cost(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(TRACE_DIR_ENV, str(tmp_path))
    body = {
        "model": MODEL,
        "answers": {"urgent": {"noul": 0.2}},
    }
    client = _client(Recorder(httpx.Response(200, json=body)))

    await client.decide(
        model=MODEL,
        state="x",
        questions={"urgent": DecisionQuestion(type="noul", instructions="Is it urgent")},
    )

    (record,) = _trace_lines(tmp_path)
    assert ATTRIBUTES["cost_usd"] not in record["attributes"]
    assert ATTRIBUTES["input_tokens"] not in record["attributes"]
    # The serving model is recorded even when the vendor omits usage.
    assert record["attributes"][ATTRIBUTES["response_model"]] == MODEL


# --- OpenAI and Gemini Decisions ------------------------------------------------


def test_provider_keys_are_resolved_independently() -> None:
    assert decision_key({"OPENAI_API_KEY": "openai-key"}, provider="openai") == "openai-key"
    assert decision_key({"GEMINI_API_KEY": "gemini-key"}, provider="gemini") == "gemini-key"
    assert decision_key({"OPENAI_API_KEY": ""}, provider="openai") is None


def test_provider_cost_models() -> None:
    # OpenAI: $0.10 per million uncached input, $0.01 per million cached input.
    assert decision_cost_usd(1_000_000, provider="openai") == pytest.approx(0.10)
    assert decision_cost_usd(
        1_000_000, provider="openai", cached_input_tokens=250_000
    ) == pytest.approx(0.0775)
    # Gemini: $0.10 per million input and no output tokens.
    assert decision_cost_usd(1_000_000, provider="gemini") == pytest.approx(0.10)
    assert decision_cost_usd(None, provider="openai") == 0.0


def test_question_descriptions_are_validated_for_choice_only() -> None:
    question = DecisionQuestion(
        type="choice",
        instructions="Which team",
        criteria=("billing", "technical"),
        descriptions={"billing": "Money", "technical": "Product"},
    )
    assert question.descriptions == {"billing": "Money", "technical": "Product"}
    with pytest.raises(ConfigurationError, match="only supported for a choice"):
        DecisionQuestion(
            type="score",
            instructions="Rate",
            criteria=("bad", "good"),
            descriptions={"bad": "Bad"},
        )
    with pytest.raises(ConfigurationError, match="unknown criteria"):
        DecisionQuestion(
            type="choice",
            instructions="Which team",
            criteria=("billing", "technical"),
            descriptions={"other": "Unknown"},
        )


@pytest.mark.asyncio
async def test_openai_choice_round_trip_uses_the_decisions_wire() -> None:
    recorder = Recorder(
        httpx.Response(
            200,
            json={
                "answers": [
                    {
                        "type": "choice",
                        "name": "triage",
                        "choice": "billing",
                        "confidence": 0.91,
                        "probabilities": [
                            {"value": "billing", "probability": 0.91},
                            {"value": "technical", "probability": 0.09},
                        ],
                    }
                ],
                "usage": {
                    "input_tokens": 1_000_000,
                    "input_tokens_details": {"cached_tokens": 250_000},
                    "output_tokens": 0,
                },
            },
        )
    )
    client = _client(recorder, provider="openai")
    response = await client.decide(
        model="gpt-6-luna",
        state={"message": "I was charged twice"},
        questions={
            "triage": DecisionQuestion(
                type="choice",
                instructions="Which team should handle this",
                criteria=("billing", "technical"),
                descriptions={"billing": "Money", "technical": "Product"},
            )
        },
    )

    request = recorder.requests[0]
    assert str(request.url) == f"{DEFAULT_OPENAI_BASE_URL}/decisions"
    assert request.headers["authorization"] == f"Bearer {API_KEY}"
    assert "x-goog-api-key" not in request.headers
    assert recorder.payloads[0] == {
        "model": "gpt-6-luna",
        "input": [
            {
                "role": "user",
                "content": [{"type": "input_json", "data": {"message": "I was charged twice"}}],
            }
        ],
        "questions": [
            {
                "type": "choice",
                "name": "triage",
                "instructions": "Which team should handle this",
                "choices": [
                    {"value": "billing", "description": "Money"},
                    {"value": "technical", "description": "Product"},
                ],
            }
        ],
    }
    answer = response.answers["triage"]
    assert answer.type == "choice"
    assert answer.choice == "billing"
    assert answer.confidence == 0.91
    assert answer.probabilities == {"billing": 0.91, "technical": 0.09}
    # OpenAI's Decisions response need not echo a model; the requested pinned id is kept.
    assert response.model == "gpt-6-luna"
    assert response.input_tokens == 1_000_000
    assert response.cached_input_tokens == 250_000
    assert response.output_tokens == 0


@pytest.mark.asyncio
async def test_openai_predicate_maps_to_noul_and_a_refusal_raises() -> None:
    recorder = Recorder(
        httpx.Response(
            200,
            json={
                "model": "gpt-6-luna",
                "answers": [{"type": "predicate", "name": "urgent", "probability": 0.12}],
            },
        ),
        httpx.Response(
            200,
            json={
                "model": "gpt-6-luna",
                "answers": [
                    {
                        "type": "refusal",
                        "name": "urgent",
                        "refusal": "Cannot judge this input",
                    }
                ],
            },
        ),
    )
    client = _client(recorder, provider="openai")
    question = {"urgent": DecisionQuestion(type="noul", instructions="Is it urgent")}
    response = await client.decide(model="gpt-6-luna", state="x", questions=question)

    assert recorder.payloads[0]["questions"] == [
        {"type": "predicate", "name": "urgent", "instructions": "Is it urgent"}
    ]
    assert response.answers["urgent"].type == "noul"
    assert response.answers["urgent"].noul == 0.12
    with pytest.raises(ProviderResponseError, match="refused the question"):
        await client.decide(model="gpt-6-luna", state="x", questions=question)


@pytest.mark.asyncio
async def test_gemini_choice_and_noul_round_trip_use_the_decisions_wire() -> None:
    recorder = Recorder(
        httpx.Response(
            200,
            json={
                "answers": {
                    "triage": {
                        "type": "choice",
                        "choice": "billing",
                        "confidence": 0.8,
                        "probabilities": {"billing": 0.8, "technical": 0.2},
                    },
                    "urgent": {"type": "noul", "noul": 0.3, "confidence": 0.7},
                },
                "usage": {"total_input_tokens": 1000, "total_output_tokens": 0},
            },
        )
    )
    client = _client(recorder, provider="gemini")
    response = await client.decide(
        model="gemini-decision-2",
        state={"message": "I was charged twice"},
        questions={
            "triage": DecisionQuestion(
                type="choice",
                instructions="Which team should handle this",
                criteria=("technical", "billing"),
                descriptions={"billing": "Money", "technical": "Product"},
            ),
            "urgent": DecisionQuestion(type="noul", instructions="Is it urgent"),
        },
    )

    request = recorder.requests[0]
    assert str(request.url) == f"{DEFAULT_GEMINI_BASE_URL}/v1beta/decisions"
    assert request.headers["x-goog-api-key"] == API_KEY
    assert "authorization" not in request.headers
    assert recorder.payloads[0] == {
        "model": "gemini-decision-2",
        "input": [{"type": "text", "text": '{"message":"I was charged twice"}'}],
        "questions": {
            "triage": {
                "type": "choice",
                "instructions": "Which team should handle this",
                "criteria": {"billing": "Money", "technical": "Product"},
            },
            "urgent": {"type": "noul", "instructions": "Is it urgent"},
        },
    }
    assert response.model == "gemini-decision-2"
    assert response.answers["triage"].choice == "billing"
    assert response.answers["triage"].probabilities == {"billing": 0.8, "technical": 0.2}
    # Gemini may include a confidence on noul; it is preserved rather than rejected.
    assert response.answers["urgent"].noul == 0.3
    assert response.answers["urgent"].confidence == 0.7
    assert response.input_tokens == 1000
    assert response.output_tokens == 0


@pytest.mark.asyncio
async def test_gemini_rejects_a_question_key_the_api_cannot_accept() -> None:
    client = _client(Recorder(), provider="gemini")
    with pytest.raises(ConfigurationError, match="question key"):
        await client.decide(
            model="gemini-decision-2",
            state="x",
            questions={"bad key": DecisionQuestion(type="noul", instructions="Is it urgent")},
        )
