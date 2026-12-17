"""The decision clients: TypeSafe AI (Jev), OpenAI Decisions and Gemini Decisions.

A decision vendor is not a chat provider: it takes a state and typed questions
and returns typed answers. None of these APIs has a ``/v1/chat/completions``
surface, free-text output or tool calls, so they are deliberately not members of
:mod:`aid_runtime.providers`. Putting one there would let a pipeline select it as
the model that writes an answer, which it cannot do.

The three primitives map to the places a pipeline already needs a judgment:

``choice``
    one label out of a list -- routing, classification.
``score``
    a position on an ordered rubric -- eval scoring.
``noul``
    a probability in ``[0, 1]`` -- a cheap pre-filter.

Two facts drive the shape of this module:

**A ``noul`` answer does not portably carry ``confidence``.** ``choice`` and
``score`` answers do on every provider; Jev carries no confidence on ``noul``
while Gemini does. A caller that branches on confidence therefore refuses a
``noul`` decision rather than defaulting a missing value to zero, which would
silently disable the branch.

**A moving model alias cannot be used where a result must be reproducible.**
``jev-latest`` is legal for interactive routing and refused when
``reproducible=True``, which is what the eval harness passes.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal, cast

import httpx

from aid_runtime.errors import ConfigurationError, ProviderError, ProviderResponseError
from aid_runtime.tracing import llm_span, record_attributes, record_cost, record_usage
from aid_runtime.types import TokenUsage

__all__ = [
    "DEFAULT_GEMINI_BASE_URL",
    "DEFAULT_OPENAI_BASE_URL",
    "DEFAULT_TYPESAFE_BASE_URL",
    "GEMINI_API_KEY_ENV",
    "GEMINI_BASE_URL_ENV",
    "GEMINI_DECISION_INPUT_USD_PER_MTOK",
    "JEV_INPUT_USD_PER_MTOK",
    "JEV_MOVING_ALIASES",
    "OPENAI_API_KEY_ENV",
    "OPENAI_BASE_URL_ENV",
    "OPENAI_DECISION_CACHED_INPUT_USD_PER_MTOK",
    "OPENAI_DECISION_INPUT_USD_PER_MTOK",
    "TYPESAFE_API_KEY_ENVS",
    "TYPESAFE_BASE_URL_ENV",
    "DecisionAnswer",
    "DecisionClient",
    "DecisionProvider",
    "DecisionQuestion",
    "DecisionResponse",
    "decision_client_for",
    "decision_cost_usd",
    "decision_key",
    "is_reproducible_model",
]

DEFAULT_TYPESAFE_BASE_URL = "https://api.typesafe.ai"
DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1"
DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com"

#: The first-party SDK reads ``TYPESAFE_API_KEY``; Vercel's provider reads
#: ``TYPESAFE_AI_API_KEY``. Accept both, first-party name first.
TYPESAFE_API_KEY_ENVS = ("TYPESAFE_API_KEY", "TYPESAFE_AI_API_KEY")
OPENAI_API_KEY_ENV = "OPENAI_API_KEY"
GEMINI_API_KEY_ENV = "GEMINI_API_KEY"

TYPESAFE_BASE_URL_ENV = "TYPESAFE_BASE_URL"
OPENAI_BASE_URL_ENV = "OPENAI_BASE_URL"
GEMINI_BASE_URL_ENV = "GEMINI_BASE_URL"

#: Aliases that move to a new model version. Legal interactively, refused under
#: ``reproducible=True``.
JEV_MOVING_ALIASES = frozenset({"jev-latest", "jev-preview"})

#: Jev bills input tokens at $42 per billion ($0.042 per million) and states that
#: output tokens are free.
JEV_INPUT_USD_PER_MTOK = 0.042

#: OpenAI Decisions bills uncached input at $0.10 per million, cached input at
#: $0.01 per million, and output is free.
OPENAI_DECISION_INPUT_USD_PER_MTOK = 0.10
OPENAI_DECISION_CACHED_INPUT_USD_PER_MTOK = 0.01

#: Gemini Decisions bills input at $0.10 per million and returns zero output
#: tokens.
GEMINI_DECISION_INPUT_USD_PER_MTOK = 0.10

DecisionProvider = Literal["typesafe", "openai", "gemini"]
QuestionType = Literal["choice", "score", "noul"]

_DECISION_PROVIDERS: frozenset[str] = frozenset({"typesafe", "openai", "gemini"})
_QUESTION_TYPES: frozenset[str] = frozenset({"choice", "score", "noul"})

_API_KEY_ENVS: dict[str, tuple[str, ...]] = {
    "typesafe": TYPESAFE_API_KEY_ENVS,
    "openai": (OPENAI_API_KEY_ENV,),
    "gemini": (GEMINI_API_KEY_ENV,),
}
_BASE_URLS: dict[str, tuple[str, str]] = {
    "typesafe": (DEFAULT_TYPESAFE_BASE_URL, TYPESAFE_BASE_URL_ENV),
    "openai": (DEFAULT_OPENAI_BASE_URL, OPENAI_BASE_URL_ENV),
    "gemini": (DEFAULT_GEMINI_BASE_URL, GEMINI_BASE_URL_ENV),
}
_ENDPOINTS: dict[str, str] = {
    "typesafe": "/v1/systemone",
    "openai": "/decisions",
    "gemini": "/v1beta/decisions",
}
_MOVING_ALIASES: dict[str, frozenset[str]] = {
    "typesafe": JEV_MOVING_ALIASES,
    "openai": frozenset(),
    "gemini": frozenset(),
}
#: Retryable HTTP statuses by provider; 429 and 529 are the classes Jev names,
#: while OpenAI and Gemini use the standard transient statuses.
_RETRYABLE_STATUS: dict[str, frozenset[int]] = {
    "typesafe": frozenset({429, 529}),
    "openai": frozenset({408, 409, 429, 500, 502, 503, 504}),
    "gemini": frozenset({408, 409, 429, 500, 502, 503, 504}),
}
_GEMINI_QUESTION_KEY = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _resolve_provider(provider: str) -> DecisionProvider:
    if provider in _DECISION_PROVIDERS:
        return cast(DecisionProvider, provider)
    raise ConfigurationError(
        f"unknown decision provider {provider!r}; expected one of "
        f"{', '.join(sorted(_DECISION_PROVIDERS))}"
    )


def decision_key(
    env: Mapping[str, str] | None = None,
    provider: DecisionProvider = "typesafe",
) -> str | None:
    """Return the first configured key for ``provider``, or ``None``.

    TypeSafe accepts both the first-party name and Vercel's spelling. An empty
    string counts as unset, so a workflow that exports a missing secret does not
    authenticate with ``""``.
    """
    resolved = _resolve_provider(provider)
    source = os.environ if env is None else env
    for name in _API_KEY_ENVS[resolved]:
        value = source.get(name)
        if value is not None and value != "":
            return value
    return None


def is_reproducible_model(model: str, provider: DecisionProvider = "typesafe") -> bool:
    """Whether ``model`` is pinned to one version rather than a moving alias."""
    resolved = _resolve_provider(provider)
    return model not in _MOVING_ALIASES[resolved]


def decision_cost_usd(
    input_tokens: int | None,
    *,
    provider: DecisionProvider = "typesafe",
    cached_input_tokens: int | None = None,
) -> float:
    """Price one decision call from its input tokens.

    Output tokens are free on all three providers, so they are deliberately not
    part of the arithmetic. ``None`` means the vendor reported no usage;
    :meth:`DecisionClient.decide` then records no cost at all, so the call stays
    unknown rather than free.
    """
    resolved = _resolve_provider(provider)
    if input_tokens is None:
        return 0.0
    if resolved == "openai":
        cached = (
            0 if cached_input_tokens is None else max(0, min(input_tokens, cached_input_tokens))
        )
        uncached = max(0, input_tokens - cached)
        return (
            uncached / 1_000_000 * OPENAI_DECISION_INPUT_USD_PER_MTOK
            + cached / 1_000_000 * OPENAI_DECISION_CACHED_INPUT_USD_PER_MTOK
        )
    if resolved == "gemini":
        return (input_tokens / 1_000_000) * GEMINI_DECISION_INPUT_USD_PER_MTOK
    return (input_tokens / 1_000_000) * JEV_INPUT_USD_PER_MTOK


@dataclass(frozen=True, slots=True)
class DecisionQuestion:
    """One typed question.

    ``criteria`` is required by ``choice`` and ``score`` and forbidden by
    ``noul``, because a probability has nothing to choose between. ``score``
    criteria are ordered: the position is the score. ``descriptions`` maps a
    choice label to the vendor-facing description; it is optional for callers
    that construct questions directly, and the spec generator always supplies it.
    """

    type: QuestionType
    instructions: str
    criteria: tuple[str, ...] | None = None
    descriptions: Mapping[str, str] | None = None

    def __post_init__(self) -> None:
        if self.type not in _QUESTION_TYPES:
            raise ConfigurationError(
                f"unknown decision question type {self.type!r}; expected one of "
                f"{', '.join(sorted(_QUESTION_TYPES))}"
            )
        if self.instructions.strip() == "":
            raise ConfigurationError("a decision question needs instructions")
        if self.type == "noul":
            if self.criteria is not None:
                raise ConfigurationError("a noul question takes no criteria")
            if self.descriptions is not None:
                raise ConfigurationError("descriptions are only supported for a choice question")
            return
        if not self.criteria:
            raise ConfigurationError(f"a {self.type} question needs at least one criterion")
        if self.type == "score" and not 2 <= len(self.criteria) <= 10:
            raise ConfigurationError(
                "a score question needs between 2 and 10 ordered criteria; "
                f"got {len(self.criteria)}"
            )
        if self.type == "choice" and len(self.criteria) > 255:
            raise ConfigurationError("a choice question takes at most 255 criteria")
        if self.descriptions is not None:
            if self.type != "choice":
                raise ConfigurationError("descriptions are only supported for a choice question")
            unknown = sorted(set(self.descriptions) - set(self.criteria))
            if unknown:
                raise ConfigurationError(
                    f"descriptions name unknown criteria: {', '.join(unknown)}"
                )
            object.__setattr__(self, "descriptions", dict(self.descriptions))

    def as_payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"type": self.type, "instructions": self.instructions}
        if self.criteria is not None:
            payload["criteria"] = list(self.criteria)
        return payload


@dataclass(frozen=True, slots=True)
class DecisionAnswer:
    """One typed answer, with every field the question type can produce."""

    type: QuestionType
    choice: str | None = None
    score: float | None = None
    noul: float | None = None
    confidence: float | None = None
    probabilities: Mapping[str, float] | None = None
    legend: str | Mapping[str, str] | None = None
    raw: Mapping[str, Any] | None = None


@dataclass(frozen=True, slots=True)
class DecisionResponse:
    """``model`` is echoed by the vendor where it supports that, so a trace records
    the version that actually answered -- the only way to explain a score that moved.
    Gemini Decisions does not echo a model id, so the requested pinned id is used."""

    model: str
    answers: Mapping[str, DecisionAnswer]
    input_tokens: int | None = None
    output_tokens: int | None = None
    raw: Mapping[str, Any] | None = None
    cached_input_tokens: int | None = None


class DecisionClient:
    """Calls a decision provider and maps the reply to typed answers.

    ``provider`` selects the wire contract: ``typesafe`` calls ``POST /v1/systemone``,
    ``openai`` calls ``POST /v1/decisions`` and ``gemini`` calls
    ``POST /v1beta/decisions``.
    """

    def __init__(
        self,
        *,
        provider: DecisionProvider = "typesafe",
        api_key: str | None = None,
        base_url: str | None = None,
        name: str | None = None,
        timeout_seconds: float = 60.0,
        max_attempts: int = 3,
        backoff_seconds: float = 0.5,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        self._provider = _resolve_provider(provider)
        resolved_key = api_key if api_key is not None else decision_key(provider=self._provider)
        if resolved_key is None or resolved_key == "":
            if self._provider == "typesafe":
                message = (
                    "TypeSafe AI needs an API key; set TYPESAFE_API_KEY (or TYPESAFE_AI_API_KEY)"
                )
            elif self._provider == "openai":
                message = "OpenAI Decisions needs an API key; set OPENAI_API_KEY"
            else:
                message = "Gemini Decisions needs an API key; set GEMINI_API_KEY"
            raise ConfigurationError(message)
        default_base, base_env = _BASE_URLS[self._provider]
        resolved_base = base_url or os.environ.get(base_env) or default_base
        if not resolved_base.startswith(("http://", "https://")):
            raise ConfigurationError(
                f"base_url must be an absolute http(s) URL, got {resolved_base!r}"
            )
        if max_attempts < 1:
            raise ConfigurationError("max_attempts must be at least 1")
        self._name = name or self._provider
        self._base_url = resolved_base.rstrip("/")
        self._api_key = resolved_key
        self._timeout = timeout_seconds
        self._max_attempts = max_attempts
        self._backoff = backoff_seconds
        self._owns_client = client is None
        self._client = client or httpx.AsyncClient(timeout=timeout_seconds)
        self._closed = False

    @property
    def name(self) -> str:
        return self._name

    @property
    def provider(self) -> DecisionProvider:
        return self._provider

    async def decide(
        self,
        *,
        model: str,
        state: str | Mapping[str, Any] | Sequence[Any],
        questions: Mapping[str, DecisionQuestion],
        reproducible: bool = False,
    ) -> DecisionResponse:
        """Ask ``questions`` about ``state``.

        ``reproducible=True`` refuses a moving alias, because two runs of an
        eval would otherwise score two different models under one name.
        """
        if not questions:
            raise ConfigurationError("a decision needs at least one question")
        if self._provider == "openai" and len(questions) > 400:
            raise ConfigurationError("OpenAI Decisions accepts at most 400 questions per call")
        if self._provider == "gemini":
            if len(questions) > 1000:
                raise ConfigurationError("Gemini Decisions accepts at most 1000 questions per call")
            for key in questions:
                if not _GEMINI_QUESTION_KEY.fullmatch(key):
                    raise ConfigurationError(
                        "a Gemini Decisions question key must match [A-Za-z0-9_-]{1,64}; "
                        f"got {key!r}"
                    )
        if reproducible and not is_reproducible_model(model, self._provider):
            if self._provider == "typesafe":
                hint = "pin a version such as 'jev-1.14.0'"
            else:
                hint = "pin a versioned model id"
            raise ConfigurationError(
                f"{model!r} is a moving alias and cannot be used where the result must be "
                f"reproducible; {hint}"
            )
        payload = self._payload(model, state, questions)
        # A decision is billed like any other model call, so it gets the same
        # span: `aid cost` and the eval budget read `aid.cost.usd` off it.
        with llm_span(model=model, provider=self._name, operation="decision") as span:
            body = await self._post(payload)
            response = self._parse(body, questions, model)
            if response.input_tokens is not None:
                usage = TokenUsage(
                    input_tokens=response.input_tokens,
                    output_tokens=response.output_tokens or 0,
                )
                record_usage(span, usage)
                record_cost(
                    span,
                    decision_cost_usd(
                        usage.input_tokens,
                        provider=self._provider,
                        cached_input_tokens=response.cached_input_tokens,
                    ),
                )
            # The vendor echoes the version that actually answered when it can,
            # which is the only record of what a moving alias resolved to.
            record_attributes(span, response_model=response.model)
            return response

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._owns_client:
            await self._client.aclose()

    async def __aenter__(self) -> DecisionClient:
        return self

    async def __aexit__(self, *_exc: object) -> None:
        await self.close()

    def _payload(
        self,
        model: str,
        state: str | Mapping[str, Any] | Sequence[Any],
        questions: Mapping[str, DecisionQuestion],
    ) -> dict[str, Any]:
        if self._provider == "typesafe":
            return {
                "model": model,
                "state": state,
                "questions": {key: question.as_payload() for key, question in questions.items()},
            }
        if self._provider == "openai":
            return {
                "model": model,
                "input": _openai_input(state),
                "questions": [
                    _openai_question(key, question) for key, question in questions.items()
                ],
            }
        return {
            "model": model,
            "input": _gemini_input(state),
            "questions": {key: _gemini_question(question) for key, question in questions.items()},
        }

    def _headers(self) -> dict[str, str]:
        if self._provider == "gemini":
            return {
                "x-goog-api-key": self._api_key,
                "content-type": "application/json",
                "accept": "application/json",
            }
        return {
            "authorization": f"Bearer {self._api_key}",
            "content-type": "application/json",
            "accept": "application/json",
        }

    async def _post(self, payload: Mapping[str, Any]) -> Mapping[str, Any]:
        url = f"{self._base_url}{_ENDPOINTS[self._provider]}"
        retryable = _RETRYABLE_STATUS[self._provider]
        attempt = 0
        while True:
            attempt += 1
            try:
                response = await self._client.post(url, json=payload, headers=self._headers())
            except httpx.HTTPError as error:
                if attempt >= self._max_attempts:
                    raise ProviderError(f"{self._name} request failed: {error}") from error
                await asyncio.sleep(self._backoff * attempt)
                continue

            if response.status_code in retryable and attempt < self._max_attempts:
                await asyncio.sleep(self._retry_delay(response, attempt))
                continue
            if response.status_code >= 400:
                raise ProviderError(
                    f"{self._name} returned {response.status_code}: {response.text[:500]}"
                )
            try:
                parsed = response.json()
            except ValueError as error:
                raise ProviderResponseError(f"{self._name} returned non-JSON: {error}") from error
            if not isinstance(parsed, dict):
                raise ProviderResponseError(f"{self._name} returned a non-object body")
            return parsed

    def _retry_delay(self, response: httpx.Response, attempt: int) -> float:
        raw = response.headers.get("retry-after")
        if raw is not None:
            try:
                return max(0.0, float(raw))
            except ValueError:
                pass
        return self._backoff * attempt

    def _parse(
        self,
        body: Mapping[str, Any],
        questions: Mapping[str, DecisionQuestion],
        requested_model: str,
    ) -> DecisionResponse:
        if self._provider == "openai":
            return self._parse_openai(body, questions, requested_model)
        if self._provider == "gemini":
            return self._parse_gemini(body, questions, requested_model)
        return self._parse_typesafe(body, questions)

    def _parse_typesafe(
        self, body: Mapping[str, Any], questions: Mapping[str, DecisionQuestion]
    ) -> DecisionResponse:
        model = body.get("model")
        answers = body.get("answers")
        if not isinstance(model, str) or not isinstance(answers, dict):
            raise ProviderResponseError(f"{self._name} response is missing 'model' or 'answers'")
        parsed: dict[str, DecisionAnswer] = {}
        for key, question in questions.items():
            raw = answers.get(key)
            if not isinstance(raw, dict):
                raise ProviderResponseError(
                    f"{self._name} response is missing an answer for question {key!r}"
                )
            parsed[key] = _answer(question.type, raw)
        usage = body.get("usage")
        return DecisionResponse(
            model=model,
            answers=parsed,
            input_tokens=_int_or_none(_field(usage, "input_tokens")),
            output_tokens=_int_or_none(_field(usage, "output_tokens")),
            raw=body,
        )

    def _parse_openai(
        self,
        body: Mapping[str, Any],
        questions: Mapping[str, DecisionQuestion],
        requested_model: str,
    ) -> DecisionResponse:
        answers = body.get("answers")
        if not isinstance(answers, list):
            raise ProviderResponseError(f"{self._name} response is missing 'answers'")
        by_name: dict[str, Mapping[str, Any]] = {}
        for raw_answer in answers:
            if not isinstance(raw_answer, Mapping):
                continue
            name = raw_answer.get("name")
            if isinstance(name, str):
                by_name[name] = raw_answer
        parsed: dict[str, DecisionAnswer] = {}
        for key, question in questions.items():
            raw = by_name.get(key)
            if raw is None:
                raise ProviderResponseError(
                    f"{self._name} response is missing an answer for question {key!r}"
                )
            parsed[key] = _openai_answer(question.type, raw)
        usage = body.get("usage")
        details = _field(usage, "input_tokens_details")
        cached = _int_or_none(_field(details, "cached_tokens"))
        if cached is None:
            cached = _int_or_none(_field(usage, "cached_input_tokens"))
        echoed = body.get("model")
        model = echoed if isinstance(echoed, str) and echoed != "" else requested_model
        return DecisionResponse(
            model=model,
            answers=parsed,
            input_tokens=_int_or_none(_field(usage, "input_tokens")),
            output_tokens=_int_or_none(_field(usage, "output_tokens")),
            raw=body,
            cached_input_tokens=cached,
        )

    def _parse_gemini(
        self,
        body: Mapping[str, Any],
        questions: Mapping[str, DecisionQuestion],
        requested_model: str,
    ) -> DecisionResponse:
        answers = body.get("answers")
        if not isinstance(answers, Mapping):
            raise ProviderResponseError(f"{self._name} response is missing 'answers'")
        parsed: dict[str, DecisionAnswer] = {}
        for key, question in questions.items():
            raw = answers.get(key)
            if not isinstance(raw, Mapping):
                raise ProviderResponseError(
                    f"{self._name} response is missing an answer for question {key!r}"
                )
            parsed[key] = _gemini_answer(question.type, raw)
        usage = body.get("usage")
        input_tokens = _int_or_none(_field(usage, "total_input_tokens"))
        if input_tokens is None:
            input_tokens = _int_or_none(_field(usage, "input_tokens"))
        output_tokens = _int_or_none(_field(usage, "total_output_tokens"))
        if output_tokens is None:
            output_tokens = _int_or_none(_field(usage, "output_tokens"))
        echoed = body.get("model")
        model = echoed if isinstance(echoed, str) and echoed != "" else requested_model
        return DecisionResponse(
            model=model,
            answers=parsed,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            raw=body,
        )


def decision_client_for(provider: str = "typesafe") -> DecisionClient:
    """Build a lazily-usable client for a decision definition's provider."""
    return DecisionClient(provider=_resolve_provider(provider))


