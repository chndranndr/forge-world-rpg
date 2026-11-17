import {
  APICallError,
  generateText,
  InvalidToolInputError,
  JSONParseError,
  NoObjectGeneratedError,
  NoOutputGeneratedError,
  NoSuchToolError,
  stepCountIs,
  TypeValidationError,
  type LanguageModel,
  type LanguageModelUsage,
  type ToolSet,
} from "ai";
import type {
  AgentTrace,
  AgentTraceClassification,
  AgentTraceEvent,
  AgentTraceFinishReason,
  AgentTraceOutputMode,
  ProviderId,
} from "../../shared/types.js";

const MAX_STEPS = 3;
const MAX_REPAIRS = 2;
const MAX_EXTRA_REPAIR_REQUESTS = 1;
export const MAX_TOTAL_REQUESTS = MAX_STEPS + MAX_EXTRA_REPAIR_REQUESTS;
export const MAX_RUN_TOTAL_TOKENS = 160_000;
const MAX_OUTPUT_TOKENS = 4_096;
// Providers such as Gemini count hidden reasoning inside the output cap. Tool
// steps only emit small tool calls, but a narrative JSON that needs ~1.000
// visible tokens can be cut off at 4.096 when thinking uses ~3.000 of them
// (observed on the same session), so the answer and repair steps get headroom.
const MAX_FINAL_OUTPUT_TOKENS = 8_192;
const MAX_REPAIR_OUTPUT_TOKENS = MAX_FINAL_OUTPUT_TOKENS;
const RUN_TIMEOUT_MS = 60_000;
const MAX_TRACE_EVENTS = 128;

const FINISH_REASONS: ReadonlySet<string> = new Set([
  "stop",
  "length",
  "content-filter",
  "tool-calls",
  "error",
  "other",
]);

export interface AttemptEvent {
  step: number;
  provider: ProviderId;
  model: string;
  status: "started" | "succeeded" | "failed";
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
  } | null;
  latencyMs: number | null;
  finishReason: AgentTraceFinishReason | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
}

export type AgentProviderOptions = NonNullable<
  Parameters<typeof generateText>[0]["providerOptions"]
>;

export type AgentReasoning = NonNullable<
  Parameters<typeof generateText>[0]["reasoning"]
>;

export type AgentOutput = NonNullable<
  Parameters<typeof generateText>[0]["output"]
>;

export interface AgentRequest {
  model: LanguageModel;
  system: string;
  prompt: string;
  tools?: ToolSet;
  output?: AgentOutput;
  outputMode?: AgentTraceOutputMode;
  providerOptions?: AgentProviderOptions;
  reasoning?: AgentReasoning;
}

export type AgentValidation<TResult> =
  | { kind: "accepted"; value: TResult }
  | {
      kind: "repair";
      reason: string;
      suppressPreviousResponse: boolean;
      classification?: AgentTraceClassification;
    };

export interface AgentTask<TResult> {
  request: AgentRequest;
  validate(input: {
    text: string;
    structuredOutput?: unknown;
    structuredOutputError: boolean;
    finishReason: AgentTraceFinishReason | null;
    outputMode: AgentTraceOutputMode;
  }): AgentValidation<TResult>;
  repair(input: {
    reason: string;
    previousText: string;
    suppressPreviousResponse: boolean;
  }): AgentRequest;
}

export interface AttemptMetadataEvent {
  step: number;
  phase?: "initial" | "repair";
  outputMode?: AgentTraceOutputMode | null;
  schemaErrorCategory?: AgentTraceClassification | null;
  toolErrorCategory?: AgentTraceClassification | null;
}

export interface AttemptFallbackEvent {
  provider: ProviderId;
  model: string;
  outputMode: "legacy_fallback";
  classification: "provider_incompatible";
  attempt: number;
}

