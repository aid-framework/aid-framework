/**
 * The decision clients: TypeSafe AI (Jev), OpenAI Decisions and Gemini Decisions.
 *
 * A decision vendor is not a chat provider: it takes a state and typed questions
 * and returns typed answers. None of these APIs has a `/chat/completions` surface,
 * free-text output or tool calls, so they are deliberately not members of
 * `providers/`. Putting one there would let a pipeline select it as the model that
 * writes an answer, which it cannot do.
 *
 * The three primitives map to the places a pipeline already needs a judgment:
 *
 * `choice`
 *     one label out of a list -- routing, classification.
 * `score`
 *     a position on an ordered rubric -- eval scoring.
 * `noul`
 *     a probability in `[0, 1]` -- a cheap pre-filter.
 *
 * Two facts drive the shape of this module:
 *
 * **A `noul` answer does not portably carry `confidence`.** `choice` and `score`
 * answers do on every provider; Jev carries no confidence on `noul` while Gemini
 * does. A caller that branches on confidence therefore refuses a `noul` decision
 * rather than defaulting a missing value to zero, which would silently disable the
 * branch.
 *
 * **A moving model alias cannot be used where a result must be reproducible.**
 * `jev-latest` is legal for interactive routing and refused when
 * `reproducible: true`, which is what the eval harness passes.
 */

import { ConfigurationError, ProviderError, ProviderResponseError } from './errors.js';
import { stripTrailingSlashes } from './internal/text.js';
import { ATTRIBUTES, recordCost, recordUsage, withLlmSpan } from './tracing.js';

export const DEFAULT_TYPESAFE_BASE_URL = 'https://api.typesafe.ai';
export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';

/**
 * The first-party SDK reads `TYPESAFE_API_KEY`; Vercel's provider reads
 * `TYPESAFE_AI_API_KEY`. Accept both, first-party name first.
 */
export const TYPESAFE_API_KEY_ENVS = ['TYPESAFE_API_KEY', 'TYPESAFE_AI_API_KEY'] as const;
export const OPENAI_API_KEY_ENV = 'OPENAI_API_KEY';
export const GEMINI_API_KEY_ENV = 'GEMINI_API_KEY';

export const TYPESAFE_BASE_URL_ENV = 'TYPESAFE_BASE_URL';
export const OPENAI_BASE_URL_ENV = 'OPENAI_BASE_URL';
export const GEMINI_BASE_URL_ENV = 'GEMINI_BASE_URL';

/**
 * Aliases that move to a new model version. Legal interactively, refused under
 * `reproducible: true`.
 */
export const JEV_MOVING_ALIASES: ReadonlySet<string> = new Set(['jev-latest', 'jev-preview']);

/** Jev bills input at $0.042 per million and returns free output tokens. */
export const JEV_INPUT_USD_PER_MTOK = 0.042;

/** OpenAI Decisions bills uncached input at $0.10, cached input at $0.01 per million. */
export const OPENAI_DECISION_INPUT_USD_PER_MTOK = 0.1;
export const OPENAI_DECISION_CACHED_INPUT_USD_PER_MTOK = 0.01;

/** Gemini Decisions bills input at $0.10 per million and returns zero output tokens. */
export const GEMINI_DECISION_INPUT_USD_PER_MTOK = 0.1;

export type DecisionProvider = 'typesafe' | 'openai' | 'gemini';
export type DecisionQuestionType = 'choice' | 'score' | 'noul';

const DECISION_PROVIDERS: ReadonlySet<string> = new Set(['typesafe', 'openai', 'gemini']);
const QUESTION_TYPES: ReadonlySet<string> = new Set(['choice', 'score', 'noul']);

const API_KEY_ENVS: Readonly<Record<DecisionProvider, readonly string[]>> = {
  typesafe: TYPESAFE_API_KEY_ENVS,
  openai: [OPENAI_API_KEY_ENV],
  gemini: [GEMINI_API_KEY_ENV],
};