def _openai_input(state: str | Mapping[str, Any] | Sequence[Any]) -> Any:
    if isinstance(state, str):
        return state
    if isinstance(state, Mapping):
        data: Any = dict(state)
    elif isinstance(state, Sequence):
        data = list(state)
    else:
        data = state
    if isinstance(data, (dict, list)):
        return [{"role": "user", "content": [{"type": "input_json", "data": data}]}]
    text = json.dumps(data, ensure_ascii=False, separators=(",", ":"), default=str)
    return [{"role": "user", "content": [{"type": "input_text", "text": text}]}]


def _gemini_input(state: str | Mapping[str, Any] | Sequence[Any]) -> Any:
    if isinstance(state, str):
        return state
    text = json.dumps(state, ensure_ascii=False, separators=(",", ":"), default=str)
    return [{"type": "text", "text": text}]


def _openai_question(key: str, question: DecisionQuestion) -> dict[str, Any]:
    if question.type == "noul":
        return {
            "type": "predicate",
            "name": key,
            "instructions": question.instructions,
        }
    criteria = question.criteria or ()
    if question.type == "choice":
        descriptions = dict(question.descriptions or {})
        return {
            "type": "choice",
            "name": key,
            "instructions": question.instructions,
            "choices": [
                {"value": label, "description": descriptions.get(label) or label}
                for label in criteria
            ],
        }
    return {
        "type": "score",
        "name": key,
        "instructions": question.instructions,
        "levels": [{"label": label, "description": label} for label in criteria],
    }