export interface AgentRunInput<TResult> {
  provider: ProviderId;
  model: string;
  prepare(signal: AbortSignal): AgentTask<TResult>;
  onAttemptStart: (event: AttemptEvent) => void | Promise<void>;
  onAttemptFinish: (event: AttemptEvent) => void | Promise<void>;
  onAttemptMetadata?: (event: AttemptMetadataEvent) => void | Promise<void>;
  onFallback?: (event: AttemptFallbackEvent) => void;
  onUsage?: (usedTokens: number) => void;
  onTrace?: (event: AgentTraceInput) => void;
  signal?: AbortSignal;
  /** Hard request cap for this run, at most MAX_TOTAL_REQUESTS. */
  requestBudget?: number;
  /** Hard cumulative token cap for this run, at most MAX_RUN_TOTAL_TOKENS. */
  tokenBudget?: number;
}

export interface AgentRunOptions {
  generateText?: typeof generateText;
}

export class NarratorResponseError extends Error {
  constructor(
    readonly reason: "output_limit" | "invalid",
    readonly repairs = 0,
    readonly detail = "",
    readonly textSample = "",
  ) {
    const summary =
      reason === "output_limit"
        ? "Respons AI terpotong sebelum selesai. Coba lagi dengan konteks yang lebih ringkas atau pilih model lain."
        : repairs > 0
          ? `Respons AI belum bisa dipakai setelah ${repairs === 1 ? "satu" : "dua"} kali perbaikan. Silakan coba lagi.`
          : "Respons AI belum valid; batas permintaan run ini habis sebelum perbaikan. Silakan coba lagi.";
    super(
      detail
        ? `${summary} Alasan: ${Array.from(detail.trim()).slice(0, 300).join("")}`
        : summary,
    );
    this.name = "NarratorResponseError";
  }
}

export class NarratorTimeoutError extends Error {
  constructor() {
    super(
      "Batas waktu AI 60 detik terlampaui. Coba lagi; jika terus terjadi, pilih model atau profil AI lain.",
    );
    this.name = "NarratorTimeoutError";
  }
}

export class NarratorContentFilteredError extends Error {
  constructor() {
    super(
      "Provider menolak respons narrator karena kebijakan konten. Ganti model atau profil AI, atau kurangi detail adegan, lalu coba lagi.",
    );
    this.name = "NarratorContentFilteredError";
  }
}

export class NarratorTokenBudgetError extends Error {
  constructor() {
    super(
      "Batas token kumulatif run AI terlampaui. Ringkas konteks atau pilih model dengan respons lebih hemat.",
    );
    this.name = "NarratorTokenBudgetError";
  }
}

function primaryErrorDetail(error: APICallError): string {
  const parts = [error.message];
  const rawBody = error.responseBody ?? "";
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: {
        message?: unknown;
        metadata?: { raw?: unknown };
      };
    };
    if (parsed && typeof parsed === "object" && parsed.error) {
      if (typeof parsed.error.message === "string") {
        parts.push(parsed.error.message);
      }
      if (typeof parsed.error.metadata?.raw === "string") {
        parts.push(parsed.error.metadata.raw);
      } else if (
        !("previous_errors" in parsed.error) &&
        !(
          parsed.error.metadata &&
          typeof parsed.error.metadata === "object" &&
          "previous_errors" in parsed.error.metadata
        )
      ) {
        parts.push(rawBody);
      }
      return parts.join("\n");
    }
  } catch {
    // Non-JSON or truncated error body falls back to the raw string.
  }
  parts.push(rawBody);
  return parts.join("\n");
}

function isSchemaOutputRefusal(
  error: unknown,
  _provider: ProviderId,
): error is APICallError {
  if (
    !APICallError.isInstance(error) ||
    (error.statusCode !== 400 && error.statusCode !== 422)
  ) {
    return false;
  }
  const detail = primaryErrorDetail(error);
  if (
    /api[ _-]?key|credential|authenticat|permission|PROHIBITED_CONTENT|content policy|blocked (?:the )?request/i.test(
      detail,
    )
  ) {
    return false;
  }
  const explicitSchemaRefusal =
    /(?:response[ _-]?(?:format|schema)|json[ _-]?schema|structured output)/i.test(
      detail,
    ) &&
    /(?:unsupported|not supported|does not support|invalid|unavailable|not allowed)/i.test(
      detail,
    );
  return (
    explicitSchemaRefusal ||
    /specified schema produces a constraint that has too many states/i.test(
      detail,
    )
  );
}