const BASE_URLS: Readonly<Record<DecisionProvider, readonly [string, string]>> = {
  typesafe: [DEFAULT_TYPESAFE_BASE_URL, TYPESAFE_BASE_URL_ENV],
  openai: [DEFAULT_OPENAI_BASE_URL, OPENAI_BASE_URL_ENV],
  gemini: [DEFAULT_GEMINI_BASE_URL, GEMINI_BASE_URL_ENV],
};

const ENDPOINTS: Readonly<Record<DecisionProvider, string>> = {
  typesafe: '/v1/systemone',
  openai: '/decisions',
  gemini: '/v1beta/decisions',
};

const MOVING_ALIASES: Readonly<Record<DecisionProvider, ReadonlySet<string>>> = {
  typesafe: JEV_MOVING_ALIASES,
  openai: new Set(),
  gemini: new Set(),
};

/** Retryable statuses by provider; Jev names 429/529, OpenAI and Gemini the rest. */
const RETRYABLE_STATUSES: Readonly<Record<DecisionProvider, ReadonlySet<number>>> = {
  typesafe: new Set([429, 529]),
  openai: new Set([408, 409, 429, 500, 502, 503, 504]),
  gemini: new Set([408, 409, 429, 500, 502, 503, 504]),
};

const GEMINI_QUESTION_KEY = /^[A-Za-z0-9_-]{1,64}$/;

function resolveProvider(provider: string): DecisionProvider {
  if (DECISION_PROVIDERS.has(provider)) return provider as DecisionProvider;
  throw new ConfigurationError(
    `unknown decision provider ${JSON.stringify(provider)}; expected one of ` +
      [...DECISION_PROVIDERS].sort().join(', '),
  );
}

/** A response body as much as this client needs to read it. */
export interface DecisionHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: { get(name: string): string | null } | undefined;
  text(): Promise<string>;
}

/** The narrow fetch seam this client needs; tests supply their own. */
export type DecisionFetchLike = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
    readonly signal?: AbortSignal;
  },
) => Promise<DecisionHttpResponse>;

export interface DecisionClientOptions {
  readonly provider?: DecisionProvider;
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly name?: string;
  readonly timeoutSeconds?: number;
  readonly maxAttempts?: number;
  readonly backoffSeconds?: number;
  /** Supplied by tests, or to share a connection pool. */
  readonly fetchImpl?: DecisionFetchLike;
}

export interface DecisionQuestionOptions {
  readonly type: DecisionQuestionType;
  readonly instructions: string;
  readonly criteria?: readonly string[];
  /** Choice label -> vendor-facing description. */
  readonly descriptions?: Readonly<Record<string, string>>;
}

/**
 * Return the first configured key for `provider`, or `undefined`.
 *
 * An empty string counts as unset, so a workflow that exports a missing secret
 * does not authenticate with `""`.
 */