def _gemini_question(question: DecisionQuestion) -> dict[str, Any]:
    if question.type == "noul":
        return {"type": "noul", "instructions": question.instructions}
    criteria = question.criteria or ()
    if question.type == "choice":
        descriptions = dict(question.descriptions or {})
        labels = sorted(criteria, key=lambda label: label.encode("utf-8"))
        return {
            "type": "choice",
            "instructions": question.instructions,
            "criteria": {label: descriptions.get(label) or label for label in labels},
        }
    return {
        "type": "score",
        "instructions": question.instructions,
        "criteria": list(criteria),
    }


def _field(value: Any, key: str) -> Any:
    return value.get(key) if isinstance(value, Mapping) else None


def _int_or_none(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _float_or_none(value: Any) -> float | None:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _probability_map(value: Any) -> Mapping[str, float] | None:
    if not isinstance(value, Mapping):
        return None
    mapped: dict[str, float] = {}
    for key, raw in value.items():
        probability = _float_or_none(raw)
        if probability is not None:
            mapped[str(key)] = probability
    return mapped


def _answer(kind: QuestionType, raw: Mapping[str, Any]) -> DecisionAnswer:
    """Map one Jev answer, refusing a shape the question type cannot produce."""
    if kind == "noul":
        noul = _float_or_none(raw.get("noul"))
        if noul is None:
            raise ProviderResponseError("a noul answer must carry 'noul'")
        if "confidence" in raw:
            raise ProviderResponseError("a noul answer must not carry 'confidence'")
        return DecisionAnswer(type=kind, noul=noul, raw=raw)

    confidence = _float_or_none(raw.get("confidence"))
    if confidence is None:
        raise ProviderResponseError(f"a {kind} answer must carry 'confidence'")
    mapped = _probability_map(raw.get("probabilities"))
    if kind == "choice":
        choice = raw.get("choice")
        if not isinstance(choice, str):
            raise ProviderResponseError("a choice answer must carry 'choice'")
        return DecisionAnswer(
            type=kind,
            choice=choice,
            confidence=confidence,
            probabilities=mapped,
            raw=raw,
        )
    score = _float_or_none(raw.get("score"))
    if score is None:
        raise ProviderResponseError("a score answer must carry 'score'")
    legend = raw.get("legend")
    return DecisionAnswer(
        type=kind,
        score=score,
        confidence=confidence,
        probabilities=mapped,
        legend=legend if isinstance(legend, str) else None,
        raw=raw,
    )


def _openai_answer(kind: QuestionType, raw: Mapping[str, Any]) -> DecisionAnswer:
    """Map one OpenAI Decisions answer into the runtime's typed shape."""
    raw_type = raw.get("type")
    if raw_type == "refusal":
        detail = raw.get("refusal")
        suffix = f": {detail}" if isinstance(detail, str) and detail else ""
        raise ProviderResponseError(f"OpenAI Decisions refused the question{suffix}")
    expected = "predicate" if kind == "noul" else kind
    if isinstance(raw_type, str) and raw_type != expected:
        raise ProviderResponseError(
            f"a {kind} answer must have type {expected!r}, got {raw_type!r}"
        )
    if kind == "noul":
        probability = _float_or_none(raw.get("probability"))
        if probability is None:
            raise ProviderResponseError("a predicate answer must carry 'probability'")
        return DecisionAnswer(type="noul", noul=probability, raw=raw)

    confidence = _float_or_none(raw.get("confidence"))
    if confidence is None:
        raise ProviderResponseError(f"a {kind} answer must carry 'confidence'")
    raw_probabilities = raw.get("probabilities")
    mapped: dict[str, float] | None = None
    legend: dict[str, str] | None = None
    if isinstance(raw_probabilities, list):
        mapped = {}
        legend_entries: dict[str, str] = {}
        for entry in raw_probabilities:
            if not isinstance(entry, Mapping):
                continue
            value = entry.get("value")
            probability = _float_or_none(entry.get("probability"))
            if value is None or probability is None:
                continue
            mapped[str(value)] = probability
            label = entry.get("label")
            if isinstance(label, str):
                legend_entries[str(value)] = label
        if legend_entries:
            legend = legend_entries
    if kind == "choice":
        choice = raw.get("choice")
        if not isinstance(choice, str):
            raise ProviderResponseError("a choice answer must carry 'choice'")
        return DecisionAnswer(
            type=kind,
            choice=choice,
            confidence=confidence,
            probabilities=mapped,
            raw=raw,
        )
    score = _float_or_none(raw.get("score"))
    if score is None:
        raise ProviderResponseError("a score answer must carry 'score'")
    return DecisionAnswer(
        type=kind,
        score=score,
        confidence=confidence,
        probabilities=mapped,
        legend=legend,
        raw=raw,
    )


def _gemini_answer(kind: QuestionType, raw: Mapping[str, Any]) -> DecisionAnswer:
    """Map one Gemini Decisions answer into the runtime's typed shape."""
    raw_type = raw.get("type")
    if isinstance(raw_type, str) and raw_type != kind:
        raise ProviderResponseError(f"a {kind} answer must have type {kind!r}, got {raw_type!r}")
    if kind == "noul":
        noul = _float_or_none(raw.get("noul"))
        if noul is None:
            raise ProviderResponseError("a noul answer must carry 'noul'")
        return DecisionAnswer(
            type="noul",
            noul=noul,
            confidence=_float_or_none(raw.get("confidence")),
            raw=raw,
        )

    confidence = _float_or_none(raw.get("confidence"))
    if confidence is None:
        raise ProviderResponseError(f"a {kind} answer must carry 'confidence'")
    mapped = _probability_map(raw.get("probabilities"))
    if kind == "choice":
        choice = raw.get("choice")
        if not isinstance(choice, str):
            raise ProviderResponseError("a choice answer must carry 'choice'")
        return DecisionAnswer(
            type=kind,
            choice=choice,
            confidence=confidence,
            probabilities=mapped,
            raw=raw,
        )
    score = _float_or_none(raw.get("score"))
    if score is None:
        raise ProviderResponseError("a score answer must carry 'score'")
    raw_legend = raw.get("legend")
    legend = (
        {str(key): str(value) for key, value in raw_legend.items()}
        if isinstance(raw_legend, Mapping)
        else None
    )
    return DecisionAnswer(
        type=kind,
        score=score,
        confidence=confidence,
        probabilities=mapped,
        legend=legend,
        raw=raw,
    )