function isGenericGeminiInvalidArgument(
  error: unknown,
  provider: ProviderId,
): boolean {
  if (!APICallError.isInstance(error) || error.statusCode !== 400) {
    return false;
  }
  if (provider === "gemini") {
    if (error.message !== "Request contains an invalid argument.") {
      return false;
    }
    try {
      const body: unknown = JSON.parse(error.responseBody ?? "");
      if (
        body === null ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).length !== 1 ||
        !Object.hasOwn(body, "error")
      ) {
        return false;
      }
      const detail = (body as Record<string, unknown>).error;
      if (
        detail === null ||
        typeof detail !== "object" ||
        Array.isArray(detail)
      ) {
        return false;
      }
      const responseError = detail as Record<string, unknown>;
      return (
        Object.keys(responseError).length === 3 &&
        Object.hasOwn(responseError, "code") &&
        responseError.code === 400 &&
        Object.hasOwn(responseError, "status") &&
        responseError.status === "INVALID_ARGUMENT" &&
        Object.hasOwn(responseError, "message") &&
        responseError.message === "Request contains an invalid argument."
      );
    } catch {
      return false;
    }
  }
  if (provider === "openrouter") {
    try {
      const body = JSON.parse(error.responseBody ?? "");
      const raw = body?.error?.metadata?.raw;
      if (typeof raw !== "string") return false;
      const parsedRaw = JSON.parse(raw);
      const upstream = parsedRaw?.error;
      return (
        upstream?.code === 400 &&
        upstream?.status === "INVALID_ARGUMENT" &&
        upstream?.message === "Request contains an invalid argument."
      );
    } catch {
      return false;
    }
  }
  return false;
}

function providerFailureClassification(
  error: unknown,
  timedOut: boolean,
  provider: ProviderId,
): AgentTraceClassification | null {
  if (timedOut) return "timeout";
  if (error instanceof NarratorTokenBudgetError) return "token_budget_exceeded";
  if (error instanceof NarratorContentFilteredError) return "content_filtered";
  if (InvalidToolInputError.isInstance(error)) return "tool_input_invalid";
  if (NoSuchToolError.isInstance(error)) return "tool_name_unknown";
  if (!APICallError.isInstance(error)) return null;
  const detail = `${error.message}\n${error.responseBody ?? ""}`;
  if (
    /PROHIBITED_CONTENT|blocked (?:the )?request|content policy/i.test(detail)
  ) {
    return "content_filtered";
  }
  return isSchemaOutputRefusal(error, provider)
    ? "provider_incompatible"
    : "provider_error";
}

function finishReasonClassification(
  reason: AgentTraceFinishReason | null,
): AgentTraceClassification | null {
  if (reason === "length") return "output_truncated";
  if (reason === "content-filter") return "content_filtered";
  return null;
}