export function decisionKey(
  env: Readonly<Record<string, string | undefined>> = process.env,
  provider: DecisionProvider = 'typesafe',
): string | undefined {
  const resolved = resolveProvider(provider);
  for (const name of API_KEY_ENVS[resolved]) {
    const value = env[name];
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

/** Whether `model` is pinned to one version rather than a moving alias. */
export function isReproducibleModel(
  model: string,
  provider: DecisionProvider = 'typesafe',
): boolean {
  const resolved = resolveProvider(provider);
  return !MOVING_ALIASES[resolved].has(model);
}

/**
 * Price one decision call from its input tokens.
 *
 * Output tokens are free on all three providers, so they are deliberately not part
 * of the arithmetic. `undefined` means the vendor reported no usage;
 * `DecisionClient.decide` then records no cost at all, so the call stays unknown
 * rather than free.
 */
export function decisionCostUsd(
  inputTokens?: number,
  provider: DecisionProvider = 'typesafe',
  cachedInputTokens?: number,
): number {
  const resolved = resolveProvider(provider);
  if (inputTokens === undefined) return 0;
  if (resolved === 'openai') {
    const cached = Math.max(0, Math.min(inputTokens, cachedInputTokens ?? 0));
    const uncached = Math.max(0, inputTokens - cached);
    return (
      (uncached / 1_000_000) * OPENAI_DECISION_INPUT_USD_PER_MTOK +
      (cached / 1_000_000) * OPENAI_DECISION_CACHED_INPUT_USD_PER_MTOK
    );
  }
  if (resolved === 'gemini') {
    return (inputTokens / 1_000_000) * GEMINI_DECISION_INPUT_USD_PER_MTOK;
  }
  return (inputTokens / 1_000_000) * JEV_INPUT_USD_PER_MTOK;
}

/**
 * One typed question.
 *
 * `criteria` is required by `choice` and `score` and forbidden by `noul`,
 * because a probability has nothing to choose between. `score` criteria are
 * ordered: the position is the score. `descriptions` maps a choice label to the
 * vendor-facing description.
 */
export class DecisionQuestion {
  readonly type: DecisionQuestionType;
  readonly instructions: string;
  readonly criteria: readonly string[] | undefined;
  readonly descriptions: Readonly<Record<string, string>> | undefined;

  constructor(options: DecisionQuestionOptions) {
    const { type, instructions } = options;
    const criteria = options.criteria;
    const descriptions = options.descriptions;
    if (!QUESTION_TYPES.has(type)) {
      throw new ConfigurationError(
        `unknown decision question type ${JSON.stringify(type)}; expected one of ` +
          [...QUESTION_TYPES].sort().join(', '),
      );
    }
    if (instructions.trim() === '') {
      throw new ConfigurationError('a decision question needs instructions');
    }
    if (type === 'noul') {
      if (criteria !== undefined) {
        throw new ConfigurationError('a noul question takes no criteria');
      }
      if (descriptions !== undefined) {
        throw new ConfigurationError('descriptions are only supported for a choice question');
      }
      this.type = type;
      this.instructions = instructions;
      this.criteria = undefined;
      this.descriptions = undefined;
      return;
    }
    if (criteria === undefined || criteria.length === 0) {
      throw new ConfigurationError(`a ${type} question needs at least one criterion`);
    }
    if (type === 'score' && (criteria.length < 2 || criteria.length > 10)) {
      throw new ConfigurationError(
        `a score question needs between 2 and 10 ordered criteria; got ${criteria.length}`,
      );
    }
    if (type === 'choice' && criteria.length > 255) {
      throw new ConfigurationError('a choice question takes at most 255 criteria');
    }
    if (descriptions !== undefined) {
      if (type !== 'choice') {
        throw new ConfigurationError('descriptions are only supported for a choice question');
      }
      const unknown = Object.keys(descriptions).filter((label) => !criteria.includes(label));
      if (unknown.length > 0) {
        throw new ConfigurationError(
          `descriptions name unknown criteria: ${unknown.sort().join(', ')}`,
        );
      }
    }
    this.type = type;
    this.instructions = instructions;
    this.criteria = [...criteria];
    this.descriptions = descriptions === undefined ? undefined : { ...descriptions };
  }

  asPayload(): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      type: this.type,
      instructions: this.instructions,
    };
    if (this.criteria !== undefined) payload.criteria = [...this.criteria];
    return payload;
  }
}

/** One typed answer, with every field the question type can produce. */
export interface DecisionAnswer {
  readonly type: DecisionQuestionType;
  readonly choice?: string;
  readonly score?: number;
  readonly noul?: number;
  readonly confidence?: number;
  readonly probabilities?: Readonly<Record<string, number>>;
  readonly legend?: string | Readonly<Record<string, string>>;
  readonly raw?: Readonly<Record<string, unknown>>;
}