function outputModeFor(request: AgentRequest): AgentTraceOutputMode {
  return request.outputMode ?? (request.output ? "structured" : "legacy");
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

export type AgentTraceInput = DistributiveOmit<AgentTraceEvent, "elapsedMs">;

export class AgentTraceCollector {
  readonly #startedAt = performance.now();
  readonly #events: AgentTraceEvent[] = [];
  #dropped = 0;

  push(event: AgentTraceInput): void {
    if (this.#events.length >= MAX_TRACE_EVENTS) {
      this.#dropped += 1;
      return;
    }
    this.#events.push({
      ...event,
      elapsedMs: Math.max(0, Math.round(performance.now() - this.#startedAt)),
    } as AgentTraceEvent);
  }

  snapshot(): AgentTrace {
    return {
      version: 1,
      events: this.#events.map((event) => ({ ...event })),
      dropped: this.#dropped,
    };
  }

  replaceOutcome(event: Extract<AgentTraceInput, { kind: "outcome" }>): void {
    const index = this.#events.findLastIndex(
      (entry) => entry.kind === "outcome",
    );
    const stamped = {
      ...event,
      elapsedMs: Math.max(0, Math.round(performance.now() - this.#startedAt)),
    } as AgentTraceEvent;
    if (index >= 0) {
      this.#events[index] = stamped;
      return;
    }
    this.push(event);
  }
}

function readTokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function normalizedUsage(usage: LanguageModelUsage | undefined) {
  if (!usage) return null;
  return {
    inputTokens: usage.inputTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    totalTokens: usage.totalTokens ?? null,
  };
}

function usageDetails(
  provider: ProviderId,
  usage: LanguageModelUsage | undefined,
): { cachedInputTokens: number | null; reasoningTokens: number | null } {
  if (!usage) return { cachedInputTokens: null, reasoningTokens: null };
  if (provider === "gemini") {
    const raw = usage.raw;
    return {
      cachedInputTokens: readTokenCount(raw?.cachedContentTokenCount),
      reasoningTokens: readTokenCount(raw?.thoughtsTokenCount),
    };
  }
  return {
    cachedInputTokens: readTokenCount(usage.inputTokenDetails?.cacheReadTokens),
    reasoningTokens: readTokenCount(usage.outputTokenDetails?.reasoningTokens),
  };
}

function usageTokens(usage: LanguageModelUsage | undefined): number {
  if (!usage) return 0;
  const total = readTokenCount(usage.totalTokens);
  if (total !== null) return total;
  return (
    (readTokenCount(usage.inputTokens) ?? 0) +
    (readTokenCount(usage.outputTokens) ?? 0)
  );
}

function normalizeFinishReason(value: unknown): AgentTraceFinishReason | null {
  return typeof value === "string" && FINISH_REASONS.has(value)
    ? (value as AgentTraceFinishReason)
    : null;
}

export async function runAgent<TResult>(
  input: AgentRunInput<TResult>,
  options: AgentRunOptions = {},
): Promise<TResult> {
  const requestBudget = Math.min(
    input.requestBudget ?? MAX_TOTAL_REQUESTS,
    MAX_TOTAL_REQUESTS,
  );
  const tokenBudget = Math.min(
    input.tokenBudget ?? MAX_RUN_TOTAL_TOKENS,
    MAX_RUN_TOTAL_TOKENS,
  );
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    if (controller.signal.aborted) return;
    timedOut = true;
    controller.abort(new NarratorTimeoutError());
  }, RUN_TIMEOUT_MS);

  let rejectOnAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_, reject) => {
    rejectOnAbort = reject;
  });
  // Preparation can abort before the generation race attaches its handler.
  void aborted.catch(() => {});
  const onAbort = () => rejectOnAbort(controller.signal.reason);
  controller.signal.addEventListener("abort", onAbort, { once: true });
  const external = input.signal;
  const onExternalAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }

  let closed = false;
  let latchedError: unknown;
  const trace = (event: AgentTraceInput) => {
    if (closed) return;
    input.onTrace?.(event);
  };
  const latchError = (error: unknown) => {
    if (latchedError === undefined) latchedError = error;
    if (!controller.signal.aborted) controller.abort(error);
  };
  const throwIfLatched = () => {
    if (latchedError !== undefined) throw latchedError;
  };

  const attempts = new Map<string, { step: number; startedAt: number }>();
  const pendingMetadata: Promise<void>[] = [];
  const queueMetadata = (event: AttemptMetadataEvent) => {
    if (!input.onAttemptMetadata) return;
    pendingMetadata.push(
      Promise.resolve()
        .then(() => input.onAttemptMetadata?.(event))
        .catch((error) => {
          latchError(error);
        }),
    );
  };
  let attemptCount = 0;
  let generationCount = 0;
  let usedTokens = 0;
  let currentPhase: "initial" | "repair" = "initial";
  let currentOutputMode: AgentTraceOutputMode | null = null;
  let allowedToolNames: ReadonlySet<string> = new Set<string>();
  let toolExecutionCount = 0;
  let fallbackUsed = false;
  let outcomeEmitted = false;
  let terminalClassification: AgentTraceClassification | null = null;
  const recordOutcome = (
    status: "accepted" | "failed",
    classification: AgentTraceClassification | null,
  ) => {
    if (outcomeEmitted) return;
    outcomeEmitted = true;
    trace({
      kind: "outcome",
      status,
      classification,
      attempt: attemptCount || null,
      outputMode: currentOutputMode,
    });
  };

  const finishAttempt = async (
    callId: string,
    status: "succeeded" | "failed",
    usage: LanguageModelUsage | undefined,
    latencyMs?: number,
    finishReason?: AgentTraceFinishReason | null,
    classification?: AgentTraceClassification | null,
  ) => {
    const attempt = attempts.get(callId);
    if (!attempt) return;
    attempts.delete(callId);
    const stepTokens = usageTokens(usage);
    if (stepTokens > 0) {
      usedTokens += stepTokens;
      input.onUsage?.(usedTokens);
    }
    const details = usageDetails(input.provider, usage);
    const normalizedReason = finishReason ?? null;
    const modelClassification =
      classification === undefined
        ? finishReasonClassification(normalizedReason)
        : classification;
    const isToolClassification =
      modelClassification === "tool_input_invalid" ||
      modelClassification === "tool_name_unknown" ||
      modelClassification === "tool_arguments_invalid" ||
      modelClassification === "tool_rejected" ||
      modelClassification === "tool_unavailable";
    try {
      await input.onAttemptFinish({
        step: attempt.step,
        provider: input.provider,
        model: input.model,
        status,
        usage: normalizedUsage(usage),
        latencyMs: Math.max(
          0,
          Math.round(latencyMs ?? performance.now() - attempt.startedAt),
        ),
        finishReason: normalizedReason,
        ...details,
      });
      if (isToolClassification) {
        await input.onAttemptMetadata?.({
          step: attempt.step,
          phase: currentPhase,
          outputMode: currentOutputMode,
          toolErrorCategory: modelClassification,
        });
      } else if (
        modelClassification === "provider_incompatible" ||
        modelClassification === "content_filtered" ||
        modelClassification === "output_truncated"
      ) {
        await input.onAttemptMetadata?.({
          step: attempt.step,
          phase: currentPhase,
          outputMode: currentOutputMode,
          schemaErrorCategory: modelClassification,
        });
      }
      trace({
        kind: "model",
        attempt: attempt.step,
        phase: currentPhase,
        status,
        finishReason: normalizedReason,
        outputMode: currentOutputMode,
        classification: modelClassification,
      });
    } catch (error) {
      trace({
        kind: "model",
        attempt: attempt.step,
        phase: currentPhase,
        status: "failed",
        finishReason: null,
        outputMode: currentOutputMode,
        classification: null,
      });
      latchError(error);
    }
  };

  try {
    controller.signal.throwIfAborted();
    if (tokenBudget <= 0) {
      throw new NarratorTokenBudgetError();
    }
    const task = input.prepare(controller.signal);
    throwIfLatched();
    controller.signal.throwIfAborted();
    allowedToolNames = new Set(Object.keys(task.request.tools ?? {}));

    const callbacks = {
      onLanguageModelCallStart: async ({ callId }: { callId: string }) => {
        if (closed || controller.signal.aborted) return;
        const step = ++attemptCount;
        attempts.set(callId, { step, startedAt: performance.now() });
        try {
          await input.onAttemptStart({
            step,
            provider: input.provider,
            model: input.model,
            status: "started",
            usage: null,
            latencyMs: null,
            finishReason: null,
            cachedInputTokens: null,
            reasoningTokens: null,
          });
          await input.onAttemptMetadata?.({
            step,
            phase: currentPhase,
            outputMode: currentOutputMode,
          });
          trace({
            kind: "model",
            attempt: step,
            phase: currentPhase,
            status: "started",
            finishReason: null,
            outputMode: currentOutputMode,
            classification: null,
          });
        } catch (error) {
          trace({
            kind: "model",
            attempt: step,
            phase: currentPhase,
            status: "failed",
            finishReason: null,
            outputMode: currentOutputMode,
            classification: null,
          });
          latchError(error);
        }
      },
      onLanguageModelCallEnd: async ({
        callId,
        usage,
        finishReason,
        content,
        performance: metrics,
      }: {
        callId: string;
        usage: LanguageModelUsage;
        finishReason: unknown;
        content?: ReadonlyArray<{
          type: string;
          invalid?: boolean;
          error?: unknown;
        }>;
        performance: { responseTimeMs?: number };
      }) => {
        if (closed || controller.signal.aborted) return;
        const invalidCalls =
          content?.filter(
            (part) => part.type === "tool-call" && part.invalid === true,
          ) ?? [];
        const toolClassification = invalidCalls.some((part) =>
          InvalidToolInputError.isInstance(part.error),
        )
          ? "tool_input_invalid"
          : invalidCalls.some((part) => NoSuchToolError.isInstance(part.error))
            ? "tool_name_unknown"
            : invalidCalls.length
              ? "tool_arguments_invalid"
              : undefined;
        await finishAttempt(
          callId,
          "succeeded",
          usage,
          metrics.responseTimeMs,
          normalizeFinishReason(finishReason),
          toolClassification,
        );
      },
      onToolExecutionEnd: ({
        toolCall,
        toolOutput,
      }: {
        toolCall: { toolName: string };
        toolOutput: { type: string; output?: unknown; error?: unknown };
      }) => {
        if (closed) return;
        toolExecutionCount += 1;
        let resultChars: number | null = null;
        if (toolOutput.type === "tool-result") {
          try {
            resultChars = JSON.stringify(toolOutput.output)?.length ?? null;
          } catch {
            resultChars = null;
          }
        }
        const failure =
          toolOutput.type === "tool-result"
            ? ""
            : toolOutput.error instanceof Error
              ? toolOutput.error.message
              : typeof toolOutput.error === "string"
                ? toolOutput.error
                : "";
        const toolClassification: AgentTraceClassification | null =
          toolOutput.type === "tool-result"
            ? null
            : InvalidToolInputError.isInstance(toolOutput.error)
              ? "tool_input_invalid"
              : NoSuchToolError.isInstance(toolOutput.error)
                ? "tool_name_unknown"
                : toolOutput.error instanceof Error &&
                    toolOutput.error.name === "ToolRejectedError"
                  ? "tool_rejected"
                  : "tool_unavailable";
        if (toolClassification && attemptCount > 0) {
          queueMetadata({
            step: attemptCount,
            toolErrorCategory: toolClassification,
          });
        }
        trace({
          kind: "tool",
          name: allowedToolNames.has(toolCall.toolName)
            ? toolCall.toolName
            : "unknown",
          status: toolOutput.type === "tool-result" ? "succeeded" : "failed",
          resultChars,
          reason: failure ? failure.slice(0, 200) : null,
          classification: toolClassification,
        });
      },
    };

    const generate = options.generateText ?? generateText;

    // attemptLimit stays 3 for the initial/tool loop and ordinary repairs. The
    // single authorized fourth request passes MAX_TOTAL_REQUESTS instead.
    async function generateResponse(
      initialRequest: AgentRequest,
      isRepair: boolean,
      attemptLimit: number = Math.min(MAX_STEPS, requestBudget),
    ): Promise<{
      text: string;
      structuredOutput?: unknown;
      structuredOutputError: boolean;
      structuredOutputClassification?: AgentTraceClassification;
      finishReason: AgentTraceFinishReason | null;
      outputMode: AgentTraceOutputMode;
    }> {
      if (attemptCount >= attemptLimit || generationCount >= MAX_STEPS) {
        throw new Error(`Batas ${attemptLimit} request AI per run tercapai.`);
      }
      if (usedTokens >= tokenBudget) {
        throw new NarratorTokenBudgetError();
      }
      generationCount += 1;
      currentPhase = isRepair ? "repair" : "initial";

      const generateOnce = async (
        request: AgentRequest,
      ): Promise<{
        text: string;
        structuredOutput?: unknown;
        structuredOutputError: boolean;
        structuredOutputClassification?: AgentTraceClassification;
        finishReason: AgentTraceFinishReason | null;
        outputMode: AgentTraceOutputMode;
      }> => {
        currentOutputMode = outputModeFor(request);
        allowedToolNames = new Set(Object.keys(request.tools ?? {}));
        const remainingCalls = Math.max(1, attemptLimit - attemptCount);
        const tools = request.tools;
        const generation = generate({
          model: request.model,
          system: request.system,
          prompt: request.prompt,
          ...(request.output ? { output: request.output } : {}),
          ...(request.providerOptions
            ? { providerOptions: request.providerOptions }
            : {}),
          ...(request.reasoning ? { reasoning: request.reasoning } : {}),
          ...(tools
            ? {
                tools,
                stopWhen: stepCountIs(remainingCalls),
              }
            : {}),
          prepareStep: () => {
            controller.signal.throwIfAborted();
            if (usedTokens >= tokenBudget) {
              throw new NarratorTokenBudgetError();
            }
            if (attemptCount >= attemptLimit) {
              throw new Error(
                `Batas ${attemptLimit} request AI per run tercapai.`,
              );
            }
            // The last permitted provider request is reserved for prose. The
            // provider-agnostic way to force it is to remove tool definitions.
            if (tools && attemptCount >= attemptLimit - 1) {
              return {
                activeTools: [],
                toolChoice: "none" as const,
                maxOutputTokens: MAX_FINAL_OUTPUT_TOKENS,
              };
            }
          },
          maxRetries: 0,
          maxOutputTokens: isRepair
            ? MAX_REPAIR_OUTPUT_TOKENS
            : !tools
              ? MAX_FINAL_OUTPUT_TOKENS
              : MAX_OUTPUT_TOKENS,
          abortSignal: controller.signal,
          ...callbacks,
        });
        let result: Awaited<typeof generation> | undefined;
        try {
          result = await Promise.race([generation, aborted]);
          throwIfLatched();
          controller.signal.throwIfAborted();
          return {
            text: result.text,
            structuredOutput:
              request.output === undefined ? undefined : result.output,
            structuredOutputError: false,
            finishReason: normalizeFinishReason(result.finishReason),
            outputMode: currentOutputMode,
          };
        } catch (error) {
          if (
            request.output !== undefined &&
            NoOutputGeneratedError.isInstance(error) &&
            result
          ) {
            const finishReason = normalizeFinishReason(result.finishReason);
            for (const callId of [...attempts.keys()]) {
              await finishAttempt(
                callId,
                "succeeded",
                undefined,
                undefined,
                finishReason,
              );
            }
            throwIfLatched();
            return {
              text: result.text,
              structuredOutputError: true,
              finishReason,
              outputMode: currentOutputMode,
            };
          }
          if (NoObjectGeneratedError.isInstance(error)) {
            const finishReason = normalizeFinishReason(error.finishReason);
            for (const callId of [...attempts.keys()]) {
              await finishAttempt(
                callId,
                "succeeded",
                error.usage,
                undefined,
                finishReason,
              );
            }
            throwIfLatched();
            return {
              text: error.text ?? "",
              structuredOutputError: true,
              ...(JSONParseError.isInstance(error.cause)
                ? {
                    structuredOutputClassification:
                      "json_syntax_invalid" as const,
                  }
                : TypeValidationError.isInstance(error.cause)
                  ? {
                      structuredOutputClassification:
                        "response_schema_invalid" as const,
                    }
                  : {}),
              finishReason,
              outputMode: currentOutputMode,
            };
          }
          const compatibilityFallback =
            !fallbackUsed &&
            generationCount === 1 &&
            attemptCount <= 1 &&
            toolExecutionCount === 0 &&
            request.output !== undefined &&
            outputModeFor(request) === "structured" &&
            (isSchemaOutputRefusal(error, input.provider) ||
              isGenericGeminiInvalidArgument(error, input.provider));
          const classification = compatibilityFallback
            ? "provider_incompatible"
            : (providerFailureClassification(error, timedOut, input.provider) ??
              (latchedError === undefined &&
              !controller.signal.aborted &&
              !timedOut
                ? "provider_error"
                : null));
          terminalClassification = classification;
          for (const callId of [...attempts.keys()]) {
            await finishAttempt(
              callId,
              "failed",
              undefined,
              undefined,
              null,
              classification,
            );
          }
          throwIfLatched();
          throw error;
        }
      };

      let request = initialRequest;
      while (true) {
        try {
          return await generateOnce(request);
        } catch (error) {
          throwIfLatched();
          controller.signal.throwIfAborted();
          if (
            !fallbackUsed &&
            generationCount === 1 &&
            attemptCount <= 1 &&
            toolExecutionCount === 0 &&
            request.output !== undefined &&
            outputModeFor(request) === "structured" &&
            (isSchemaOutputRefusal(error, input.provider) ||
              isGenericGeminiInvalidArgument(error, input.provider))
          ) {
            if (usedTokens >= tokenBudget) {
              throw new NarratorTokenBudgetError();
            }
            fallbackUsed = true;
            input.onFallback?.({
              provider: input.provider,
              model: input.model,
              outputMode: "legacy_fallback",
              classification: "provider_incompatible",
              attempt: attemptCount,
            });
            request = {
              ...request,
              output: undefined,
              outputMode: "legacy_fallback",
            };
            continue;
          }
          throw error;
        }
      }
    }

    let result = await generateResponse(task.request, false);
    let repairCount = 0;
    while (true) {
      if (result.finishReason === "content-filter") {
        terminalClassification = "content_filtered";
        throw new NarratorContentFilteredError();
      }
      let validation: AgentValidation<TResult>;
      if (result.finishReason === "length") {
        if (repairCount > 0) {
          terminalClassification = "output_truncated";
          if (attemptCount > 0) {
            queueMetadata({
              step: attemptCount,
              schemaErrorCategory: "output_truncated",
            });
          }
          throw new NarratorResponseError(
            "output_limit",
            repairCount,
            "",
            result.text,
          );
        }
        validation = {
          kind: "repair",
          reason:
            "The response reached its output token limit before completing the narrator JSON.",
          suppressPreviousResponse: false,
          classification: "output_truncated",
        };
      } else if (
        result.outputMode === "structured" &&
        (result.structuredOutputError || result.structuredOutput === undefined)
      ) {
        validation = {
          kind: "repair",
          reason:
            "Structured narrator JSON output was not generated or did not match the schema.",
          suppressPreviousResponse: false,
          ...(result.structuredOutputClassification
            ? { classification: result.structuredOutputClassification }
            : {}),
        };
      } else {
        validation = task.validate({
          text: result.text,
          structuredOutput: result.structuredOutput,
          structuredOutputError: result.structuredOutputError,
          finishReason: result.finishReason,
          outputMode: result.outputMode,
        });
      }
      throwIfLatched();
      controller.signal.throwIfAborted();
      if (validation.kind === "accepted") {
        terminalClassification = null;
        trace({
          kind: "validation",
          status: "accepted",
          reason: null,
          textChars: result.text.length,
          attempt: attemptCount,
          classification: null,
        });
        recordOutcome("accepted", null);
        await Promise.allSettled(pendingMetadata);
        controller.signal.throwIfAborted();
        throwIfLatched();
        return validation.value;
      }
      terminalClassification = validation.classification ?? null;
      if (attemptCount > 0 && terminalClassification) {
        queueMetadata({
          step: attemptCount,
          schemaErrorCategory: terminalClassification,
        });
      }
      trace({
        kind: "validation",
        status: "rejected",
        reason: validation.reason.slice(0, 400),
        textChars: result.text.length,
        attempt: attemptCount,
        ...(validation.classification === undefined
          ? {}
          : { classification: validation.classification }),
      });
      if (
        attemptCount >= requestBudget ||
        generationCount >= MAX_STEPS ||
        repairCount >= MAX_REPAIRS
      ) {
        throw new NarratorResponseError(
          "invalid",
          repairCount,
          validation.reason,
          result.text,
        );
      }
      if (usedTokens >= tokenBudget) {
        throw new NarratorTokenBudgetError();
      }
      repairCount += 1;
      trace({ kind: "repair" });
      let repairRequest = task.repair({
        reason: validation.reason,
        previousText: result.text,
        suppressPreviousResponse: validation.suppressPreviousResponse,
      });
      if (fallbackUsed) {
        repairRequest = {
          ...repairRequest,
          output: undefined,
          outputMode: "legacy_fallback",
        };
      }
      throwIfLatched();
      controller.signal.throwIfAborted();
      result = await generateResponse(repairRequest, true, requestBudget);
    }
  } catch (error) {
    const outcomeClassification =
      error instanceof NarratorTokenBudgetError
        ? "token_budget_exceeded"
        : (terminalClassification ??
          providerFailureClassification(error, timedOut, input.provider));
    recordOutcome("failed", outcomeClassification);
    await Promise.allSettled(pendingMetadata);
    throw error;
  } finally {
    closed = true;
    clearTimeout(timeout);
    controller.signal.removeEventListener("abort", onAbort);
    external?.removeEventListener("abort", onExternalAbort);
  }
}