/**
 * `model` is echoed by the vendor where it supports that, so a trace records the
 * version that actually answered -- the only way to explain a score that moved.
 * Gemini Decisions does not echo a model id, so the requested pinned id is used.
 */
export interface DecisionResponse {
  readonly model: string;
  readonly answers: Readonly<Record<string, DecisionAnswer>>;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly raw?: Readonly<Record<string, unknown>>;
}

export interface DecideOptions {
  readonly model: string;
  readonly state: unknown;
  readonly questions: Readonly<Record<string, DecisionQuestion>>;
  /**
   * Refuse a moving alias. Two runs of an eval would otherwise score two
   * different models under one name.
   */
  readonly reproducible?: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function delay(seconds: number): Promise<void> {
  if (seconds <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, seconds * 1000);
  });
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function intOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

function probabilityMap(value: unknown): Readonly<Record<string, number>> | undefined {
  if (!isObject(value)) return undefined;
  const mapped: Record<string, number> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'number' && Number.isFinite(entry)) mapped[key] = entry;
  }
  return mapped;
}

function openaiInput(state: unknown): unknown {
  if (typeof state === 'string') return state;
  if (isObject(state) || Array.isArray(state)) {
    return [{ role: 'user', content: [{ type: 'input_json', data: state }] }];
  }
  const text = JSON.stringify(state) ?? String(state);
  return [{ role: 'user', content: [{ type: 'input_text', text }] }];
}

function geminiInput(state: unknown): unknown {
  if (typeof state === 'string') return state;
  const text = JSON.stringify(state) ?? String(state);
  return [{ type: 'text', text }];
}

function openaiQuestion(key: string, question: DecisionQuestion): Record<string, unknown> {
  if (question.type === 'noul') {
    return { type: 'predicate', name: key, instructions: question.instructions };
  }
  const criteria = question.criteria ?? [];
  const descriptions = question.descriptions ?? {};
  if (question.type === 'choice') {
    return {
      type: 'choice',
      name: key,
      instructions: question.instructions,
      choices: criteria.map((label) => ({
        value: label,
        description: descriptions[label] || label,
      })),
    };
  }
  return {
    type: 'score',
    name: key,
    instructions: question.instructions,
    levels: criteria.map((label) => ({ label, description: label })),
  };
}

function geminiQuestion(question: DecisionQuestion): Record<string, unknown> {
  if (question.type === 'noul') {
    return { type: 'noul', instructions: question.instructions };
  }
  const criteria = question.criteria ?? [];
  if (question.type === 'choice') {
    const descriptions = question.descriptions ?? {};
    const choices: Record<string, string> = {};
    for (const label of [...criteria].sort()) {
      choices[label] = descriptions[label] || label;
    }
    return { type: 'choice', instructions: question.instructions, criteria: choices };
  }
  return { type: 'score', instructions: question.instructions, criteria: [...criteria] };
}

/** Calls a decision provider and maps the reply to typed answers. */
export class DecisionClient {
  private readonly _provider: DecisionProvider;
  private readonly _name: string;
  private readonly _baseUrl: string;
  private readonly _apiKey: string;
  private readonly _timeoutSeconds: number;
  private readonly _maxAttempts: number;
  private readonly _backoffSeconds: number;
  private readonly _fetch: DecisionFetchLike;

  constructor(options: DecisionClientOptions = {}) {
    const provider = resolveProvider(options.provider ?? 'typesafe');
    const resolvedKey = options.apiKey ?? decisionKey(process.env, provider);
    if (resolvedKey === undefined || resolvedKey === '') {
      if (provider === 'typesafe') {
        throw new ConfigurationError(
          'TypeSafe AI needs an API key; set TYPESAFE_API_KEY (or TYPESAFE_AI_API_KEY)',
        );
      }
      if (provider === 'openai') {
        throw new ConfigurationError('OpenAI Decisions needs an API key; set OPENAI_API_KEY');
      }
      throw new ConfigurationError('Gemini Decisions needs an API key; set GEMINI_API_KEY');
    }
    const [defaultBase, baseEnv] = BASE_URLS[provider];
    const resolvedBase = options.baseUrl ?? process.env[baseEnv] ?? defaultBase;
    if (!/^https?:\/\/[^/]/i.test(resolvedBase)) {
      throw new ConfigurationError(
        `base_url must be an absolute http(s) URL, got ${JSON.stringify(resolvedBase)}`,
      );
    }
    const maxAttempts = options.maxAttempts ?? 3;
    if (maxAttempts < 1) throw new ConfigurationError('max_attempts must be at least 1');
    this._provider = provider;
    this._name = options.name ?? provider;
    this._baseUrl = stripTrailingSlashes(resolvedBase);
    this._apiKey = resolvedKey;
    this._timeoutSeconds = options.timeoutSeconds ?? 60;
    this._maxAttempts = maxAttempts;
    this._backoffSeconds = options.backoffSeconds ?? 0.5;
    this._fetch = options.fetchImpl ?? (globalThis.fetch as unknown as DecisionFetchLike);
  }

  get name(): string {
    return this._name;
  }

  get provider(): DecisionProvider {
    return this._provider;
  }

  async decide(options: DecideOptions): Promise<DecisionResponse> {
    const { model, state, questions } = options;
    const questionEntries = Object.entries(questions);
    if (questionEntries.length === 0) {
      throw new ConfigurationError('a decision needs at least one question');
    }
    if (this._provider === 'openai' && questionEntries.length > 400) {
      throw new ConfigurationError('OpenAI Decisions accepts at most 400 questions per call');
    }
    if (this._provider === 'gemini') {
      if (questionEntries.length > 1000) {
        throw new ConfigurationError('Gemini Decisions accepts at most 1000 questions per call');
      }
      for (const [key] of questionEntries) {
        if (!GEMINI_QUESTION_KEY.test(key)) {
          throw new ConfigurationError(
            'a Gemini Decisions question key must match [A-Za-z0-9_-]{1,64}; ' +
              `got ${JSON.stringify(key)}`,
          );
        }
      }
    }
    if (options.reproducible === true && !isReproducibleModel(model, this._provider)) {
      const hint =
        this._provider === 'typesafe'
          ? "pin a version such as 'jev-1.14.0'"
          : 'pin a versioned model id';
      throw new ConfigurationError(
        `${JSON.stringify(model)} is a moving alias and cannot be used where the result ` +
          `must be reproducible; ${hint}`,
      );
    }
    const payload: Record<string, unknown> =
      this._provider === 'typesafe'
        ? {
            model,
            state,
            questions: Object.fromEntries(
              questionEntries.map(([key, question]) => [key, question.asPayload()]),
            ),
          }
        : this._provider === 'openai'
          ? {
              model,
              input: openaiInput(state),
              questions: questionEntries.map(([key, question]) => openaiQuestion(key, question)),
            }
          : {
              model,
              input: geminiInput(state),
              questions: Object.fromEntries(
                questionEntries.map(([key, question]) => [key, geminiQuestion(question)]),
              ),
            };
    // A decision is billed like any other model call, so it gets the same span:
    // `aid cost` and the eval budget read `aid.cost.usd` off it.
    return withLlmSpan({ operation: 'decision', model, system: this._name }, async (handle) => {
      const body = await this.post(payload);
      const response = this.parse(body, questions, model);
      if (response.inputTokens !== undefined) {
        recordUsage(handle.span, response.inputTokens, response.outputTokens ?? 0);
        recordCost(
          handle.span,
          decisionCostUsd(response.inputTokens, this._provider, response.cachedInputTokens),
        );
      }
      handle.span.setAttribute(ATTRIBUTES.responseModel, response.model);
      return response;
    });
  }

  async close(): Promise<void> {
    // There is no connection pool to release; nothing to do, and calling twice is safe.
  }

  private headers(): Record<string, string> {
    if (this._provider === 'gemini') {
      return {
        'x-goog-api-key': this._apiKey,
        'content-type': 'application/json',
        accept: 'application/json',
      };
    }
    return {
      authorization: `Bearer ${this._apiKey}`,
      'content-type': 'application/json',
      accept: 'application/json',
    };
  }

  private async post(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const url = `${this._baseUrl}${ENDPOINTS[this._provider]}`;
    const retryable = RETRYABLE_STATUSES[this._provider];
    let last = 'no attempt was made';
    for (let attempt = 1; attempt <= this._maxAttempts; attempt += 1) {
      try {
        const response = await this._fetch(url, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(this._timeoutSeconds * 1000),
        });
        const text = await response.text();
        if (retryable.has(response.status) && attempt < this._maxAttempts) {
          await delay(this.retryDelay(response, attempt));
          continue;
        }
        if (response.status >= 400) {
          throw new ProviderError(
            `${this._name} returned ${response.status}: ${text.slice(0, 500)}`,
          );
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(text) as unknown;
        } catch {
          throw new ProviderResponseError(`${this._name} returned non-JSON`);
        }
        if (!isObject(parsed)) {
          throw new ProviderResponseError(`${this._name} returned a non-object body`);
        }
        return parsed;
      } catch (error) {
        if (error instanceof ProviderError || error instanceof ProviderResponseError) throw error;
        last = `${this._name} request failed: ${
          error instanceof Error ? error.message : String(error)
        }`;
        if (attempt >= this._maxAttempts) throw new ProviderError(last);
        await delay(this._backoffSeconds * attempt);
      }
    }
    throw new ProviderError(`${this._name} failed after ${this._maxAttempts} attempt(s): ${last}`);
  }

  private retryDelay(response: DecisionHttpResponse, attempt: number): number {
    const raw = response.headers?.get('retry-after');
    if (raw !== undefined && raw !== null) {
      const seconds = Number(raw);
      if (Number.isFinite(seconds)) return Math.max(0, seconds);
    }
    return this._backoffSeconds * attempt;
  }

  private parse(
    body: Record<string, unknown>,
    questions: Readonly<Record<string, DecisionQuestion>>,
    requestedModel: string,
  ): DecisionResponse {
    if (this._provider === 'openai') return this.parseOpenai(body, questions, requestedModel);
    if (this._provider === 'gemini') return this.parseGemini(body, questions, requestedModel);
    return this.parseTypesafe(body, questions);
  }

  private parseTypesafe(
    body: Record<string, unknown>,
    questions: Readonly<Record<string, DecisionQuestion>>,
  ): DecisionResponse {
    const model = body.model;
    const answers = body.answers;
    if (typeof model !== 'string' || !isObject(answers)) {
      throw new ProviderResponseError(`${this._name} response is missing 'model' or 'answers'`);
    }
    const parsed: Record<string, DecisionAnswer> = {};
    for (const [key, question] of Object.entries(questions)) {
      const raw = answers[key];
      if (!isObject(raw)) {
        throw new ProviderResponseError(
          `${this._name} response is missing an answer for question ${JSON.stringify(key)}`,
        );
      }
      parsed[key] = this.answer(question.type, raw);
    }
    const usage = isObject(body.usage) ? body.usage : undefined;
    return {
      model,
      answers: parsed,
      inputTokens: intOrUndefined(usage?.input_tokens),
      outputTokens: intOrUndefined(usage?.output_tokens),
      raw: body,
    };
  }

  private parseOpenai(
    body: Record<string, unknown>,
    questions: Readonly<Record<string, DecisionQuestion>>,
    requestedModel: string,
  ): DecisionResponse {
    const answers = body.answers;
    if (!Array.isArray(answers)) {
      throw new ProviderResponseError(`${this._name} response is missing 'answers'`);
    }
    const byName = new Map<string, Record<string, unknown>>();
    for (const entry of answers) {
      if (!isObject(entry)) continue;
      const name = entry.name;
      if (typeof name === 'string') byName.set(name, entry);
    }
    const parsed: Record<string, DecisionAnswer> = {};
    for (const [key, question] of Object.entries(questions)) {
      const raw = byName.get(key);
      if (raw === undefined) {
        throw new ProviderResponseError(
          `${this._name} response is missing an answer for question ${JSON.stringify(key)}`,
        );
      }
      parsed[key] = this.openaiAnswer(question.type, raw);
    }
    const usage = isObject(body.usage) ? body.usage : undefined;
    const details = isObject(usage?.input_tokens_details) ? usage.input_tokens_details : undefined;
    const cached =
      intOrUndefined(details?.cached_tokens) ?? intOrUndefined(usage?.cached_input_tokens);
    const echoed = body.model;
    return {
      model: typeof echoed === 'string' && echoed !== '' ? echoed : requestedModel,
      answers: parsed,
      inputTokens: intOrUndefined(usage?.input_tokens),
      outputTokens: intOrUndefined(usage?.output_tokens),
      cachedInputTokens: cached,
      raw: body,
    };
  }

  private parseGemini(
    body: Record<string, unknown>,
    questions: Readonly<Record<string, DecisionQuestion>>,
    requestedModel: string,
  ): DecisionResponse {
    const answers = body.answers;
    if (!isObject(answers)) {
      throw new ProviderResponseError(`${this._name} response is missing 'answers'`);
    }
    const parsed: Record<string, DecisionAnswer> = {};
    for (const [key, question] of Object.entries(questions)) {
      const raw = answers[key];
      if (!isObject(raw)) {
        throw new ProviderResponseError(
          `${this._name} response is missing an answer for question ${JSON.stringify(key)}`,
        );
      }
      parsed[key] = this.geminiAnswer(question.type, raw);
    }
    const usage = isObject(body.usage) ? body.usage : undefined;
    const echoed = body.model;
    return {
      model: typeof echoed === 'string' && echoed !== '' ? echoed : requestedModel,
      answers: parsed,
      inputTokens: intOrUndefined(usage?.total_input_tokens) ?? intOrUndefined(usage?.input_tokens),
      outputTokens:
        intOrUndefined(usage?.total_output_tokens) ?? intOrUndefined(usage?.output_tokens),
      raw: body,
    };
  }

  /**
   * Map one Jev answer, refusing a shape the question type cannot produce.
   *
   * The confidence rule is the important one: a `noul` answer has no
   * `confidence` field, so inventing one here would make a guardrail that
   * branches on confidence look satisfiable when it never is.
   */
  private answer(type: DecisionQuestionType, raw: Record<string, unknown>): DecisionAnswer {
    if (type === 'noul') {
      const noul = numberOrUndefined(raw.noul);
      if (noul === undefined) {
        throw new ProviderResponseError("a noul answer must carry 'noul'");
      }
      if (Object.hasOwn(raw, 'confidence')) {
        throw new ProviderResponseError("a noul answer must not carry 'confidence'");
      }
      return { type, noul, raw };
    }

    const confidence = numberOrUndefined(raw.confidence);
    if (confidence === undefined) {
      throw new ProviderResponseError(`a ${type} answer must carry 'confidence'`);
    }
    const probabilities = probabilityMap(raw.probabilities);
    if (type === 'choice') {
      const choice = raw.choice;
      if (typeof choice !== 'string') {
        throw new ProviderResponseError("a choice answer must carry 'choice'");
      }
      return { type, choice, confidence, probabilities, raw };
    }
    const score = numberOrUndefined(raw.score);
    if (score === undefined) {
      throw new ProviderResponseError("a score answer must carry 'score'");
    }
    const legend = typeof raw.legend === 'string' ? raw.legend : undefined;
    return { type, score, confidence, probabilities, legend, raw };
  }

  private openaiAnswer(type: DecisionQuestionType, raw: Record<string, unknown>): DecisionAnswer {
    if (raw.type === 'refusal') {
      const detail = typeof raw.refusal === 'string' && raw.refusal ? `: ${raw.refusal}` : '';
      throw new ProviderResponseError(`OpenAI Decisions refused the question${detail}`);
    }
    const expected = type === 'noul' ? 'predicate' : type;
    if (typeof raw.type === 'string' && raw.type !== expected) {
      throw new ProviderResponseError(
        `a ${type} answer must have type ${JSON.stringify(expected)}, got ${JSON.stringify(raw.type)}`,
      );
    }
    if (type === 'noul') {
      const probability = numberOrUndefined(raw.probability);
      if (probability === undefined) {
        throw new ProviderResponseError("a predicate answer must carry 'probability'");
      }
      return { type: 'noul', noul: probability, raw };
    }
    const confidence = numberOrUndefined(raw.confidence);
    if (confidence === undefined) {
      throw new ProviderResponseError(`a ${type} answer must carry 'confidence'`);
    }
    let probabilities: Record<string, number> | undefined;
    let legend: Record<string, string> | undefined;
    if (Array.isArray(raw.probabilities)) {
      probabilities = {};
      const legendEntries: Record<string, string> = {};
      for (const entry of raw.probabilities) {
        if (!isObject(entry)) continue;
        const value = entry.value;
        const probability = numberOrUndefined(entry.probability);
        if (value === undefined || value === null || probability === undefined) continue;
        probabilities[String(value)] = probability;
        if (typeof entry.label === 'string') legendEntries[String(value)] = entry.label;
      }
      if (Object.keys(legendEntries).length > 0) legend = legendEntries;
    }
    if (type === 'choice') {
      const choice = raw.choice;
      if (typeof choice !== 'string') {
        throw new ProviderResponseError("a choice answer must carry 'choice'");
      }
      return { type, choice, confidence, probabilities, raw };
    }
    const score = numberOrUndefined(raw.score);
    if (score === undefined) {
      throw new ProviderResponseError("a score answer must carry 'score'");
    }
    return { type, score, confidence, probabilities, legend, raw };
  }

  private geminiAnswer(type: DecisionQuestionType, raw: Record<string, unknown>): DecisionAnswer {
    if (typeof raw.type === 'string' && raw.type !== type) {
      throw new ProviderResponseError(
        `a ${type} answer must have type ${JSON.stringify(type)}, got ${JSON.stringify(raw.type)}`,
      );
    }
    if (type === 'noul') {
      const noul = numberOrUndefined(raw.noul);
      if (noul === undefined) {
        throw new ProviderResponseError("a noul answer must carry 'noul'");
      }
      return {
        type: 'noul',
        noul,
        confidence: numberOrUndefined(raw.confidence),
        raw,
      };
    }
    const confidence = numberOrUndefined(raw.confidence);
    if (confidence === undefined) {
      throw new ProviderResponseError(`a ${type} answer must carry 'confidence'`);
    }
    const probabilities = probabilityMap(raw.probabilities);
    if (type === 'choice') {
      const choice = raw.choice;
      if (typeof choice !== 'string') {
        throw new ProviderResponseError("a choice answer must carry 'choice'");
      }
      return { type, choice, confidence, probabilities, raw };
    }
    const score = numberOrUndefined(raw.score);
    if (score === undefined) {
      throw new ProviderResponseError("a score answer must carry 'score'");
    }
    let legend: Record<string, string> | undefined;
    if (isObject(raw.legend)) {
      legend = {};
      for (const [key, value] of Object.entries(raw.legend)) legend[key] = String(value);
    }
    return { type, score, confidence, probabilities, legend, raw };
  }
}
