import {
  APICallError,
  InvalidToolInputError,
  NoOutputGeneratedError,
  Output,
  generateText,
  stepCountIs,
} from "ai";
import { z } from "zod";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";

import { narratorWireText } from "./narrator-wire.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import test from "node:test";
import { createServer } from "vite";

const GOOGLE = "https://generativelanguage.googleapis.com";
const CACHE_URL = `${GOOGLE}/v1beta/cachedContents`;
const GENERATE_URL = (model) =>
  `${GOOGLE}/v1beta/models/${model}:generateContent`;

let server;
let agent;
let contextModule;
let runtimeModule;
let cacheModule;
let serverApi;
let databaseApi;
let turnApi;
test.before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  const loaded = await Promise.all([
    server.ssrLoadModule("/server/agent.ts"),
    server.ssrLoadModule("/server/agent/context.ts"),
    server.ssrLoadModule("/server/agent/runtime.ts"),
    server.ssrLoadModule("/server/agent/gemini-cache.ts"),
    server.ssrLoadModule("/server/main.ts"),
    server.ssrLoadModule("/server/db.ts"),
    server.ssrLoadModule("/server/turn.ts"),
  ]);
  [
    agent,
    contextModule,
    runtimeModule,
    cacheModule,
    serverApi,
    databaseApi,
    turnApi,
  ] = loaded;
});

test.after(async () => {
  await server?.close();
});

function makeSession(provider = "gemini", model = "gemini-4-hydrogen") {
  const definitionSnapshot = {
    id: "game-1",
    title: "Kedai Senja",
    scenario: { setting: "Kedai kecil.", startingSituation: "Hujan turun." },
    attributes: [
      { id: "charm", name: "Charm", min: 0, max: 10, defaultValue: 5 },
    ],
    resources: [{ id: "yen", name: "Yen", min: 0, initialValue: 100 }],
    relationships: [
      { id: "trust", name: "Trust", min: -10, max: 10, defaultValue: 0 },
    ],
    items: [
      {
        id: "umbrella",
        name: "Umbrella",
        description: "A blue umbrella.",
        stackable: false,
        consumable: false,
        effects: [],
        tags: ["rain"],
      },
    ],
    player: { name: "Ren", attributes: {}, resources: {} },
    npcs: [
      {
        id: "aiko",
        name: "Aiko",
        description: "A photographer.",
        personality: ["quiet"],
        goals: ["find her brother"],
        privateKnowledge: ["She knows the lighthouse secret."],
        initialRelationships: { trust: 0 },
      },
    ],
    startingInventory: [],
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
  return {
    id: "session-1",
    gameId: definitionSnapshot.id,
    definitionSnapshot,
    state: {
      attributes: { charm: 5 },
      resources: { yen: 100 },
      inventory: [{ itemId: "umbrella", quantity: 1 }],
      relationships: [{ npcId: "aiko", values: { trust: 3 } }],
      facts: [
        {
          id: "public-1",
          text: "Ren works at the cafe.",
          visibility: "public",
          knownBy: [],
          createdAt: "2026-10-01T00:00:00.000Z",
          source: "story",
        },
        {
          id: "private-1",
          text: "Ren entered the lighthouse last night.",
          visibility: "private",
          knownBy: [],
          createdAt: "2026-10-01T00:00:00.000Z",
          source: "story",
        },
      ],
      world: {
        location: "Cafe Nami",
        time: "19:45",
        scene: "Aiko waits by the window.",
        activeCharacters: ["player", "aiko"],
      },
    },
    ai: { provider, model },
    nextSequence: 0,
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
}

function makeInput(overrides = {}) {
  return {
    session: makeSession(),
    history: [],
    kind: "turn",
    playerAction: "I offer Aiko my umbrella.",
    providerKey: "server-only-test-key",
    searchMemory: async () => [],
    onAttemptStart: () => {},
    onAttemptFinish: () => {},
    ...overrides,
  };
}

function textReply(
  text,
  usage = { promptTokenCount: 100, candidatesTokenCount: 10 },
) {
  return {
    candidates: [
      {
        content: { role: "model", parts: [{ text: narratorWireText(text) }] },
        finishReason: "STOP",
        index: 0,
      },
    ],
    usageMetadata: { ...usage },
  };
}

test("falls back once when a provider explicitly rejects structured output", async () => {
  const model = { modelId: "same-provider-model" };
  const events = [];
  let calls = 0;
  const result = await runtimeModule.runAgent(
    {
      provider: "openrouter",
      model: "provider/model",
      prepare: () => ({
        request: {
          model,
          system: "system",
          prompt: "prompt",
          output: { type: "object" },
          outputMode: "structured",
        },
        validate: ({ text, structuredOutput, outputMode }) => {
          assert.equal(outputMode, "legacy_fallback");
          assert.equal(structuredOutput, undefined);
          assert.match(text, /"answer":"accepted"/);
          return { kind: "accepted", value: "accepted" };
        },
        repair: () => {
          throw new Error("unexpected repair");
        },
      }),
      onAttemptStart: () => {},
      onAttemptFinish: () => {},
      onTrace: (event) => events.push(event),
    },
    {
      generateText: async (options) => {
        calls += 1;
        assert.strictEqual(options.model, model);
        await options.onLanguageModelCallStart({ callId: `call-${calls}` });
        if (calls === 1) {
          assert.ok(options.output);
          throw new APICallError({
            message: "response_format json_schema is not supported",
            url: "https://provider.invalid/chat",
            requestBodyValues: {},
            statusCode: 400,
            responseBody: "structured output is not supported",
            isRetryable: false,
          });
        }
        assert.equal(options.output, undefined);
        await options.onLanguageModelCallEnd({
          callId: `call-${calls}`,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          finishReason: "stop",
          performance: { responseTimeMs: 1 },
        });
        return {
          text: '{"answer":"accepted"}',
          output: { answer: "ignored without an output schema" },
          finishReason: "stop",
        };
      },
    },
  );

  assert.equal(result, "accepted");
  assert.equal(calls, 2);
  const modelEvents = events.filter((event) => event.kind === "model");
  assert.deepEqual(
    modelEvents.map(({ status, outputMode, classification }) => ({
      status,
      outputMode,
      classification,
    })),
    [
      {
        status: "started",
        outputMode: "structured",
        classification: null,
      },
      {
        status: "failed",
        outputMode: "structured",
        classification: "provider_incompatible",
      },
      {
        status: "started",
        outputMode: "legacy_fallback",
        classification: null,
      },
      {
        status: "succeeded",
        outputMode: "legacy_fallback",
        classification: null,
      },
    ],
  );
  assert.deepEqual(
    events.find((event) => event.kind === "outcome"),
    {
      kind: "outcome",
      status: "accepted",
      classification: null,
      attempt: 2,
      outputMode: "legacy_fallback",
    },
  );
});

test("falls back when Gemini rejects schema complexity", async () => {
  const model = { modelId: "gemini-4-hydrogen" };
  let calls = 0;
  const result = await runtimeModule.runAgent(
    {
      provider: "gemini",
      model: "gemini-4-hydrogen",
      prepare: () => ({
        request: {
          model,
          system: "system",
          prompt: "prompt",
          output: { type: "object" },
          outputMode: "structured",
        },
        validate: ({ outputMode }) => {
          assert.equal(outputMode, "legacy_fallback");
          return { kind: "accepted", value: "accepted" };
        },
        repair: () => {
          throw new Error("unexpected repair");
        },
      }),
      onAttemptStart: () => {},
      onAttemptFinish: () => {},
    },
    {
      generateText: async (options) => {
        calls += 1;
        await options.onLanguageModelCallStart({ callId: `call-${calls}` });
        if (calls === 1)
          throw new APICallError({
            message:
              "The specified schema produces a constraint that has too many states for serving.",
            url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent",
            requestBodyValues: {},
            statusCode: 400,
            responseBody: '{"error":{"status":"INVALID_ARGUMENT"}}',
            isRetryable: false,
          });
        assert.equal(options.output, undefined);
        await options.onLanguageModelCallEnd({
          callId: `call-${calls}`,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          finishReason: "stop",
          performance: { responseTimeMs: 1 },
        });
        return { text: '{"answer":"accepted"}', finishReason: "stop" };
      },
    },
  );
  assert.equal(result, "accepted");
  assert.equal(calls, 2);
});

test("falls back once for Gemini's generic INVALID_ARGUMENT response", async () => {
  const model = { modelId: "gemini-3.6-flash" };
  const events = [];
  let calls = 0;
  const result = await runtimeModule.runAgent(
    {
      provider: "gemini",
      model: "gemini-3.6-flash",
      prepare: () => ({
        request: {
          model,
          system: "system",
          prompt: "prompt",
          output: { type: "object" },
          outputMode: "structured",
        },
        validate: ({ text, structuredOutput, outputMode }) => {
          assert.equal(outputMode, "legacy_fallback");
          assert.equal(structuredOutput, undefined);
          assert.equal(text, '{"answer":"accepted"}');
          return { kind: "accepted", value: "accepted" };
        },
        repair: () => {
          throw new Error("unexpected repair");
        },
      }),
      onAttemptStart: () => {},
      onAttemptFinish: () => {},
      onTrace: (event) => events.push(event),
    },
    {
      generateText: async (options) => {
        calls += 1;
        assert.strictEqual(options.model, model);
        await options.onLanguageModelCallStart({ callId: `call-${calls}` });
        if (calls === 1) {
          assert.ok(options.output);
          throw new APICallError({
            message: "Request contains an invalid argument.",
            url: GENERATE_URL("gemini-3.6-flash"),
            requestBodyValues: {},
            statusCode: 400,
            responseBody: JSON.stringify({
              error: {
                code: 400,
                message: "Request contains an invalid argument.",
                status: "INVALID_ARGUMENT",
              },
            }),
            isRetryable: false,
          });
        }
        assert.equal(options.output, undefined);
        await options.onLanguageModelCallEnd({
          callId: `call-${calls}`,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          finishReason: "stop",
          performance: { responseTimeMs: 1 },
        });
        return { text: '{"answer":"accepted"}', finishReason: "stop" };
      },
    },
  );
  assert.equal(result, "accepted");
  assert.equal(calls, 2);
  assert.deepEqual(
    events
      .filter((event) => event.kind === "model")
      .map(({ status, outputMode, classification }) => ({
        status,
        outputMode,
        classification,
      })),
    [
      {
        status: "started",
        outputMode: "structured",
        classification: null,
      },
      {
        status: "failed",
        outputMode: "structured",
        classification: "provider_incompatible",
      },
      {
        status: "started",
        outputMode: "legacy_fallback",
        classification: null,
      },
      {
        status: "succeeded",
        outputMode: "legacy_fallback",
        classification: null,
      },
    ],
  );
});

test("generic Gemini fallback retains tools and bounds invalid responses to four calls", async () => {
  const model = { modelId: "gemini-4-hydrogen" };
  const tools = { probe: {} };
  let calls = 0;
  let validations = 0;
  const error = new APICallError({
    message: "Request contains an invalid argument.",
    url: GENERATE_URL("gemini-4-hydrogen"),
    requestBodyValues: {},
    statusCode: 400,
    responseBody: JSON.stringify({
      error: {
        code: 400,
        status: "INVALID_ARGUMENT",
        message: "Request contains an invalid argument.",
      },
    }),
    isRetryable: false,
  });
  await assert.rejects(
    runtimeModule.runAgent(
      {
        provider: "gemini",
        model: "gemini-4-hydrogen",
        prepare: () => ({
          request: {
            model,
            system: "system",
            prompt: "prompt",
            tools,
            output: { type: "object" },
            outputMode: "structured",
          },
          validate: ({ outputMode, structuredOutput }) => {
            validations += 1;
            assert.equal(outputMode, "legacy_fallback");
            assert.equal(structuredOutput, undefined);
            return { kind: "repair", reason: "invalid response" };
          },
          repair: () => ({
            model,
            system: "system",
            prompt: "repair",
            output: { type: "object" },
            outputMode: "structured",
          }),
        }),
        onAttemptStart: () => {},
        onAttemptFinish: () => {},
      },
      {
        generateText: async (options) => {
          assert.strictEqual(options.model, model);
          if (calls === 0) {
            calls += 1;
            assert.strictEqual(options.tools, tools);
            assert.ok(options.output);
            await options.onLanguageModelCallStart({ callId: "first" });
            throw error;
          }
          assert.equal(options.output, undefined);
          if (calls === 1) {
            assert.strictEqual(options.tools, tools);
            calls += 1;
            await options.onLanguageModelCallStart({ callId: "tool" });
            await options.onLanguageModelCallEnd({
              callId: "tool",
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
              finishReason: "tool-calls",
              performance: { responseTimeMs: 1 },
            });
            options.onToolExecutionEnd({
              toolCall: { toolName: "probe" },
              toolOutput: { type: "tool-result", output: {} },
            });
          }
          calls += 1;
          const callId = `call-${calls}`;
          await options.onLanguageModelCallStart({ callId });
          await options.onLanguageModelCallEnd({
            callId,
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            finishReason: "stop",
            performance: { responseTimeMs: 1 },
          });
          return { text: '{"answer":"invalid"}', finishReason: "stop" };
        },
      },
    ),
    /invalid/i,
  );
  assert.equal(calls, 4);
  assert.equal(validations, 2);
});

test("falls back for an explicit Gemini schema rejection before any tool executes", async () => {
  const model = { modelId: "gemini-3.6-flash" };
  const events = [];
  let calls = 0;
  const result = await runtimeModule.runAgent(
    {
      provider: "gemini",
      model: "gemini-3.6-flash",
      prepare: () => ({
        request: {
          model,
          system: "system",
          prompt: "prompt",
          tools: { probe: {} },
          output: { type: "object" },
          outputMode: "structured",
        },
        validate: ({ text, structuredOutput, outputMode }) => {
          assert.equal(outputMode, "legacy_fallback");
          assert.equal(structuredOutput, undefined);
          assert.equal(text, '{"answer":"accepted"}');
          return { kind: "accepted", value: "accepted" };
        },
        repair: () => {
          throw new Error("unexpected repair");
        },
      }),
      onAttemptStart: () => {},
      onAttemptFinish: () => {},
      onTrace: (event) => events.push(event),
    },
    {
      generateText: async (options) => {
        calls += 1;
        assert.strictEqual(options.model, model);
        assert.ok(options.tools?.probe);
        await options.onLanguageModelCallStart({ callId: `call-${calls}` });
        if (calls === 1) {
          assert.ok(options.output);
          throw new APICallError({
            message: "Response schema is invalid.",
            url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent",
            requestBodyValues: {},
            statusCode: 400,
            responseBody: JSON.stringify({
              error: {
                status: "INVALID_ARGUMENT",
                message: "Request contains an invalid argument.",
              },
            }),
            isRetryable: false,
          });
        }
        assert.equal(options.output, undefined);
        await options.onLanguageModelCallEnd({
          callId: `call-${calls}`,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          finishReason: "stop",
          performance: { responseTimeMs: 1 },
        });
        return { text: '{"answer":"accepted"}', finishReason: "stop" };
      },
    },
  );

  assert.equal(result, "accepted");
  assert.equal(calls, 2);
  const modelEvents = events.filter((event) => event.kind === "model");
  assert.deepEqual(
    modelEvents.map(({ status, outputMode, classification }) => ({
      status,
      outputMode,
      classification,
    })),
    [
      {
        status: "started",
        outputMode: "structured",
        classification: null,
      },
      {
        status: "failed",
        outputMode: "structured",
        classification: "provider_incompatible",
      },
      {
        status: "started",
        outputMode: "legacy_fallback",
        classification: null,
      },
      {
        status: "succeeded",
        outputMode: "legacy_fallback",
        classification: null,
      },
    ],
  );
  assert.equal(
    events.find((event) => event.kind === "outcome").outputMode,
    "legacy_fallback",
  );
});

test("does not retry generic INVALID_ARGUMENT after tools, credential errors, or on non-Gemini providers", async () => {
  for (const scenario of [
    "tool-used",
    "unrelated-error",
    "generic-auth-error",
    "schema-auth-error",
    "non-gemini",
  ]) {
    const nonGemini = scenario === "non-gemini";
    const provider = nonGemini ? "openrouter" : "gemini";
    const modelId = nonGemini ? "openai/gpt-4o" : "gemini-3.6-flash";
    const model = { modelId };
    let calls = 0;
    const googleUrl = `${GOOGLE}/v1beta/models/gemini-3.6-flash:generateContent`;
    const errorUrl = nonGemini
      ? "https://openrouter.ai/api/v1/chat/completions"
      : googleUrl;
    const error =
      scenario === "tool-used" || nonGemini
        ? new APICallError({
            message: "Request contains an invalid argument.",
            url: errorUrl,
            requestBodyValues: {},
            statusCode: 400,
            responseBody: JSON.stringify({
              error: {
                code: 400,
                status: "INVALID_ARGUMENT",
                message: "Request contains an invalid argument.",
              },
            }),
            isRetryable: false,
          })
        : new APICallError({
            message:
              scenario === "generic-auth-error"
                ? "Request contains an invalid argument."
                : scenario === "schema-auth-error"
                  ? "Invalid API key for response schema."
                  : "API key not valid. Please pass a valid API key.",
            url: googleUrl,
            requestBodyValues: {},
            statusCode: 400,
            responseBody: JSON.stringify({
              error: {
                status: "INVALID_ARGUMENT",
                message: "API key not valid. Please pass a valid API key.",
                details: [{ reason: "API_KEY_INVALID" }],
              },
            }),
            isRetryable: false,
          });
    await assert.rejects(
      runtimeModule.runAgent(
        {
          provider,
          model: modelId,
          prepare: () => ({
            request: {
              model,
              system: "system",
              prompt: "prompt",
              tools: scenario === "tool-used" ? { probe: {} } : undefined,
              output: { type: "object" },
              outputMode: "structured",
            },
            validate: () => {
              throw new Error("unexpected validation");
            },
            repair: () => {
              throw new Error("unexpected repair");
            },
          }),
          onAttemptStart: () => {},
          onAttemptFinish: () => {},
        },
        {
          generateText: async (options) => {
            calls += 1;
            assert.strictEqual(options.model, model);
            await options.onLanguageModelCallStart({ callId: "blocked" });
            if (scenario === "tool-used") {
              options.onToolExecutionEnd({
                toolCall: { toolName: "probe" },
                toolOutput: { type: "tool-result", output: {} },
              });
            }
            throw error;
          },
        },
      ),
      error,
    );
    assert.equal(calls, 1);
  }
});

test("OpenRouter Google AI Studio schema state-limit refusal with previous_errors falls back once while primary credential errors fail closed", async () => {
  const model = { modelId: "google/gemini-3.8-flash" };
  let calls = 0;
  const events = [];
  const result = await runtimeModule.runAgent(
    {
      provider: "openrouter",
      model: "google/gemini-3.8-flash",
      prepare: () => ({
        request: {
          model,
          system: "system",
          prompt: "prompt",
          tools: { probe: {} },
          output: { type: "object" },
          outputMode: "structured",
        },
        validate: ({ text, outputMode }) => ({
          kind: "accepted",
          value: { text, outputMode },
        }),
        repair: () => {
          throw new Error("unexpected repair");
        },
      }),
      onAttemptStart: () => {},
      onAttemptFinish: () => {},
      onTrace: (event) => events.push(event),
    },
    {
      generateText: async (options) => {
        calls += 1;
        await options.onLanguageModelCallStart({ callId: `or-${calls}` });
        if (calls === 1) {
          assert.ok(options.output);
          assert.ok(options.tools?.probe);
          throw new APICallError({
            message: "Provider returned error",
            url: "https://openrouter.ai/api/v1/chat/completions",
            requestBodyValues: {},
            statusCode: 400,
            responseBody: JSON.stringify({
              error: {
                message: "Provider returned error",
                code: 400,
                metadata: {
                  raw: JSON.stringify({
                    error: {
                      code: 400,
                      status: "INVALID_ARGUMENT",
                      message:
                        "The specified schema produces a constraint that has too many states for serving.",
                    },
                  }),
                  provider_name: "Google AI Studio",
                  previous_errors: [
                    {
                      code: 400,
                      message: "Provider returned error",
                      raw: JSON.stringify({
                        error: {
                          status: "INVALID_ARGUMENT",
                          message:
                            "API key not valid. Please pass a valid API key.",
                          details: [{ reason: "API_KEY_INVALID" }],
                        },
                      }),
                    },
                  ],
                },
              },
            }),
            isRetryable: false,
          });
        }
        assert.equal(options.output, undefined);
        assert.ok(options.tools?.probe);
        await options.onLanguageModelCallEnd({
          callId: `or-${calls}`,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          finishReason: "stop",
          performance: { responseTimeMs: 1 },
        });
        return { text: '{"ok":true}', finishReason: "stop" };
      },
    },
  );
  assert.equal(calls, 2);
  assert.equal(result.outputMode, "legacy_fallback");
  assert.equal(
    events.find((event) => event.kind === "outcome")?.outputMode,
    "legacy_fallback",
  );

  let primaryAuthCalls = 0;
  const primaryAuthError = new APICallError({
    message: "Provider returned error",
    url: "https://openrouter.ai/api/v1/chat/completions",
    requestBodyValues: {},
    statusCode: 400,
    responseBody: JSON.stringify({
      error: {
        message: "Provider returned error",
        code: 400,
        metadata: {
          raw: JSON.stringify({
            error: {
              status: "INVALID_ARGUMENT",
              message: "API key not valid. Please pass a valid API key.",
              details: [{ reason: "API_KEY_INVALID" }],
            },
          }),
        },
      },
    }),
    isRetryable: false,
  });
  await assert.rejects(
    runtimeModule.runAgent(
      {
        provider: "openrouter",
        model: "google/gemini-3.8-flash",
        prepare: () => ({
          request: {
            model,
            system: "system",
            prompt: "prompt",
            output: { type: "object" },
            outputMode: "structured",
          },
          validate: () => {
            throw new Error("unexpected validation");
          },
          repair: () => {
            throw new Error("unexpected repair");
          },
        }),
        onAttemptStart: () => {},
        onAttemptFinish: () => {},
      },
      {
        generateText: async () => {
          primaryAuthCalls += 1;
          throw primaryAuthError;
        },
      },
    ),
    (err) => err === primaryAuthError,
  );
  assert.equal(primaryAuthCalls, 1);
});

test("classifies invalid native-tool arguments in model and outcome traces", async () => {
  const model = { modelId: "same-provider-model" };
  const error = new InvalidToolInputError({
    toolName: "probe",
    toolInput: "{}",
    cause: new Error("missing required field"),
  });
  const events = [];
  await assert.rejects(
    runtimeModule.runAgent(
      {
        provider: "openrouter",
        model: "provider/model",
        prepare: () => ({
          request: {
            model,
            system: "system",
            prompt: "prompt",
            tools: { probe: {} },
            outputMode: "legacy",
          },
          validate: () => {
            throw new Error("unexpected validation");
          },
          repair: () => {
            throw new Error("unexpected repair");
          },
        }),
        onAttemptStart: () => {},
        onAttemptFinish: () => {},
        onTrace: (event) => events.push(event),
      },
      {
        generateText: async (options) => {
          await options.onLanguageModelCallStart({ callId: "invalid-tool" });
          options.onToolExecutionEnd({
            toolCall: { toolName: "probe" },
            toolOutput: { type: "tool-error", error },
          });
          throw error;
        },
      },
    ),
    error,
  );

  assert.equal(
    events.find((event) => event.kind === "tool").classification,
    "tool_input_invalid",
  );
  assert.equal(
    events.find((event) => event.kind === "model" && event.status === "failed")
      .classification,
    "tool_input_invalid",
  );
  assert.equal(
    events.find((event) => event.kind === "outcome").classification,
    "tool_input_invalid",
  );
});

test("narrator validation distinguishes malformed JSON from invalid response shape", async () => {
  const { createNarratorHarness } = await server.ssrLoadModule(
    "/server/agent/harness.ts",
  );
  const harness = createNarratorHarness({
    input: makeInput(),
    searchMemory: async () => [],
    signal: new AbortController().signal,
  });
  const validate = (text) =>
    harness.validate({
      text,
      structuredOutputError: false,
      finishReason: "stop",
      outputMode: "legacy",
    });
  assert.equal(validate('{"narrative":').classification, "json_syntax_invalid");
  assert.equal(
    validate('{"narrative":42}').classification,
    "response_schema_invalid",
  );
  assert.equal(
    validate('```json\n{"narrative":"Hello.","effects":[]}\n```').kind,
    "accepted",
  );
});

test("missing structured output repairs rather than accepting valid raw JSON", async () => {
  const model = { modelId: "same-provider-model" };
  const events = [];
  let calls = 0;
  let validations = 0;
  const value = await runtimeModule.runAgent(
    {
      provider: "openrouter",
      model: "provider/model",
      prepare: () => ({
        request: {
          model,
          system: "system",
          prompt: "prompt",
          output: { type: "object" },
          outputMode: "structured",
        },
        validate: ({ structuredOutput }) => {
          validations += 1;
          assert.deepEqual(structuredOutput, { answer: "repaired" });
          return { kind: "accepted", value: structuredOutput.answer };
        },
        repair: () => ({
          model,
          system: "system",
          prompt: "repair",
          output: { type: "object" },
          outputMode: "structured",
        }),
      }),
      onAttemptStart: () => {},
      onAttemptFinish: () => {},
      onTrace: (event) => events.push(event),
    },
    {
      generateText: async (options) => {
        calls += 1;
        await options.onLanguageModelCallStart({ callId: `missing-${calls}` });
        await options.onLanguageModelCallEnd({
          callId: `missing-${calls}`,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          finishReason: "stop",
          performance: { responseTimeMs: 1 },
        });
        if (calls === 1) {
          return {
            text: '{"answer":"must-not-accept"}',
            finishReason: "stop",
            get output() {
              throw new NoOutputGeneratedError();
            },
          };
        }
        return {
          text: "",
          output: { answer: "repaired" },
          finishReason: "stop",
        };
      },
    },
  );
  assert.equal(value, "repaired");
  assert.equal(validations, 1);
  assert.equal(calls, 2);
  assert.equal(
    events.find(
      (event) => event.kind === "validation" && event.status === "rejected",
    ).classification,
    undefined,
  );
});

test("structured SDK failures distinguish JSON syntax, schema, and unknown causes", async () => {
  const output = Output.object({ schema: z.object({ answer: z.string() }) });
  for (const [text, expected] of [
    ['{"answer":', "json_syntax_invalid"],
    ['{"answer":42}', "response_schema_invalid"],
  ]) {
    const events = [];
    let calls = 0;
    await runtimeModule.runAgent(
      {
        provider: "openrouter",
        model: "fixture",
        prepare: () => ({
          request: { model: {}, system: "", prompt: "", output },
          validate: ({ structuredOutput }) => ({
            kind: "accepted",
            value: structuredOutput,
          }),
          repair: () => ({ model: {}, system: "", prompt: "", output }),
        }),
        onAttemptStart: () => {},
        onAttemptFinish: () => {},
        onTrace: (event) => events.push(event),
      },
      {
        generateText: async (options) => {
          calls += 1;
          await options.onLanguageModelCallStart({ callId: `${calls}` });
          const current = calls === 1 ? text : '{"answer":"ok"}';
          const value = await output.parseCompleteOutput(
            { text: current },
            { response: {}, usage: {}, finishReason: "stop" },
          );
          return { text: current, output: value, finishReason: "stop" };
        },
      },
    );
    assert.equal(
      events.find(
        (event) => event.kind === "validation" && event.status === "rejected",
      ).classification,
      expected,
    );
  }
});

test("narrator finalization respects structured mode and validates fallback semantics", async () => {
  const { createNarratorHarness } = await server.ssrLoadModule(
    "/server/agent/harness.ts",
  );
  const harness = createNarratorHarness({
    input: makeInput(),
    searchMemory: async () => [],
    signal: new AbortController().signal,
  });
  const valid = {
    narrative: "The rain eases.",
    effects: [],
    world: null,
    choices: [],
  };
  const validate = (
    outputMode,
    text,
    structuredOutput,
    structuredOutputError = false,
  ) =>
    harness.validate({
      outputMode,
      text,
      structuredOutput,
      structuredOutputError,
      finishReason: "stop",
    });
  assert.equal(validate("structured", "not JSON", valid).kind, "accepted");
  assert.equal(
    validate("structured", JSON.stringify(valid), undefined, true).kind,
    "repair",
  );
  assert.equal(
    validate("legacy_fallback", JSON.stringify(valid)).kind,
    "accepted",
  );
  const invalid = {
    ...valid,
    effects: [
      {
        type: "RESOURCE_CHANGE",
        target: "missing",
        operation: "ADD",
        value: 1,
      },
    ],
  };
  assert.equal(
    validate("legacy_fallback", JSON.stringify(invalid)).classification,
    "effect_id_invalid",
  );
});

test("legacy output mode validates response text instead of the SDK output field", async () => {
  const model = { modelId: "custom-model" };
  const generated = {
    text: JSON.stringify({
      narrative: "The ferry bell rings.",
      effects: [],
      world: null,
      choices: [],
    }),
    output: "SDK legacy output",
    finishReason: "stop",
  };
  const value = await runtimeModule.runAgent(
    {
      provider: "custom",
      model: "fixture/model",
      prepare: () => ({
        request: {
          model,
          system: "system",
          prompt: "prompt",
          outputMode: "legacy",
        },
        validate: ({ text, structuredOutput, structuredOutputError }) => {
          assert.equal(structuredOutput, undefined);
          assert.equal(structuredOutputError, false);
          assert.match(text, /The ferry bell rings/);
          return { kind: "accepted", value: "parsed-from-legacy-text" };
        },
        repair: () => {
          throw new Error("unexpected repair");
        },
      }),
      onAttemptStart: () => {},
      onAttemptFinish: () => {},
    },
    {
      generateText: async (options) => {
        await options.onLanguageModelCallStart({ callId: "legacy-text" });
        return generated;
      },
    },
  );
  assert.equal(value, "parsed-from-legacy-text");
});

function lengthReply(text) {
  return {
    candidates: [
      {
        content: { role: "model", parts: [{ text }] },
        finishReason: "MAX_TOKENS",
        index: 0,
      },
    ],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 },
  };
}

test("provider tool schemas preserve nullable or optional NPC IDs and authorization", async () => {
  const { createNarratorHarness } = await server.ssrLoadModule(
    "/server/agent/harness.ts",
  );
  for (const provider of ["gemini", "openrouter", "custom"]) {
    const harness = createNarratorHarness({
      input: makeInput({
        session: makeSession(provider),
        playerAction: "I ask Aiko.",
      }),
      searchMemory: async () => [],
      signal: new AbortController().signal,
    });
    for (const [name, input] of [
      ["search_memory", { query: "rain" }],
      ["run_check", { attributeId: "charm", difficulty: 5, mode: "OFF" }],
    ]) {
      const tool = harness.tools[name];
      const schema = z.toJSONSchema(tool.inputSchema);
      assert.equal(tool.strict, provider === "gemini");
      assert.equal(schema.required.includes("npcId"), provider === "gemini");
      assert.equal(
        tool.inputSchema.safeParse(input).success,
        provider !== "gemini",
      );
      assert.equal(
        tool.inputSchema.safeParse({ ...input, npcId: null }).success,
        true,
      );
      assert.equal(
        tool.inputSchema.safeParse({ ...input, npcId: 42 }).success,
        false,
      );
    }
    assert.deepEqual(
      await harness.tools.search_memory.execute({
        query: "rain",
        npcId: "other",
      }),
      [],
    );
    assert.throws(
      () =>
        harness.tools.run_check.execute({
          attributeId: "charm",
          difficulty: 5,
          mode: "OFF",
          npcId: "other",
        }),
      /server-selected interlocutor/,
    );
  }
});

test("OpenRouter adapter executes omitted NPC IDs using locally authorized scope", async () => {
  const { createNarratorHarness } = await server.ssrLoadModule(
    "/server/agent/harness.ts",
  );
  for (const [name, args] of [
    ["search_memory", { query: "rain" }],
    ["run_check", { attributeId: "charm", difficulty: 5, mode: "OFF" }],
  ]) {
    const searches = [];
    const harness = createNarratorHarness({
      input: makeInput({
        session: makeSession("openrouter"),
        playerAction: "I ask Aiko.",
      }),
      searchMemory: async (_query, options) => {
        searches.push(options);
        return [];
      },
      signal: new AbortController().signal,
    });
    const requests = [];
    const model = createOpenRouter({
      apiKey: "fixture",
      fetch: async (_input, init) => {
        requests.push(JSON.parse(String(init.body)));
        return jsonResponse({
          id: "fixture",
          object: "chat.completion",
          created: 0,
          model: "fixture",
          choices: [
            {
              index: 0,
              finish_reason: requests.length === 1 ? "tool_calls" : "stop",
              message:
                requests.length === 1
                  ? {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "call-1",
                          type: "function",
                          function: { name, arguments: JSON.stringify(args) },
                        },
                      ],
                    }
                  : { role: "assistant", content: "Done." },
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      },
    }).chat("fixture/model");
    const result = await generateText({
      model,
      prompt: "Use the tool.",
      tools: { [name]: harness.tools[name] },
      stopWhen: stepCountIs(2),
      maxRetries: 0,
    });
    const declaration = requests[0].tools[0].function;
    assert.equal(declaration.strict, undefined);
    assert.equal(declaration.parameters.required.includes("npcId"), false);
    assert.equal(result.steps[0].toolResults.length, 1);
    assert.equal(result.steps[0].toolResults[0].type, "tool-result");
    assert.equal(result.text, "Done.");
    if (name === "search_memory") assert.equal(searches[0].npcId, "aiko");
  }
});

test("phase tools enforce interlocutor and inventory boundaries", async () => {
  const { createNarratorHarness } = await server.ssrLoadModule(
    "/server/agent/harness.ts",
  );
  for (const kind of ["opening", "choices", "turn"]) {
    const session = makeSession();
    session.definitionSnapshot.items.push({
      ...session.definitionSnapshot.items[0],
      id: "unheld",
    });
    const searches = [];
    const harness = createNarratorHarness({
      input: makeInput({ session, kind, playerAction: "I ask Aiko." }),
      searchMemory: async (query, options) => {
        searches.push({ query, options });
        return [
          { kind: "fact", id: "public", text: "Public", visibility: "public" },
          {
            kind: "fact",
            id: "aiko",
            text: "Aiko's",
            visibility: "private",
            knownBy: ["aiko"],
          },
          {
            kind: "fact",
            id: "other",
            text: "Other's",
            visibility: "private",
            knownBy: ["other"],
          },
        ];
      },
      signal: new AbortController().signal,
    });
    assert.deepEqual(
      Object.keys(harness.tools).sort(),
      [
        "get_item_details",
        "get_npc_details",
        "search_memory",
        ...(kind === "turn" ? ["run_check"] : []),
      ].sort(),
    );
    assert.equal(
      harness.tools.get_npc_details.execute({ npcId: "aiko" }).name,
      "Aiko",
    );
    assert.throws(
      () => harness.tools.get_npc_details.execute({ npcId: "other" }),
      /interlocutor/,
    );
    assert.equal(
      harness.tools.get_item_details.execute({ itemId: "umbrella" }).quantity,
      1,
    );
    assert.throws(
      () => harness.tools.get_item_details.execute({ itemId: "unheld" }),
      /inventory/,
    );
    assert.deepEqual(
      await harness.tools.search_memory.execute({
        query: "secret",
        npcId: "other",
      }),
      [],
    );
    assert.equal(searches.length, 0);
    const hits = await harness.tools.search_memory.execute({
      query: "secret",
      npcId: null,
    });
    assert.deepEqual(
      hits.map(({ id }) => id),
      ["public", "aiko"],
    );
    assert.equal(searches[0].options.npcId, "aiko");
  }
});

test("tool results reject oversized details and bound memory returned by a search", async () => {
  const { createNarratorHarness } = await server.ssrLoadModule(
    "/server/agent/harness.ts",
  );
  const session = makeSession();
  const harness = createNarratorHarness({
    input: makeInput({ session, playerAction: "I ask Aiko." }),
    searchMemory: async () =>
      Array.from({ length: 8 }, (_, index) => ({
        kind: "fact",
        id: `fact-${index}`,
        text: "x".repeat(5000),
        visibility: "public",
        createdAt: "2026-10-01T00:00:00.000Z",
      })),
    signal: new AbortController().signal,
  });
  session.definitionSnapshot.items[0].description = "x".repeat(4001);
  assert.throws(
    () => harness.tools.get_item_details.execute({ itemId: "umbrella" }),
    /Item detail melebihi batas 4000/,
  );
  session.definitionSnapshot.npcs[0].privateKnowledge = Array(12).fill(
    "x".repeat(500),
  );
  assert.throws(
    () => harness.tools.get_npc_details.execute({ npcId: "aiko" }),
    /NPC detail melebihi batas 4000/,
  );
  const hits = await harness.tools.search_memory.execute({
    query: "rain",
    npcId: null,
  });
  assert.ok(hits.length > 0 && hits.length <= 5);
  assert.ok(JSON.stringify(hits).length <= 4000);
  assert.ok(hits[0].text.length < 5000);
});

test("tool execution enforces server-owned scope across providers and phases", async () => {
  const { createNarratorHarness } = await server.ssrLoadModule(
    "/server/agent/harness.ts",
  );
  for (const provider of ["gemini", "openrouter", "custom"]) {
    for (const kind of ["opening", "choices", "turn"]) {
      const session = makeSession(provider);
      session.definitionSnapshot.npcs = [];
      session.state.world.activeCharacters = ["player"];
      const searches = [];
      const harness = createNarratorHarness({
        input: makeInput({ session, kind, playerAction: "I wait alone." }),
        searchMemory: async (query, options) => {
          searches.push({ query, options });
          return [
            {
              kind: "fact",
              id: "public",
              text: "public",
              visibility: "public",
            },
            {
              kind: "fact",
              id: "player",
              text: "player",
              visibility: "private",
              knownBy: ["player"],
            },
            {
              kind: "fact",
              id: "npc",
              text: "secret",
              visibility: "private",
              knownBy: ["aiko"],
            },
          ];
        },
        signal: new AbortController().signal,
      });
      for (const [name, valid] of [
        ["search_memory", { query: "rain", npcId: null }],
        ["get_npc_details", { npcId: "aiko" }],
        ["get_item_details", { itemId: "umbrella" }],
        ...(kind === "turn"
          ? [
              [
                "run_check",
                {
                  attributeId: "charm",
                  difficulty: 5,
                  mode: "OFF",
                  npcId: null,
                },
              ],
            ]
          : []),
      ]) {
        for (const field of [
          "sessionId",
          "session",
          "actor",
          "revision",
          "credentials",
          "apiKey",
        ]) {
          await assert.rejects(
            async () =>
              harness.tools[name].execute({ ...valid, [field]: "foreign" }),
            undefined,
            `${provider}/${kind}/${name}/${field}`,
          );
        }
      }
      assert.deepEqual(
        await harness.tools.search_memory.execute({
          query: "rain",
          npcId: "aiko",
        }),
        [],
      );
      assert.equal(searches.length, 0);
      const hits = await harness.tools.search_memory.execute({
        query: "rain",
        npcId: null,
      });
      assert.deepEqual(
        hits.map(({ id }) => id),
        ["public", "player"],
      );
      assert.equal(searches[0].options.npcId, undefined);
      assert.throws(
        () => harness.tools.get_npc_details.execute({ npcId: "aiko" }),
        /interlocutor/,
      );
      if (kind === "turn") {
        assert.throws(
          () =>
            harness.tools.run_check.execute({
              attributeId: "charm",
              difficulty: 5,
              mode: "OFF",
              npcId: "aiko",
            }),
          /server-selected interlocutor/,
        );
      }
    }
  }
});

test("memory results share a bounded envelope across repeated searches", async () => {
  const { createNarratorHarness } = await server.ssrLoadModule(
    "/server/agent/harness.ts",
  );
  const harness = createNarratorHarness({
    input: makeInput({ playerAction: "I ask Aiko." }),
    searchMemory: async () => [
      {
        kind: "fact",
        id: "escaped",
        text: '"\\'.repeat(300),
        visibility: "public",
        createdAt: "2026-10-01",
      },
    ],
    signal: new AbortController().signal,
  });
  const first = await harness.tools.search_memory.execute({
    query: "rain",
    npcId: null,
  });
  const second = await harness.tools.search_memory.execute({
    query: "rain",
    npcId: null,
  });
  assert.ok(first.length > 0);
  assert.ok(
    JSON.stringify(first).length + JSON.stringify(second).length <= 4000,
  );
  assert.ok(first.length + second.length <= 5);
});

test("legacy context estimators keep their input receiver", () => {
  let calls = 0;
  const input = makeInput({
    estimateTokens(chars, provider, model) {
      assert.equal(this, input);
      assert.equal(provider, this.session.ai.provider);
      assert.equal(model, this.session.ai.model);
      calls++;
      return { approximateTokens: Math.ceil(chars / 3), method: "legacy" };
    },
  });
  const { telemetry } = contextModule.buildNarratorContext(input);
  assert.ok(calls > 0);
  assert.equal(
    telemetry.approximateTokens,
    Math.ceil(telemetry.contextChars / 3),
  );
  assert.equal(telemetry.tokenEstimateMethod, "legacy");
});

test("zoom trims to the current token budget with one sizing snapshot and a fresh admission snapshot", async () => {
  const { createNarratorHarness } = await server.ssrLoadModule(
    "/server/agent/harness.ts",
  );
  const input = makeInput();
  const initial = contextModule.buildNarratorContext(input).telemetry;
  const tokenLimit = initial.contextChars + 2000;
  const node = {
    id: "root",
    level: 1,
    sourceFromSeq: 0,
    sourceToSeq: 15,
    summary: "root",
    visibility: "public",
    knownBy: [],
  };
  const children = Array.from({ length: 8 }, (_, i) => ({
    ...node,
    id: `c${i}`,
    level: 0,
    summary: "c".repeat(400),
  }));
  const leaves = children.map((child, i) => ({
    ...child,
    id: `l${i}`,
    category: "event",
    content: "l".repeat(350),
  }));
  let charsPerToken = 4;
  const snapshots = [];
  const harness = createNarratorHarness({
    input: {
      ...input,
      contextPolicy: {
        ...contextModule.DEFAULT_CONTEXT_POLICY,
        maxContextTokens: tokenLimit,
      },
      createTokenEstimator() {
        const ratio = charsPerToken;
        snapshots.push(ratio);
        return (chars) => ({
          approximateTokens: Math.ceil(chars / ratio),
          method: "fixture",
        });
      },
    },
    searchMemory: async () => [],
    zoomMemory: () => ({ node, children, leaves }),
    signal: new AbortController().signal,
  });
  const before = harness.getTelemetry();
  // A new observation arrived after building the initial narrator context.
  charsPerToken = 1;
  const result = await harness.tools.zoom_memory.execute({ nodeId: "root" });
  assert.deepEqual(snapshots, [4, 1, 1]);
  const projected = children.map(
    ({ id, level, sourceFromSeq, sourceToSeq, summary }) => ({
      nodeId: id,
      level,
      sourceFromSeq,
      sourceToSeq,
      summary,
      canZoom: false,
    }),
  );
  assert.deepEqual(result, {
    node: {
      nodeId: "root",
      level: 1,
      sourceFromSeq: 0,
      sourceToSeq: 15,
      summary: "root",
    },
    children: projected.slice(0, 3),
    leaves: [],
  });
  const chars = JSON.stringify(result).length;
  assert.ok(before.contextChars + chars <= tokenLimit);
  assert.ok(
    before.contextChars +
      JSON.stringify({ ...result, children: projected.slice(0, 4) }).length >
      tokenLimit,
  );
  assert.deepEqual(harness.getTelemetry(), {
    ...before,
    contextChars: before.contextChars + chars,
    approximateTokens: before.contextChars + chars,
    sections: {
      ...before.sections,
      toolResults: { chars, count: 1, omitted: 0 },
    },
    toolCalls: 1,
  });
});

test("failed result inclusion restores the reserved memory budget", async () => {
  const { createNarratorHarness } = await server.ssrLoadModule(
    "/server/agent/harness.ts",
  );
  let rejectResult = false;
  const limits = [];
  const harness = createNarratorHarness({
    input: makeInput({
      playerAction: "I ask Aiko.",
      // A completed observation can change calibration while a tool awaits I/O.
      createTokenEstimator() {
        const overflow = rejectResult;
        return (chars) => ({
          approximateTokens: overflow ? 1_000_000 : Math.ceil(chars / 4),
          method: "fixture",
        });
      },
    }),
    searchMemory: async (_query, options) => {
      limits.push(options.limit);
      if (limits.length === 1) rejectResult = true;
      return [
        {
          kind: "fact",
          id: "one",
          text: "one",
          visibility: "public",
          createdAt: "2026-10-01",
        },
      ];
    },
    signal: new AbortController().signal,
  });
  await assert.rejects(() =>
    harness.tools.search_memory.execute({ query: "rain", npcId: null }),
  );
  rejectResult = false;
  await harness.tools.search_memory.execute({ query: "rain", npcId: null });
  assert.deepEqual(limits, [5, 5]);
});

function toolReply(name, args, { thoughtSignature, usage } = {}) {
  return {
    candidates: [
      {
        content: {
          role: "model",
          parts: [
            {
              functionCall: {
                name,
                args:
                  name === "search_memory" || name === "run_check"
                    ? { npcId: null, ...args }
                    : args,
              },
              ...(thoughtSignature ? { thoughtSignature } : {}),
            },
          ],
        },
        finishReason: "STOP",
        index: 0,
      },
    ],
    usageMetadata: {
      ...(usage ?? { promptTokenCount: 100, candidatesTokenCount: 10 }),
    },
  };
}

function cacheCreateReply(expireAt, tokenCount = 42) {
  return {
    name: `cachedContents/${randomUUID().replaceAll("-", "")}`,
    expireTime: new Date(expireAt).toISOString(),
    ...(tokenCount === null
      ? {}
      : { usageMetadata: { totalTokenCount: tokenCount } }),
  };
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function staticParts(prompt, system, extra = {}) {
  return {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    systemInstruction: { parts: [{ text: system }] },
    tools: [
      {
        functionDeclarations: [
          {
            name: "search_memory",
            description: "search",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
    ],
    toolConfig: { functionCallingConfig: { mode: "AUTO" } },
    generationConfig: { maxOutputTokens: 4096 },
    ...extra,
  };
}

function makeContext(overrides = {}) {
  return {
    system: "SYSTEM PROMPT with private lighthouse secret.",
    prompt: JSON.stringify({
      kind: "turn",
      playerAction: "I offer Aiko my umbrella.",
      context: {
        game: { title: "Kedai Senja" },
        scenario: { setting: "Kedai kecil." },
        player: { name: "Ren" },
        state: { facts: { public: [] } },
      },
      recentMessages: [],
    }),
    stablePrompt: JSON.stringify({
      format: "fworld-knowledge-v1",
      context: {
        game: { title: "Kedai Senja" },
        scenario: { setting: "Kedai kecil." },
        player: { name: "Ren" },
      },
    }),
    dynamicPrompt: JSON.stringify({
      kind: "turn",
      playerAction: "I offer Aiko my umbrella.",
      context: {
        state: { facts: { public: [] } },
        knowledgeFormat: "fworld-knowledge-v1",
      },
      recentMessages: [],
    }),
    audience: { kind: "player" },
    telemetry: {
      contextChars: 0,
      approximateTokens: 0,
      tokenEstimateMethod: "test",
      sections: {},
      selectedLoreIds: [],
      omissions: [],
      toolCalls: 0,
      repairs: 0,
    },
    ...overrides,
  };
}

function transport(handler) {
  const generated = [];
  const created = [];
  const fetchImpl = async (input, init) => {
    const url = typeof input === "string" ? input : String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    if (url === CACHE_URL) {
      created.push({ body, init });
      return handler.create(body, created.length, init);
    }
    if (url.includes(":generateContent")) {
      generated.push({ url, body, init });
      return handler.generate(body, generated.length, init);
    }
    throw new Error(`unexpected request ${url}`);
  };
  return { fetch: fetchImpl, generated, created };
}

function clientWith(
  handler,
  { now = () => Date.now(), mode = "explicit" } = {},
) {
  const fake = transport(handler);
  const client = new cacheModule.GeminiContextCache({
    mode,
    fetch: fake.fetch,
    now,
  });
  return { client, ...fake };
}

const DEFAULT_SCOPE = {};

async function acquire(
  client,
  {
    scope = DEFAULT_SCOPE,
    model = "gemini-4-hydrogen",
    apiKey = "cache-test-key",
    context = makeContext(),
    sessionId = "session-1",
    audience = context.audience,
    lorebookRefs = [],
    body = staticParts(context.prompt, context.system),
    signal = new AbortController().signal,
    onTrace,
  } = {},
) {
  const wrapper = client.fetchFor({
    provider: "gemini",
    databaseScope: scope,
    sessionId,
    audience,
    lorebookRefs,
    model,
    apiKey,
    context,
    signal,
    ...(onTrace ? { onTrace } : {}),
  });
  assert.ok(wrapper, "explicit cache should return a fetch wrapper");
  const response = await wrapper(GENERATE_URL(model), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  return response;
}

test("stable knowledge is partitioned without actor-private or undiscovered data", () => {
  const session = makeSession();
  const undiscovered = {
    id: "lore:undiscovered-secret",
    kind: "secret",
    name: "Undiscovered secret",
    aliases: [],
    summary: "Canonical undiscovered summary.",
    body: "Canonical undiscovered body text.",
    tags: [],
    visibility: "discovery",
    metadata: { discoverAt: ["loc:elsewhere"] },
    provenance: { sourceId: "test" },
  };
  const handle = "discovery-candidate:opaque-handle";
  const context = contextModule.buildNarratorContext(
    {
      session,
      history: [
        {
          id: "m-1",
          sessionId: session.id,
          turnId: "t-1",
          sequence: 0,
          role: "PLAYER",
          content: "Private history marker.",
          visibility: "private",
          knownBy: [],
          createdAt: "2026-10-01T00:00:00.000Z",
        },
      ],
      kind: "turn",
      playerAction: "I look around the cafe.",
      lore: [undiscovered],
    },
    new Map([[undiscovered.id, handle]]),
    new Map([[handle, undiscovered.id]]),
  );
  const stable = JSON.parse(context.stablePrompt);
  const dynamic = JSON.parse(context.dynamicPrompt);
  const full = JSON.parse(context.prompt);
  assert.deepEqual(stable, {
    format: "fworld-knowledge-v1",
    context: {
      game: full.context.game,
      scenario: full.context.scenario,
      player: full.context.player,
    },
  });
  assert.equal(dynamic.knowledgeFormat, undefined);
  assert.equal(dynamic.context.knowledgeFormat, "fworld-knowledge-v1");
  assert.deepEqual(
    { ...dynamic.context, knowledgeFormat: undefined },
    {
      ...Object.fromEntries(
        Object.entries(full.context).filter(
          ([key]) => !["game", "scenario", "player"].includes(key),
        ),
      ),
      knowledgeFormat: undefined,
    },
  );
  for (const secret of [
    "She knows the lighthouse secret.",
    "Private history marker.",
    "Canonical undiscovered summary.",
    "Canonical undiscovered body text.",
    "lore:undiscovered-secret",
    handle,
  ]) {
    assert.equal(context.stablePrompt.includes(secret), false, secret);
  }
  assert.equal(context.dynamicPrompt.includes(handle), true);
  assert.equal(context.dynamicPrompt.includes("private-1"), false);
  assert.deepEqual(context.audience, { kind: "player" });
  assert.ok(JSON.parse(context.stablePrompt).context.player.name === "Ren");
});

test("changed turns reuse one resource while identities stay isolated", async () => {
  let clock = Date.UTC(2026, 9, 20);
  const { client, created, generated } = clientWith(
    {
      create: () => jsonResponse(cacheCreateReply(clock + 300_000)),
      generate: () => jsonResponse(textReply('{"narrative":"ok"}')),
    },
    { now: () => clock },
  );
  const scope = {};
  const first = makeContext();
  await acquire(client, { scope, context: first });
  assert.equal(created.length, 1);
  assert.equal(created[0].body.contents[0].parts[0].text, first.stablePrompt);
  assert.equal(generated[0].body.cachedContent !== undefined, true);
  assert.equal(generated[0].body.systemInstruction, undefined);
  assert.equal(generated[0].body.tools, undefined);
  assert.equal(generated[0].body.toolConfig, undefined);
  assert.equal(
    generated[0].body.contents[0].parts[0].text,
    first.dynamicPrompt,
  );
  assert.equal(generated[0].init.redirect, "error");

  const second = makeContext({
    prompt: JSON.stringify({
      kind: "turn",
      playerAction: "I step outside.",
      context: { state: { facts: { public: [] } } },
      recentMessages: [],
    }),
    dynamicPrompt: JSON.stringify({
      kind: "turn",
      playerAction: "I step outside.",
      context: {
        state: { facts: { public: [] } },
        knowledgeFormat: "fworld-knowledge-v1",
      },
      recentMessages: [],
    }),
  });
  await acquire(client, { scope, context: second });
  assert.equal(created.length, 1, "changed action/state must reuse");
  assert.equal(generated.length, 2);
  assert.match(generated[1].body.contents[0].parts[0].text, /I step outside/);
  assert.doesNotMatch(
    generated[1].body.contents[0].parts[0].text,
    /offer Aiko/,
  );

  const variants = [
    { context: makeContext({ stablePrompt: `${first.stablePrompt} ` }) },
    { context: makeContext({ system: "different system" }) },
    { model: "gemini-2.5-pro" },
    { sessionId: "session-2" },
    { audience: { kind: "npc", npcId: "aiko" } },
    { lorebookRefs: [{ packId: "pack", version: 1 }] },
    { apiKey: "rotated-key" },
    {
      body: staticParts(first.prompt, first.system, {
        tools: [
          {
            functionDeclarations: [
              {
                name: "get_item_details",
                description: "item",
                parameters: { type: "object", properties: {} },
              },
            ],
          },
        ],
      }),
    },
  ];
  for (const variant of variants) {
    const before = created.length;
    await acquire(client, {
      scope,
      context: first,
      ...variant,
    });
    assert.equal(
      created.length,
      before + 1,
      `variant must create a new resource: ${JSON.stringify(
        Object.keys(variant),
      )}`,
    );
  }
  const otherScope = {};
  const beforeScope = created.length;
  await acquire(client, { scope: otherScope, context: first });
  assert.equal(created.length, beforeScope + 1, "scope must partition");
  await acquire(client, { scope, context: first });
  assert.equal(
    created.length,
    beforeScope + 1,
    "returning to the original identity reuses",
  );
});

test("expiry, capacity, and busy reservations bypass without unsafe reuse", async () => {
  let clock = Date.UTC(2026, 9, 20);
  const { client, created, generated } = clientWith(
    {
      create: () => jsonResponse(cacheCreateReply(clock + 10_000)),
      generate: () => jsonResponse(textReply('{"narrative":"ok"}')),
    },
    { now: () => clock },
  );
  await acquire(client, { context: makeContext() });
  assert.equal(created.length, 1);
  clock += 6_000;
  await acquire(client, { context: makeContext() });
  assert.equal(created.length, 1, "inside the safety window must not reuse");
  assert.equal(generated.length, 2);
  assert.equal(generated[1].body.cachedContent, undefined);
  clock += 4_100;
  await acquire(client, { context: makeContext() });
  assert.equal(created.length, 2, "actual expiry allows a fresh resource");

  let capacityClock = Date.UTC(2026, 9, 21);
  const capacity = clientWith(
    {
      create: () => jsonResponse(cacheCreateReply(capacityClock + 300_000)),
      generate: () => jsonResponse(textReply('{"narrative":"ok"}')),
    },
    { now: () => capacityClock },
  );
  for (let index = 0; index < 32; index += 1) {
    await acquire(capacity.client, {
      context: makeContext({
        stablePrompt: JSON.stringify({ index, format: "fworld-knowledge-v1" }),
      }),
    });
  }
  assert.equal(capacity.created.length, 32);
  await acquire(capacity.client, {
    context: makeContext({
      stablePrompt: JSON.stringify({
        index: 32,
        format: "fworld-knowledge-v1",
      }),
    }),
  });
  assert.equal(capacity.created.length, 32, "capacity must not create");
  assert.equal(capacity.generated.at(-1).body.cachedContent, undefined);

  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const busy = clientWith({
    create: async () => {
      await gate;
      return jsonResponse(cacheCreateReply(Date.now() + 300_000));
    },
    generate: () => jsonResponse(textReply('{"narrative":"ok"}')),
  });
  const pending = acquire(busy.client, { context: makeContext() });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(busy.created.length, 1);
  await acquire(busy.client, { context: makeContext() });
  assert.equal(
    busy.created.length,
    1,
    "concurrent acquisition must not create",
  );
  assert.equal(busy.generated.length, 1);
  assert.equal(busy.generated[0].body.cachedContent, undefined);
  release();
  await pending;
  assert.equal(busy.created.length, 1);

  let attempts = 0;
  const failing = clientWith({
    create: () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError("network down");
      return jsonResponse(cacheCreateReply(Date.now() + 300_000));
    },
    generate: () => jsonResponse(textReply('{"narrative":"ok"}')),
  });
  await assert.rejects(
    acquire(failing.client, { context: makeContext() }),
    (error) => error instanceof cacheModule.ContextCacheError,
  );
  assert.equal(attempts, 1);
  await acquire(failing.client, { context: makeContext() });
  assert.equal(attempts, 2, "a failed reservation must not poison later runs");
});

test("provider_rejected creates are negatively cached but other failures fail closed", async () => {
  const traces = [];
  let creates = 0;
  const onTrace = (event) => traces.push(event);
  const rejected = clientWith({
    create: () => {
      creates += 1;
      return new Response("provider rejected cache size", { status: 400 });
    },
    generate: () => jsonResponse(textReply('{"narrative":"ok"}')),
  });
  const context = makeContext();
  await acquire(rejected.client, { context, onTrace });
  assert.equal(creates, 1);
  assert.equal(rejected.generated.length, 1);
  assert.equal(
    rejected.generated[0].body.contents[0].parts[0].text,
    context.prompt,
    "provider rejection must send the original body",
  );
  assert.equal(rejected.generated[0].body.cachedContent, undefined);
  await acquire(rejected.client, { context, onTrace });
  assert.equal(creates, 1, "negative result must be reused");
  assert.ok(
    traces.filter(
      (event) =>
        event.kind === "cache" &&
        event.operation === "bypass" &&
        event.reason === "provider_rejected",
    ).length >= 2,
  );

  const failureModes = [
    async () => jsonResponse({ unexpected: true }),
    async () => new Response("nope", { status: 401 }),
    async () => new Response("nope", { status: 500 }),
    async () => {
      throw new TypeError("fetch failed");
    },
  ];
  for (const mode of failureModes) {
    const failing = clientWith({
      create: mode,
      generate: () => jsonResponse(textReply('{"narrative":"ok"}')),
    });
    await assert.rejects(
      acquire(failing.client, { context: makeContext() }),
      (error) => error instanceof cacheModule.ContextCacheError,
    );
    assert.equal(failing.generated.length, 0);
  }

  let generationCalls = 0;
  const failureTraces = [];
  const cachedFailure = clientWith({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
    generate: () => {
      generationCalls += 1;
      return new Response("broken", { status: 500 });
    },
  });
  const response = await acquire(cachedFailure.client, {
    context: makeContext(),
    onTrace: (event) => failureTraces.push(event),
  });
  assert.equal(response.status, 500);
  assert.equal(generationCalls, 1, "cached failures must not be retried");
  assert.ok(
    failureTraces.some(
      (event) => event.kind === "cache" && event.operation === "invalidate",
    ),
  );
  await acquire(cachedFailure.client, { context: makeContext() });
  assert.equal(
    cachedFailure.created.length,
    1,
    "invalidated resources stay occupied until expiry",
  );
  assert.equal(cachedFailure.generated[1].body.cachedContent, undefined);
});

test("cache creation cancelled by the run signal is not installed", async () => {
  let releaseCreation;
  const gate = new Promise((resolve) => {
    releaseCreation = resolve;
  });
  let signal;
  const gated = clientWith({
    create: async () => {
      await gate;
      return jsonResponse(cacheCreateReply(Date.now() + 300_000));
    },
    generate: () => jsonResponse(textReply('{"narrative":"ok"}')),
  });
  const controller = new AbortController();
  signal = controller.signal;
  const pending = acquire(gated.client, { context: makeContext(), signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error("cancelled"));
  releaseCreation();
  await assert.rejects(
    pending,
    (error) => error instanceof cacheModule.ContextCacheError,
  );
  await acquire(gated.client, { context: makeContext() });
  assert.equal(
    gated.created.length,
    1,
    "an aborted creation cannot be reused or recreated before expiry",
  );
  assert.equal(gated.generated[0].body.cachedContent, undefined);
});

async function withGlobalFetch(fetchImpl, run) {
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

function createCacheTransport({ create, generate, now = () => Date.now() }) {
  const fake = transport({ create, generate });
  const client = new cacheModule.GeminiContextCache({
    mode: "explicit",
    fetch: fake.fetch,
    now,
  });
  return { client, ...fake };
}

test("tool continuations use one cached resource but keep local tool authority", async () => {
  const searchCalls = [];
  const attempts = [];
  let telemetry;
  const cache = createCacheTransport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000, 64)),
    generate: (_body, call) =>
      jsonResponse(
        call === 1
          ? toolReply(
              "search_memory",
              { query: "lighthouse" },
              {
                thoughtSignature: "sig-abc",
                usage: { promptTokenCount: 1_000, candidatesTokenCount: 10 },
              },
            )
          : textReply(
              JSON.stringify({
                narrative: "The lamp glows over the harbour.",
                effects: [],
              }),
              {
                promptTokenCount: 500,
                candidatesTokenCount: 20,
                cachedContentTokenCount: 400,
                thoughtsTokenCount: 5,
              },
            ),
      ),
  });
  const session = makeSession();
  const result = await agent.runNarrator(
    makeInput({
      session,
      playerAction: "I ask Aiko about the lighthouse.",
      searchMemory: async (query, options) => {
        searchCalls.push({ query, options });
        return [
          {
            kind: "fact",
            id: "fact-1",
            text: "The lighthouse keeper left a note.",
            visibility: "public",
            knownBy: ["player", "aiko"],
            createdAt: "2026-10-01T00:00:00.000Z",
          },
        ];
      },
      onAttemptFinish: (event) => attempts.push(event),
      onContext: (value) => {
        telemetry = value;
      },
      contextCache: { client: cache.client, databaseScope: {} },
    }),
    {
      generateText: undefined,
    },
  );
  assert.equal(result.response.narrative, "The lamp glows over the harbour.");
  assert.equal(searchCalls.length, 1);
  assert.equal(searchCalls[0].query, "lighthouse");
  assert.equal(searchCalls[0].options.npcId, "aiko");
  assert.ok(searchCalls[0].options.signal);
  assert.equal(cache.created.length, 1);
  assert.equal(cache.generated.length, 2);
  const first = cache.generated[0].body;
  assert.equal(typeof first.cachedContent, "string");
  assert.equal(first.systemInstruction, undefined);
  assert.equal(first.tools, undefined);
  assert.equal(first.toolConfig, undefined);
  const firstText = first.contents[0].parts[0].text;
  assert.match(firstText, /I ask Aiko about the lighthouse/);
  assert.doesNotMatch(firstText, /Kedai Senja|Kedai kecil|Hujan turun/);
  const stableBody = cache.created[0].body.contents[0].parts[0].text;
  assert.match(stableBody, /Kedai Senja/);
  assert.doesNotMatch(stableBody, /Aiko|lighthouse secret|umbrella|I ask Aiko/);
  const continuation = cache.generated[1].body;
  assert.equal(continuation.cachedContent, first.cachedContent);
  assert.match(JSON.stringify(continuation.contents), /search_memory/);
  assert.match(JSON.stringify(continuation.contents), /sig-abc/);
  assert.equal(attempts.length, 2);
  assert.deepEqual(
    {
      step: attempts[0].step,
      usage: attempts[0].usage,
      cached: attempts[0].cachedInputTokens,
      reasoning: attempts[0].reasoningTokens,
      finishReason: attempts[0].finishReason,
    },
    {
      step: 1,
      usage: { inputTokens: 1_000, outputTokens: 10, totalTokens: 1_010 },
      cached: null,
      reasoning: null,
      finishReason: "tool-calls",
    },
  );
  assert.deepEqual(
    {
      step: attempts[1].step,
      usage: attempts[1].usage,
      cached: attempts[1].cachedInputTokens,
      reasoning: attempts[1].reasoningTokens,
      finishReason: attempts[1].finishReason,
    },
    {
      step: 2,
      usage: { inputTokens: 500, outputTokens: 25, totalTokens: 525 },
      cached: 400,
      reasoning: 5,
      finishReason: "stop",
    },
  );
  assert.ok(telemetry.trace.events.some((event) => event.kind === "tool"));
  assert.ok(
    telemetry.trace.events.some(
      (event) =>
        event.kind === "cache" &&
        event.operation === "create" &&
        event.tokenCount === 64,
    ),
  );
  assert.ok(
    telemetry.trace.events.some(
      (event) => event.kind === "cache" && event.operation === "reuse",
    ),
  );
  assert.equal(
    telemetry.trace.events.some(
      (event) => event.kind === "validation" && event.status === "accepted",
    ),
    true,
  );
  assert.doesNotMatch(
    JSON.stringify(telemetry.trace),
    /She knows the lighthouse secret|private-1|discovery-candidate/,
  );
});

test("SDK dispatch records invalid tool arguments on the model attempt", async () => {
  let telemetry;
  const fake = transport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
    generate: (_body, call) =>
      jsonResponse(
        call === 1
          ? toolReply("search_memory", { query: 42 })
          : textReply(
              JSON.stringify({ narrative: "The rain stops.", effects: [] }),
            ),
      ),
  });
  await withGlobalFetch(fake.fetch, () =>
    agent.runNarrator(
      makeInput({
        onContext: (value) => {
          telemetry = value;
        },
        contextCache: {
          client: new cacheModule.GeminiContextCache({ mode: "off" }),
          databaseScope: {},
        },
      }),
    ),
  );
  const classified = telemetry.trace.events.filter(
    (event) =>
      event.kind === "model" && event.classification === "tool_input_invalid",
  );
  assert.equal(classified.length, 1);
  assert.equal(classified[0].status, "succeeded");
});

test("SDK dispatch rejects unknown tools without invoking registered tools", async () => {
  let telemetry;
  let searches = 0;
  const fake = transport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
    generate: (_body, call) =>
      jsonResponse(
        call === 1
          ? toolReply("execute_command", { command: "read secrets" })
          : textReply(
              JSON.stringify({ narrative: "The rain stops.", effects: [] }),
            ),
      ),
  });
  await withGlobalFetch(fake.fetch, () =>
    agent.runNarrator(
      makeInput({
        searchMemory: async () => {
          searches += 1;
          return [];
        },
        onContext: (value) => {
          telemetry = value;
        },
        contextCache: {
          client: new cacheModule.GeminiContextCache({ mode: "off" }),
          databaseScope: {},
        },
      }),
    ),
  );
  assert.equal(searches, 0);
  assert.ok(
    telemetry.trace.events.some(
      (event) =>
        event.kind === "model" && event.classification === "tool_name_unknown",
    ),
  );
});

test("the third request disables tool calls after two tool rounds", async () => {
  const searches = [];
  const attempts = [];
  const session = makeSession();
  const fake = transport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
    generate: (_body, call) => {
      if (call === 1)
        return jsonResponse(
          toolReply("search_memory", { query: "lighthouse" }),
        );
      if (call === 2)
        return jsonResponse(
          toolReply("get_item_details", { itemId: "umbrella" }),
        );
      return jsonResponse(
        textReply(
          JSON.stringify({ narrative: "The lamp glows.", effects: [] }),
        ),
      );
    },
  });
  const result = await withGlobalFetch(fake.fetch, () =>
    agent.runNarrator(
      makeInput({
        session,
        searchMemory: async (query) => {
          searches.push(query);
          return [];
        },
        onAttemptFinish: (event) => attempts.push(event),
        contextCache: {
          client: new cacheModule.GeminiContextCache({ mode: "off" }),
          databaseScope: {},
        },
      }),
    ),
  );
  assert.equal(fake.generated.length, 3);
  assert.equal(searches.length, 1);
  assert.deepEqual(
    attempts.map((event) => event.finishReason),
    ["tool-calls", "tool-calls", "stop"],
  );
  assert.ok(fake.generated[0].body.tools?.length);
  assert.deepEqual(fake.generated[1].body.toolConfig, {
    functionCallingConfig: { mode: "VALIDATED" },
  });
  const finalBody = fake.generated[2].body;
  assert.equal(finalBody.tools, undefined);
  assert.equal(finalBody.toolConfig, undefined);
  assert.equal(finalBody.generationConfig.maxOutputTokens, 8_192);
  const finalContents = JSON.stringify(finalBody.contents);
  assert.match(finalContents, /functionResponse/);
  assert.match(finalContents, /lighthouse/);
  assert.match(finalContents, /umbrella/);
  assert.equal(result.response.narrative, "The lamp glows.");
});

test("invalid tool-followup proposals repair once with the exact check and no partial state", async () => {
  const checks = [];
  let repairBody;
  const cache = createCacheTransport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
    generate: (_body, call) => {
      if (call === 1)
        return jsonResponse(
          toolReply("run_check", {
            attributeId: "charm",
            difficulty: 5,
            mode: "NORMAL",
          }),
        );
      if (call === 2)
        return jsonResponse(
          textReply(
            JSON.stringify({
              narrative: "Aiko nods.",
              effects: [
                {
                  type: "ATTRIBUTE_CHANGE",
                  target: "missing-attribute",
                  operation: "ADD",
                  value: 1,
                },
              ],
            }),
          ),
        );
      repairBody = _body;
      return jsonResponse(
        textReply(JSON.stringify({ narrative: "Aiko waits.", effects: [] })),
      );
    },
  });
  const session = makeSession();
  const result = await withGlobalFetch(cache.fetch, () =>
    agent.runNarrator(
      makeInput({
        session,
        onAttemptFinish: (event) => checks.push(event),
        contextCache: { client: cache.client, databaseScope: {} },
      }),
    ),
  );
  assert.equal(cache.generated.length, 3);
  const repairText = repairBody.contents[0].parts[0].text;
  const repair = JSON.parse(repairText);
  assert.equal(repair.correction.exactCheckResult.attributeId, "charm");
  assert.equal(
    repair.correction.exactCheckResult.outcome,
    result.check?.outcome,
  );
  assert.match(repair.correction.reason, /missing-attribute|tidak/i);
  assert.equal(repairBody.tools, undefined);
  assert.equal(repairBody.cachedContent, undefined);
  assert.equal(result.response.narrative, "Aiko waits.");
  assert.deepEqual(result.application.applied, []);
  assert.equal(
    result.application.state.attributes.charm,
    session.state.attributes.charm,
  );
  assert.equal(result.response.effects.length, 0);
  assert.equal(checks.length, 3);
});

test("explicit cache bypasses the final no-tools step and repairs an exhausted tool turn", async () => {
  const attempts = [];
  let telemetry;
  const cache = createCacheTransport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000, 64)),
    generate: (_body, call) => {
      if (call <= 2)
        return jsonResponse(
          toolReply("search_memory", { query: "lighthouse" }),
        );
      if (call === 3) return jsonResponse(textReply("not valid json"));
      return jsonResponse(
        textReply(
          JSON.stringify({ narrative: "The lamp glows.", effects: [] }),
        ),
      );
    },
  });
  const result = await withGlobalFetch(cache.fetch, () =>
    agent.runNarrator(
      makeInput({
        session: makeSession(),
        searchMemory: async () => [],
        onAttemptFinish: (event) => attempts.push(event),
        onContext: (value) => {
          telemetry = value;
        },
        contextCache: { client: cache.client, databaseScope: {} },
      }),
    ),
  );
  assert.equal(cache.created.length, 1, "only the tool cache is created");
  assert.equal(cache.generated.length, 4);
  const first = cache.generated[0].body;
  const second = cache.generated[1].body;
  const final = cache.generated[2].body;
  const repair = cache.generated[3].body;
  assert.equal(typeof first.cachedContent, "string");
  assert.equal(second.cachedContent, first.cachedContent);
  assert.equal(final.cachedContent, undefined);
  assert.equal(final.tools, undefined);
  assert.equal(final.toolConfig, undefined);
  assert.ok(final.systemInstruction);
  // The final no-tools request keeps the full tool conversation; the fourth
  // request is the existing fresh repair (original prompt + correction).
  assert.match(JSON.stringify(final.contents), /functionResponse/);
  assert.match(JSON.stringify(final.contents), /lighthouse/);
  assert.equal(repair.cachedContent, undefined);
  assert.equal(repair.tools, undefined);
  assert.equal(repair.toolConfig, undefined);
  assert.equal(repair.generationConfig.maxOutputTokens, 8_192);
  const repairPrompt = repair.contents[0].parts[0].text;
  assert.match(repairPrompt, /correction/);
  assert.match(repairPrompt, /not valid json/);
  assert.match(repair.systemInstruction.parts[0].text, /knownNpcIdentities/);
  assert.deepEqual(
    attempts.map((event) => event.finishReason),
    ["tool-calls", "tool-calls", "stop", "stop"],
  );
  assert.equal(result.response.narrative, "The lamp glows.");
  const cacheTraces = telemetry.trace.events.filter(
    (event) => event.kind === "cache",
  );
  assert.equal(
    cacheTraces.filter(
      (event) =>
        event.operation === "bypass" && event.reason === "final_answer",
    ).length,
    1,
  );
  assert.equal(
    cacheTraces.filter(
      (event) => event.operation === "bypass" && event.reason === "repair",
    ).length,
    1,
  );
  assert.equal(
    cacheTraces.filter((event) => event.operation === "create").length,
    1,
  );
  assert.doesNotMatch(
    JSON.stringify(telemetry.trace),
    /She knows the lighthouse secret|private-1/,
  );
});

test("a rejected fourth-request repair cannot make a fifth call or commit", async () => {
  let telemetry;
  const session = makeSession();
  const before = structuredClone(session.state);
  const cache = createCacheTransport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
    generate: (_body, call) => {
      if (call <= 2)
        return jsonResponse(
          toolReply("search_memory", { query: "lighthouse" }),
        );
      return jsonResponse(textReply("not valid json"));
    },
  });
  await assert.rejects(
    withGlobalFetch(cache.fetch, () =>
      agent.runNarrator(
        makeInput({
          session,
          searchMemory: async () => [],
          onContext: (value) => {
            telemetry = value;
          },
          contextCache: { client: cache.client, databaseScope: {} },
        }),
      ),
    ),
    (error) => {
      assert.ok(error instanceof runtimeModule.NarratorResponseError);
      assert.equal(error.repairs, 1);
      assert.match(error.message, /setelah satu kali perbaikan/);
      assert.doesNotMatch(error.message, /batas permintaan run ini habis/);
      return true;
    },
  );
  assert.equal(cache.generated.length, 4);
  assert.equal(cache.created.length, 1);
  assert.equal(cache.generated[3].body.tools, undefined);
  assert.equal(cache.generated[3].body.generationConfig.maxOutputTokens, 8_192);
  assert.deepEqual(session.state, before);
  assert.equal(
    telemetry.trace.events.filter(
      (event) => event.kind === "model" && event.status === "started",
    ).length,
    4,
  );
  assert.equal(
    telemetry.trace.events.filter((event) => event.kind === "repair").length,
    1,
  );
});

test("a truncated final answer after two tool rounds is repaired by the fourth request", async () => {
  const session = makeSession();
  const fake = transport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
    generate: (_body, call) => {
      if (call <= 2)
        return jsonResponse(
          toolReply("search_memory", { query: "lighthouse" }),
        );
      if (call === 3) return jsonResponse(lengthReply('{"narrative":"'));
      return jsonResponse(
        textReply(
          JSON.stringify({ narrative: "The lamp glows.", effects: [] }),
        ),
      );
    },
  });
  const result = await withGlobalFetch(fake.fetch, () =>
    agent.runNarrator(
      makeInput({
        session,
        searchMemory: async () => [],
        contextCache: {
          client: new cacheModule.GeminiContextCache({ mode: "off" }),
          databaseScope: {},
        },
      }),
    ),
  );
  assert.equal(fake.generated.length, 4);
  const repair = fake.generated[3].body;
  assert.equal(repair.tools, undefined);
  assert.equal(repair.generationConfig.maxOutputTokens, 8_192);
  const repairPrompt = JSON.parse(repair.contents[0].parts[0].text);
  assert.match(repairPrompt.correction.reason, /output token/i);
  assert.equal(result.response.narrative, "The lamp glows.");
});

test("the final failure reason follows the last attempt", async () => {
  const runFailure = async (finalReply, repairReply) => {
    const session = makeSession();
    const before = structuredClone(session.state);
    const fake = transport({
      create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
      generate: (_body, call) => {
        if (call <= 2)
          return jsonResponse(
            toolReply("search_memory", { query: "lighthouse" }),
          );
        if (call === 3) return jsonResponse(finalReply);
        return jsonResponse(repairReply);
      },
    });
    let failure;
    await assert.rejects(
      withGlobalFetch(fake.fetch, () =>
        agent.runNarrator(
          makeInput({
            session,
            searchMemory: async () => [],
            contextCache: {
              client: new cacheModule.GeminiContextCache({ mode: "off" }),
              databaseScope: {},
            },
          }),
        ),
      ),
      (error) => {
        assert.ok(error instanceof runtimeModule.NarratorResponseError);
        failure = error;
        return true;
      },
    );
    assert.equal(fake.generated.length, 4);
    assert.deepEqual(session.state, before);
    return failure;
  };

  const repairedLength = await runFailure(
    textReply("not valid json"),
    lengthReply('{"narrative":"'),
  );
  assert.equal(repairedLength.reason, "output_limit");
  assert.match(repairedLength.message, /terpotong/);
  assert.equal(repairedLength.repairs, 1);

  const initialLength = await runFailure(
    lengthReply('{"narrative":"'),
    textReply("not valid json"),
  );
  assert.equal(initialLength.reason, "invalid");
  assert.match(initialLength.message, /setelah satu kali perbaikan/);
  assert.doesNotMatch(initialLength.message, /terpotong/);
  assert.equal(initialLength.repairs, 1);
});

test("a rejected repair retries once more within the four-request cap", async () => {
  const session = makeSession();
  const fake = transport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
    generate: (_body, call) => {
      if (call === 1)
        return jsonResponse(
          toolReply("search_memory", { query: "lighthouse" }),
        );
      return jsonResponse(textReply("not valid json"));
    },
  });
  await assert.rejects(
    withGlobalFetch(fake.fetch, () =>
      agent.runNarrator(
        makeInput({
          session,
          searchMemory: async () => [],
          contextCache: {
            client: new cacheModule.GeminiContextCache({ mode: "off" }),
            databaseScope: {},
          },
        }),
      ),
    ),
    (error) => {
      assert.ok(error instanceof runtimeModule.NarratorResponseError);
      assert.equal(error.repairs, 2);
      return true;
    },
  );
  assert.equal(fake.generated.length, 4);
});

test("a second repair within the request cap commits the turn", async () => {
  const session = makeSession();
  const badEffect = JSON.stringify({
    narrative: "Aiko tersenyum.",
    effects: [
      {
        type: "RELATIONSHIP_CHANGE",
        npcId: "aiko",
        target: "attraction",
        operation: "ADD",
        value: 1,
      },
    ],
  });
  const goodEffect = JSON.stringify({
    narrative: "Aiko tersenyum.",
    effects: [
      {
        type: "RELATIONSHIP_CHANGE",
        npcId: "aiko",
        target: "trust",
        operation: "ADD",
        value: 1,
      },
    ],
  });
  const fake = transport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
    generate: (_body, call) => {
      if (call === 1)
        return jsonResponse(
          toolReply("search_memory", { query: "lighthouse" }),
        );
      if (call <= 3) return jsonResponse(textReply(badEffect));
      return jsonResponse(textReply(goodEffect));
    },
  });
  const result = await withGlobalFetch(fake.fetch, () =>
    agent.runNarrator(
      makeInput({
        session,
        searchMemory: async () => [],
        contextCache: {
          client: new cacheModule.GeminiContextCache({ mode: "off" }),
          databaseScope: {},
        },
      }),
    ),
  );
  assert.equal(fake.generated.length, 4);
  const secondRepair = JSON.parse(
    fake.generated[3].body.contents[0].parts[0].text,
  );
  assert.match(secondRepair.correction.reason, /attraction|tidak dikenal/);
  assert.match(secondRepair.correction.reason, /Id tersedia: trust/);
  assert.equal(result.response.narrative, "Aiko tersenyum.");
  assert.equal(
    result.application.state.relationships.find(
      (entry) => entry.npcId === "aiko",
    ).values.trust,
    session.state.relationships.find((entry) => entry.npcId === "aiko").values
      .trust + 1,
  );
});

test("an already-aborted signal rejects without starting the narrator", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled before start");
  controller.abort(reason);
  let prepared = false;
  await assert.rejects(
    runtimeModule.runAgent({
      provider: "gemini",
      model: "gemini-test",
      signal: controller.signal,
      prepare: () => {
        prepared = true;
        throw new Error("must not prepare");
      },
      onAttemptStart: async () => {},
      onAttemptFinish: async () => {},
    }),
    (error) => error === reason,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(prepared, false);
});

test("abort, rejected attempt ledgers, and observer failures cannot report success", async () => {
  const finishes = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const controller = new AbortController();
  const pending = runtimeModule.runAgent(
    {
      provider: "gemini",
      model: "gemini-test",
      prepare: () => ({
        request: { model: { modelId: "fake" }, system: "s", prompt: "p" },
        validate: () => ({ kind: "accepted", value: "accepted" }),
        repair: () => ({
          model: { modelId: "fake" },
          system: "s",
          prompt: "p",
        }),
      }),
      onAttemptStart: async () => {},
      onAttemptFinish: async (event) => {
        finishes.push(event);
      },
      signal: controller.signal,
    },
    {
      generateText: async (options) => {
        await options.onLanguageModelCallStart({ callId: "call-1" });
        await gate;
        await options.onLanguageModelCallEnd({
          callId: "call-1",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          finishReason: "stop",
          performance: { responseTimeMs: 1 },
        });
        return { text: "ok", finishReason: "stop" };
      },
    },
  );
  controller.abort(new Error("cancelled by test"));
  release();
  await assert.rejects(pending, /cancelled by test/);
  assert.equal(
    finishes.some((event) => event.status === "succeeded"),
    false,
  );

  let started = 0;
  await assert.rejects(
    runtimeModule.runAgent(
      {
        provider: "gemini",
        model: "gemini-test",
        prepare: () => ({
          request: { model: { modelId: "fake" }, system: "s", prompt: "p" },
          validate: () => ({ kind: "accepted", value: "accepted" }),
          repair: () => ({
            model: { modelId: "fake" },
            system: "s",
            prompt: "p",
          }),
        }),
        onAttemptStart: () => {
          started += 1;
          throw new Error("ledger unavailable");
        },
        onAttemptFinish: async () => {},
      },
      {
        generateText: async (options) => {
          await options.onLanguageModelCallStart({ callId: "call-1" });
          return { text: "ok", finishReason: "stop" };
        },
      },
    ),
    /ledger unavailable/,
  );
  assert.equal(started, 1);
});

test("traces are bounded and unknown usage stays null", async () => {
  const collector = new runtimeModule.AgentTraceCollector();
  for (let index = 0; index < 130; index += 1) {
    collector.push({
      kind: "validation",
      status: "rejected",
      reason: "Respons narrator tidak valid.",
      textChars: 4,
    });
  }
  const bounded = collector.snapshot();
  assert.equal(bounded.events.length, 128);
  assert.equal(bounded.dropped, 2);

  const attempts = [];
  let telemetry;
  const cache = createCacheTransport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
    generate: () =>
      jsonResponse(
        textReply(JSON.stringify({ narrative: "Quiet.", effects: [] }), {
          promptTokenCount: 120,
          candidatesTokenCount: 8,
          cachedContentTokenCount: 0,
          thoughtsTokenCount: 0,
        }),
      ),
  });
  await agent.runNarrator(
    makeInput({
      onAttemptFinish: (event) => attempts.push(event),
      onContext: (value) => {
        telemetry = value;
      },
      contextCache: { client: cache.client, databaseScope: {} },
    }),
  );
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].cachedInputTokens, 0);
  assert.equal(attempts[0].reasoningTokens, 0);
  assert.equal(attempts[0].finishReason, "stop");
  assert.ok(telemetry.trace.events.length > 0);
  assert.ok(telemetry.trace.events.length <= 128);
  assert.doesNotMatch(
    JSON.stringify(telemetry.trace),
    /server-only-test-key|She knows the lighthouse secret|umbrella/,
  );
});

test("disabled, unsupported provider, and unsupported model bypasses stay honest", () => {
  const traces = [];
  const context = makeContext();
  const onTrace = (event) => traces.push(event);
  const options = {
    provider: "gemini",
    databaseScope: {},
    sessionId: "session-1",
    audience: { kind: "player" },
    lorebookRefs: [],
    model: "gemini-4-hydrogen",
    apiKey: "cache-test-key",
    context,
    signal: new AbortController().signal,
    onTrace,
  };
  const disabled = new cacheModule.GeminiContextCache({ mode: "off" });
  assert.equal(disabled.fetchFor(options), undefined);
  assert.equal(traces.at(-1).reason, "disabled");

  const explicit = new cacheModule.GeminiContextCache({ mode: "explicit" });
  traces.length = 0;
  assert.equal(
    explicit.fetchFor({ ...options, provider: "openrouter" }),
    undefined,
  );
  assert.equal(traces.at(-1).reason, "unsupported_provider");
  for (const model of ["gemini-4-pro", "models/../evil", "gemini-2.0-flash"]) {
    traces.length = 0;
    assert.equal(explicit.fetchFor({ ...options, model }), undefined);
    assert.equal(traces.at(-1).reason, "unsupported_model");
  }
});

test("server rejects unknown cache modes before serving requests", () => {
  const previous = process.env.FWORLD_GEMINI_CONTEXT_CACHE;
  try {
    process.env.FWORLD_GEMINI_CONTEXT_CACHE = "maybe";
    assert.throws(
      () =>
        serverApi.createHttpServer(
          { current: null, path: "unused-framework-cache.sqlite" },
          {},
        ),
      /FWORLD_GEMINI_CONTEXT_CACHE harus off atau explicit/,
    );
  } finally {
    if (previous === undefined) delete process.env.FWORLD_GEMINI_CONTEXT_CACHE;
    else process.env.FWORLD_GEMINI_CONTEXT_CACHE = previous;
  }
});

test("1-T2 & 1-A1: rejects permutations of deeply nested invalid effect payloads, unknown types, and unauthorized tools", async () => {
  const { createNarratorHarness } = await server.ssrLoadModule(
    "/server/agent/harness.ts",
  );
  const { parseNarratorResponseContract } = await server.ssrLoadModule(
    "/shared/narrator-response.ts",
  );
  const harness = createNarratorHarness({
    input: makeInput(),
    searchMemory: async () => [],
    signal: new AbortController().signal,
  });

  const validate = (payload) =>
    harness.validate({
      text: JSON.stringify(payload),
      structuredOutputError: false,
      finishReason: "stop",
      outputMode: "legacy",
    });

  const invalidPermutations = [
    {
      narrative: "An unknown force moves.",
      effects: [{ type: "TELEPORT", target: "moon" }],
    },
    // Nested invalid in REGISTER_ITEM: nested REGISTER_ITEM (forbidden nesting)
    {
      narrative: "Found a box.",
      effects: [
        {
          type: "REGISTER_ITEM",
          id: "box",
          name: "Box",
          description: null,
          stackable: false,
          maxStack: null,
          consumable: false,
          tags: [],
          quantity: 1,
          effects: [
            {
              type: "REGISTER_ITEM",
              id: "inner-key",
              name: "Key",
              effects: [],
            },
          ],
        },
      ],
    },
    // Nested invalid in REGISTER_ITEM: invalid effect shape (missing target on ATTRIBUTE_CHANGE)
    {
      narrative: "Found a cursed amulet.",
      effects: [
        {
          type: "REGISTER_ITEM",
          id: "amulet",
          name: "Amulet",
          description: null,
          stackable: false,
          maxStack: null,
          consumable: false,
          tags: [],
          quantity: 1,
          effects: [{ type: "ATTRIBUTE_CHANGE", operation: "ADD", value: 1 }],
        },
      ],
    },
    // Deeply nested invalid in REGISTER_ITEM: invalid quantity type (string instead of number)
    {
      narrative: "Found coins.",
      effects: [
        {
          type: "REGISTER_ITEM",
          id: "pouch",
          name: "Pouch",
          description: null,
          stackable: false,
          maxStack: null,
          consumable: false,
          tags: [],
          quantity: 1,
          effects: [{ type: "ADD_ITEM", target: "coin", quantity: "ten" }],
        },
      ],
    },
    // Deeply nested invalid: REGISTER_NPC with invalid nested personality (not array of strings)
    {
      narrative: "Encountered a traveler.",
      effects: [
        {
          type: "REGISTER_NPC",
          id: "traveler",
          name: "Traveler",
          description: null,
          personality: "cheerful",
          role: null,
          goals: [],
        },
      ],
    },
  ];
  const corrected = structuredClone(invalidPermutations);
  corrected[0].effects = [];
  corrected[1].effects[0].effects = [];
  corrected[2].effects[0].effects[0].target = "charm";
  corrected[3].effects[0].effects[0].quantity = 1;
  corrected[4].effects[0].personality = ["cheerful"];
  for (const payload of corrected) {
    assert.doesNotThrow(() => parseNarratorResponseContract(payload));
  }

  for (const [index, payload] of invalidPermutations.entries()) {
    const validation = validate(payload);
    assert.equal(validation.kind, "repair");
    assert.equal(validation.classification, "response_schema_invalid");
    assert.match(
      validation.reason,
      [
        /TELEPORT|type/i,
        /effects|type/i,
        /target/i,
        /quantity/i,
        /personality/i,
      ][index],
    );
  }

  // These names are not registered; dispatch is exercised below.
  assert.equal(harness.tools["eval"], undefined);
  assert.equal(harness.tools["execute_command"], undefined);
  assert.equal(harness.tools["set_session_state"], undefined);
  assert.equal(harness.tools["update_revision"], undefined);
});

test("1-T4 & 1-T5: tool schemas reject model-supplied scope and credentials", async () => {
  const { createNarratorHarness } = await server.ssrLoadModule(
    "/server/agent/harness.ts",
  );
  const session = makeSession();
  const harness = createNarratorHarness({
    input: makeInput({ session }),
    searchMemory: async () => [],
    signal: new AbortController().signal,
  });

  // Neither search_memory nor get_npc_details nor get_item_details nor run_check accept session, actor, revision, or credentials
  for (const [toolName, tool] of Object.entries(harness.tools)) {
    const jsonSchema = z.toJSONSchema(tool.inputSchema);
    const properties = jsonSchema.properties
      ? Object.keys(jsonSchema.properties)
      : [];
    assert.ok(
      !properties.includes("sessionId"),
      `${toolName} must not expose sessionId`,
    );
    assert.ok(
      !properties.includes("session"),
      `${toolName} must not expose session`,
    );
    assert.ok(
      !properties.includes("actor"),
      `${toolName} must not expose actor`,
    );
    assert.ok(
      !properties.includes("revision"),
      `${toolName} must not expose revision`,
    );
    assert.ok(
      !properties.includes("credentials"),
      `${toolName} must not expose credentials`,
    );
    assert.ok(
      !properties.includes("apiKey"),
      `${toolName} must not expose apiKey`,
    );
  }
  const overrides = {
    sessionId: "foreign-session",
    session: { id: "foreign-session" },
    actor: "foreign-actor",
    revision: 999,
    credentials: "foreign-credentials",
    apiKey: "foreign-key",
  };
  for (const [name, valid] of [
    ["search_memory", { query: "rain", npcId: null }],
    ["get_npc_details", { npcId: "aiko" }],
    ["get_item_details", { itemId: "umbrella" }],
    [
      "run_check",
      { attributeId: "charm", difficulty: 5, mode: "OFF", npcId: null },
    ],
  ]) {
    const schema = harness.tools[name].inputSchema;
    assert.equal(schema.safeParse(valid).success, true, name);
    for (const [field, value] of Object.entries(overrides)) {
      const result = schema.safeParse({ ...valid, [field]: value });
      assert.equal(result.success, false, `${name} accepted ${field}`);
      assert.ok(
        result.error.issues.some(
          (issue) =>
            issue.code === "unrecognized_keys" && issue.keys.includes(field),
        ),
      );
    }
  }

  // Tool execution with unexpected actor / foreign npcId throws authorization error
  assert.throws(
    () =>
      harness.tools.run_check.execute({
        attributeId: "charm",
        difficulty: 5,
        mode: "OFF",
        npcId: "hacked-foreign-npc",
      }),
    /server-selected interlocutor/,
  );

  // Memory search rejects scope hijacking
  const scopedHits = await harness.tools.search_memory.execute({
    query: "secret",
    npcId: "unauthorized-npc",
  });
  assert.deepEqual(scopedHits, []);
});

test("1-T7 & 1-A4: invalid responses exhaust repair attempts without switching models", async () => {
  const session = makeSession();
  const requestedModels = [];
  const attempts = [];

  const fake = transport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
    generate: (body, call) => {
      // Always return invalid response shape to force repairs until budget exhaustion
      return jsonResponse(
        textReply(
          JSON.stringify({
            narrative: "Broken turn",
            effects: [{ type: "INVALID_EFFECT" }],
          }),
        ),
      );
    },
  });

  await assert.rejects(
    withGlobalFetch(fake.fetch, () =>
      agent.runNarrator(
        makeInput({
          session,
          searchMemory: async () => [],
          onAttemptStart: (event) => {
            requestedModels.push(event.model);
          },
          onAttemptFinish: (event) => {
            attempts.push(event);
          },
          contextCache: {
            client: new cacheModule.GeminiContextCache({ mode: "off" }),
            databaseScope: {},
          },
        }),
      ),
    ),
    (error) => {
      assert.ok(error instanceof runtimeModule.NarratorResponseError);
      assert.match(
        error.message,
        /Respons AI tidak dapat diperbaiki|setelah dua kali perbaikan/,
      );
      return true;
    },
  );

  // This fixture exercises repair limits, not aggregate token or time exhaustion.
  assert.ok(attempts.length >= 3 && attempts.length <= 4);
  assert.equal(attempts.length, fake.generated.length);
  assert.equal(requestedModels.length, attempts.length);
  assert.ok(requestedModels.length > 0);
  for (const model of requestedModels) {
    assert.equal(model, session.ai.model);
  }
});

test("1-T8: narrative consistency when LLM claims effects that were rejected (rejected effects halt narration commit)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fworld-p1-narrative-reject-"));
  const dbPath = join(dir, "test.sqlite");
  const db = new databaseApi.GameDatabase(dbPath);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const sessionId = "p1-reject-effects-session";
  const started = db.startSessionForDefinition({
    definition: structuredClone(makeSession().definitionSnapshot),
    ai: { provider: "gemini", model: "gemini-4-hydrogen" },
    sessionId,
  });
  const initialRevision = started.session.revision;
  const initialHistory = db.getHistory(sessionId);

  // Model hallucinates narrative claiming it stole 999 gold and changed invalid attribute,
  // accompanied by an invalid effect that fails engine validation.
  const claimedNarration =
    "I pickpocketed 999 gold from the vendor and became infinitely powerful!";
  const badPayload = JSON.stringify({
    narrative: claimedNarration,
    effects: [
      {
        type: "RESOURCE_CHANGE",
        target: "gold",
        operation: "SUBTRACT",
        value: 999,
      },
    ],
  });

  const fake = transport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
    generate: () => jsonResponse(textReply(badPayload)),
  });

  await assert.rejects(
    withGlobalFetch(fake.fetch, async () => {
      const runHandle = turnApi.startSessionRun(db, {
        sessionId,
        requestId: "req-rejected-narrative",
        expectedRevision: initialRevision,
        providerKey: "test-provider-key",
        work: { kind: "turn", input: "I attempt to steal." },
      });
      for (let i = 0; i < 50; i += 1) {
        const run = db.getRun(sessionId, "req-rejected-narrative");
        if (run && run.status !== "running") {
          if (run.status === "failed")
            throw new Error(run.error?.message ?? "Run failed");
          return run;
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      throw new Error("Run timed out");
    }),
  );

  const currentSession = db.getSession(sessionId);
  assert.equal(currentSession.revision, initialRevision);
  const currentHistory = db.getHistory(sessionId);
  assert.deepEqual(currentHistory, initialHistory);
  for (const msg of currentHistory) {
    assert.doesNotMatch(msg.content, /pickpocketed 999 gold/);
  }
  const recordedRun = db.getRun(sessionId, "req-rejected-narrative");
  assert.equal(recordedRun.status, "failed");
});

test("1-A3: repeated identical check uses one deterministic RNG draw", async () => {
  const { createNarratorHarness } = await server.ssrLoadModule(
    "/server/agent/harness.ts",
  );
  const harness = createNarratorHarness({
    input: makeInput({ session: makeSession(), playerAction: "I ask Aiko." }),
    searchMemory: async () => [],
    signal: new AbortController().signal,
  });
  const originalRandom = Math.random;
  let draws = 0;
  Math.random = () => {
    draws += 1;
    return 0.5;
  };
  try {
    const params = {
      attributeId: "charm",
      difficulty: 5,
      mode: "NORMAL",
      npcId: null,
    };
    const first = harness.tools.run_check.execute(params);
    const repeated = harness.tools.run_check.execute(params);
    assert.deepEqual(first, {
      attributeId: "charm",
      difficulty: 5,
      mode: "NORMAL",
      score: 5,
      outcome: "SUCCESS",
    });
    assert.deepEqual(repeated, first);
    assert.equal(draws, 1);
  } finally {
    Math.random = originalRandom;
  }
});

test("1-A3: rejected effect repairs and same-key replay preserve committed state", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fworld-p1-check-retry-"));
  const dbPath = join(dir, "test.sqlite");
  const db = new databaseApi.GameDatabase(dbPath);
  const inspect = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => {
    inspect.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const sessionId = "p1-check-retry-session";
  const started = db.startSessionForDefinition({
    definition: structuredClone(makeSession().definitionSnapshot),
    ai: { provider: "gemini", model: "gemini-4-hydrogen" },
    sessionId,
  });
  const initialRevision = started.session.revision;
  const beforeState = structuredClone(started.session.value.state);
  const initialSession = db.getSession(sessionId);
  const initialHistory = db.getHistory(sessionId);
  const events = () => ({
    world: inspect
      .prepare(
        "SELECT * FROM world_events WHERE session_id = ? ORDER BY sequence",
      )
      .all(sessionId),
    quest: inspect
      .prepare(
        "SELECT * FROM quest_events WHERE session_id = ? ORDER BY sequence",
      )
      .all(sessionId),
  });
  const initialEvents = events();
  let beforeRepair;
  let repairBody;
  let originalCheck;

  // Turn 1: tool call run_check succeeds, then model returns invalid effect on call 2, repaired on call 3
  const originalRandom = Math.random;
  Math.random = () => 0.5;
  t.after(() => {
    Math.random = originalRandom;
  });
  const fake = transport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
    generate: (_body, call) => {
      if (call === 1) {
        return jsonResponse(
          toolReply("run_check", {
            attributeId: "charm",
            difficulty: 5,
            mode: "NORMAL",
          }),
        );
      }
      if (call === 2) {
        originalCheck = _body.contents
          .flatMap((message) => message.parts)
          .find((part) => part.functionResponse?.name === "run_check")
          ?.functionResponse.response.content;
        // Engine-rejected effect: non-existent resource
        return jsonResponse(
          textReply(
            JSON.stringify({
              narrative: "Aiko hesitates.",
              effects: [
                {
                  type: "RESOURCE_CHANGE",
                  target: "yen",
                  operation: "ADD",
                  value: 10,
                },
                {
                  type: "RESOURCE_CHANGE",
                  target: "non_existent_mana",
                  operation: "ADD",
                  value: 10,
                },
              ],
            }),
          ),
        );
      }
      beforeRepair = {
        session: db.getSession(sessionId),
        history: db.getHistory(sessionId),
        events: events(),
      };
      repairBody = _body;
      return jsonResponse(
        textReply(
          JSON.stringify({
            narrative: "Aiko accepts the umbrella gratefully.",
            effects: [
              {
                type: "RELATIONSHIP_CHANGE",
                npcId: "aiko",
                target: "trust",
                operation: "ADD",
                value: 1,
              },
            ],
          }),
        ),
      );
    },
  });

  let committedRun;
  await withGlobalFetch(fake.fetch, async () => {
    turnApi.startSessionRun(db, {
      sessionId,
      requestId: "req-check-retry-1",
      expectedRevision: initialRevision,
      providerKey: "test-key",
      work: { kind: "turn", input: "I charm Aiko." },
    });
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const run = db.getRun(sessionId, "req-check-retry-1");
      if (run && run.status !== "running") {
        committedRun = run;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  });

  assert.ok(committedRun, "Run must finish");
  assert.equal(committedRun.status, "committed");
  assert.deepEqual(beforeRepair, {
    session: initialSession,
    history: initialHistory,
    events: initialEvents,
  });
  const exactCheck = JSON.parse(repairBody.contents[0].parts[0].text).correction
    .exactCheckResult;
  assert.deepEqual(exactCheck, {
    attributeId: "charm",
    difficulty: 5,
    mode: "NORMAL",
    score: 5,
    outcome: "SUCCESS",
  });
  assert.deepEqual(originalCheck, exactCheck);

  const sessionAfterCommit = db.getSession(sessionId);
  assert.equal(sessionAfterCommit.revision, initialRevision + 1);
  assert.equal(sessionAfterCommit.state.resources.non_existent_mana, undefined);
  assert.equal(
    sessionAfterCommit.state.resources.yen,
    beforeState.resources.yen,
  );
  assert.equal(
    sessionAfterCommit.state.relationships.find((r) => r.npcId === "aiko")
      .values.trust,
    beforeState.relationships.find((r) => r.npcId === "aiko").values.trust + 1,
  );
  const historyAfterCommit = db.getHistory(sessionId);
  assert.deepEqual(
    historyAfterCommit.find((message) => message.check)?.check,
    exactCheck,
  );
  const eventsAfterCommit = events();

  // Retry idempotency: resubmitting exact same requestId must return identical result with zero additional writes or checks
  const retriedRun = turnApi.startSessionRun(db, {
    sessionId,
    requestId: "req-check-retry-1",
    expectedRevision: initialRevision,
    providerKey: "test-key",
    work: { kind: "turn", input: "I charm Aiko." },
  });
  assert.equal(retriedRun.status, "committed");
  assert.deepEqual(retriedRun.result, committedRun.result);

  const sessionAfterReplay = db.getSession(sessionId);
  assert.equal(sessionAfterReplay.revision, initialRevision + 1);
  assert.deepEqual(sessionAfterReplay.state, sessionAfterCommit.state);
  assert.deepEqual(db.getHistory(sessionId), historyAfterCommit);
  assert.deepEqual(events(), eventsAfterCommit);

  const failedInput = {
    sessionId,
    requestId: "req-check-failed",
    expectedRevision: sessionAfterCommit.revision,
    providerKey: "test-key",
    work: { kind: "turn", input: "I try again." },
  };
  const failedTransport = transport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
    generate: (_body, call) =>
      jsonResponse(
        call === 1
          ? toolReply("run_check", {
              attributeId: "charm",
              difficulty: 5,
              mode: "NORMAL",
            })
          : textReply(
              JSON.stringify({
                narrative: "Aiko gives Ren yen.",
                effects: [
                  {
                    type: "RESOURCE_CHANGE",
                    target: "yen",
                    operation: "ADD",
                    value: 10,
                  },
                  {
                    type: "RESOURCE_CHANGE",
                    target: "non_existent_mana",
                    operation: "ADD",
                    value: 10,
                  },
                ],
              }),
            ),
      ),
  });
  let failedRun;
  await withGlobalFetch(failedTransport.fetch, async () => {
    turnApi.startSessionRun(db, failedInput);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const run = db.getRun(sessionId, failedInput.requestId);
      if (run && run.status !== "running") {
        failedRun = run;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  });
  assert.equal(failedRun?.status, "failed");
  assert.deepEqual(db.getSession(sessionId), sessionAfterCommit);
  assert.deepEqual(db.getHistory(sessionId), historyAfterCommit);
  assert.deepEqual(events(), eventsAfterCommit);
  const failedReplay = turnApi.startSessionRun(db, failedInput);
  assert.equal(failedReplay.status, "failed");
  assert.deepEqual(failedReplay.error, failedRun.error);
  assert.deepEqual(db.getSession(sessionId), sessionAfterCommit);
  assert.deepEqual(db.getHistory(sessionId), historyAfterCommit);
  assert.deepEqual(events(), eventsAfterCommit);
});

test("ToolRejectedError classifies deterministic tool authorization rejections separately from tool_unavailable", async () => {
  let telemetry;
  const metadata = [];
  const fake = transport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
    generate: (_body, call) =>
      jsonResponse(
        call === 1
          ? toolReply("get_item_details", { itemId: "unknown-blade" })
          : textReply(
              JSON.stringify({
                narrative: "The counter remains empty.",
                effects: [],
              }),
            ),
      ),
  });
  await withGlobalFetch(fake.fetch, () =>
    agent.runNarrator(
      makeInput({
        onAttemptMetadata: (event) => metadata.push(event),
        onContext: (value) => {
          telemetry = value;
        },
        contextCache: {
          client: new cacheModule.GeminiContextCache({ mode: "off" }),
          databaseScope: {},
        },
      }),
    ),
  );
  assert.ok(
    telemetry.trace.events.some(
      (event) =>
        event.kind === "tool" && event.classification === "tool_rejected",
    ),
  );
  assert.equal(
    telemetry.trace.events.some(
      (event) =>
        event.kind === "tool" && event.classification === "tool_unavailable",
    ),
    false,
  );
  assert.ok(
    metadata.some((entry) => entry.toolErrorCategory === "tool_rejected"),
  );
});

test("cumulative tokenBudget halts mid-tool-loop and before repairs with token_budget_exceeded", async () => {
  let midLoopTelemetry;
  const midLoopFake = transport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
    generate: () =>
      jsonResponse(
        toolReply(
          "get_item_details",
          { itemId: "umbrella" },
          { promptTokenCount: 25, candidatesTokenCount: 15 },
        ),
      ),
  });
  await assert.rejects(
    withGlobalFetch(midLoopFake.fetch, () =>
      agent.runNarrator(
        makeInput({
          tokenBudget: 35,
          onContext: (value) => {
            midLoopTelemetry = value;
          },
          contextCache: {
            client: new cacheModule.GeminiContextCache({ mode: "off" }),
            databaseScope: {},
          },
        }),
      ),
    ),
    (error) => error instanceof runtimeModule.NarratorTokenBudgetError,
  );
  assert.equal(midLoopFake.generated.length, 1);
  assert.equal(
    midLoopTelemetry.trace.events.find((event) => event.kind === "outcome")
      ?.classification,
    "token_budget_exceeded",
  );

  let preRepairTelemetry;
  const preRepairFake = transport({
    create: () => jsonResponse(cacheCreateReply(Date.now() + 300_000)),
    generate: () =>
      jsonResponse(
        textReply(
          JSON.stringify({
            narrative: "Invalid effect.",
            effects: [{ type: "RESOURCE_CHANGE", operation: "ADD", value: 1 }],
          }),
          { promptTokenCount: 40, candidatesTokenCount: 20 },
        ),
      ),
  });
  await assert.rejects(
    withGlobalFetch(preRepairFake.fetch, () =>
      agent.runNarrator(
        makeInput({
          tokenBudget: 50,
          onContext: (value) => {
            preRepairTelemetry = value;
          },
          contextCache: {
            client: new cacheModule.GeminiContextCache({ mode: "off" }),
            databaseScope: {},
          },
        }),
      ),
    ),
    (error) => error instanceof runtimeModule.NarratorTokenBudgetError,
  );
  assert.equal(preRepairFake.generated.length, 1);
  assert.equal(
    preRepairTelemetry.trace.events.find((event) => event.kind === "outcome")
      ?.classification,
    "token_budget_exceeded",
  );
});

function sessionWithFlags(count, idOf = (index) => `flag-${index}`) {
  const session = makeSession();
  session.state.world.flags = Object.fromEntries(
    Array.from({ length: count }, (_, index) => [idOf(index), index % 2 === 0]),
  );
  return session;
}

function promptFlags(context) {
  return JSON.parse(context.prompt).context.state.world.flags;
}

test("quest-required world flags reach the narrator even past the first 64", () => {
  const session = sessionWithFlags(100);
  const base = { session, history: [], kind: "turn", playerAction: "I wait." };

  const unranked = contextModule.buildNarratorContext(base);
  assert.equal(Object.keys(promptFlags(unranked)).length, 64);
  assert.equal("flag-90" in promptFlags(unranked), false);

  const ranked = contextModule.buildNarratorContext({
    ...base,
    requiredFlagIds: ["flag-90", "flag-missing"],
  });
  const flags = promptFlags(ranked);
  assert.equal(flags["flag-90"], true);
  assert.equal("flag-missing" in flags, false);
  assert.equal(Object.keys(flags).length, 64);
  assert.ok(ranked.telemetry.omissions.includes("limit.worldFlags"));
});

test("required world flags are never trimmed to the optional flag limit", () => {
  const session = sessionWithFlags(100);
  const requiredFlagIds = Array.from(
    { length: 80 },
    (_, index) => `flag-${index + 20}`,
  );
  const context = contextModule.buildNarratorContext({
    session,
    history: [],
    kind: "turn",
    playerAction: "I wait.",
    requiredFlagIds,
  });
  assert.deepEqual(
    Object.keys(promptFlags(context)).sort(),
    [...requiredFlagIds].sort(),
  );
});

test("required world flags that cannot fit fail the turn explicitly", () => {
  const longId = (index) =>
    `required-flag-${String(index).padStart(6, "0")}-${"x".repeat(40)}`;
  const session = sessionWithFlags(12_000, longId);
  const base = { session, history: [], kind: "turn", playerAction: "I wait." };

  assert.doesNotThrow(() => contextModule.buildNarratorContext(base));
  assert.throws(
    () =>
      contextModule.buildNarratorContext({
        ...base,
        requiredFlagIds: Object.keys(session.state.world.flags),
      }),
    contextModule.NarratorContextError,
  );
});

function publicHistory(session, count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `history-${index}`,
    sessionId: session.id,
    turnId: `turn-${index}`,
    sequence: index,
    role: index % 2 === 0 ? "PLAYER" : "NARRATOR",
    content: `Message ${index}: ${"rain on the window ".repeat(8)}`,
    visibility: "public",
    knownBy: [],
    createdAt: "2026-10-01T00:00:00.000Z",
  }));
}

test("context policy overrides are validated and merged onto the defaults", () => {
  const { parseContextPolicy, contextPolicyFromEnv, DEFAULT_CONTEXT_POLICY } =
    contextModule;
  assert.equal(contextPolicyFromEnv(undefined), DEFAULT_CONTEXT_POLICY);
  assert.equal(contextPolicyFromEnv("  "), DEFAULT_CONTEXT_POLICY);
  const policy = contextPolicyFromEnv(
    JSON.stringify({ maxWorldFlags: 8, sectionChars: { lore: 900 } }),
  );
  assert.equal(policy.maxWorldFlags, 8);
  assert.equal(policy.sectionChars.lore, 900);
  assert.equal(
    policy.sectionChars.history,
    DEFAULT_CONTEXT_POLICY.sectionChars.history,
  );
  assert.equal(policy.maxContextChars, DEFAULT_CONTEXT_POLICY.maxContextChars);
  for (const invalid of [
    "not json",
    "[]",
    JSON.stringify({ maxWorldFlag: 8 }),
    JSON.stringify({ maxWorldFlags: 0 }),
    JSON.stringify({ maxRecentMessages: 2.5 }),
    JSON.stringify({ sectionChars: { secrets: 10 } }),
    JSON.stringify({ maxContextChars: 1_000, sectionChars: { lore: 1_001 } }),
  ]) {
    assert.throws(
      () => contextPolicyFromEnv(invalid),
      contextModule.ContextPolicyError,
      invalid,
    );
  }
});

test("the context policy bounds flags, dialogue and the mandatory context", () => {
  const session = sessionWithFlags(40);
  const base = {
    session,
    history: publicHistory(session, 30),
    kind: "turn",
    playerAction: "I wait.",
  };
  const policy = contextModule.parseContextPolicy({
    maxWorldFlags: 10,
    maxRecentMessages: 4,
  });
  const bounded = contextModule.buildNarratorContext({
    ...base,
    contextPolicy: policy,
  });
  const prompt = JSON.parse(bounded.prompt);
  assert.equal(Object.keys(prompt.context.state.world.flags).length, 10);
  assert.ok(prompt.recentMessages.length <= 4);
  assert.ok(bounded.telemetry.omissions.includes("limit.worldFlags"));
  assert.ok(bounded.telemetry.omissions.includes("limit.history"));

  const tiny = contextModule.parseContextPolicy({ maxContextChars: 500 });
  assert.throws(
    () => contextModule.buildNarratorContext({ ...base, contextPolicy: tiny }),
    (error) =>
      error instanceof contextModule.NarratorContextError &&
      error.maxChars === 500,
  );
});

test("under a tight total budget, dialogue is dropped before NPC profiles", () => {
  const session = makeSession();
  const base = {
    session,
    history: publicHistory(session, 20),
    kind: "turn",
    playerAction: "I offer Aiko my umbrella.",
  };
  const full = contextModule.buildNarratorContext(base).telemetry;
  assert.ok(full.sections.history.count > 4);
  assert.equal(full.sections.npcProfiles.count, 1);
  const tight = contextModule.buildNarratorContext({
    ...base,
    contextPolicy: contextModule.parseContextPolicy({
      maxContextChars:
        full.contextChars - Math.floor(full.sections.history.chars / 2),
    }),
  }).telemetry;
  assert.equal(tight.sections.npcProfiles.count, 1);
  assert.ok(tight.sections.history.count < full.sections.history.count);
  assert.ok(tight.sections.history.omitted > 0);
});

function sessionWithQuestFacts() {
  const session = makeSession();
  const fact = (id, text, visibility, knownBy) => ({
    id,
    text,
    visibility,
    knownBy,
    createdAt: "2026-10-01T00:00:00.000Z",
    source: "story",
  });
  session.state.facts.push(
    fact("q-public", "The harbor bell rang thrice.", "public", []),
    fact("q-player", "Ren hid the ledger under the floor.", "private", [
      "player",
    ]),
    fact("q-aiko", "Aiko burned the second letter.", "private", ["aiko"]),
  );
  return session;
}

test("quest-required facts reach the narrator in their own knowledge scope", () => {
  const session = sessionWithQuestFacts();
  const requiredFactIds = ["q-public", "q-player", "q-aiko", "q-missing"];
  const base = { session, history: [], kind: "turn" };

  const unranked = JSON.parse(
    contextModule.buildNarratorContext({ ...base, playerAction: "I wait." })
      .prompt,
  );
  assert.equal(JSON.stringify(unranked).includes("harbor bell"), false);

  const player = contextModule.buildNarratorContext({
    ...base,
    playerAction: "I wait.",
    requiredFactIds,
  });
  const playerFacts = JSON.parse(player.prompt).context.state.facts;
  assert.deepEqual(
    playerFacts.public.map(({ id }) => id),
    ["q-public"],
  );
  assert.deepEqual(
    playerFacts.playerKnown.map(({ id }) => id),
    ["q-player"],
  );
  assert.equal(player.prompt.includes("second letter"), false);

  const npc = contextModule.buildNarratorContext({
    ...base,
    playerAction: "I ask Aiko about the weather.",
    requiredFactIds,
  });
  const npcPrompt = JSON.parse(npc.prompt);
  assert.equal(npc.audience.kind, "npc");
  assert.deepEqual(
    npcPrompt.context.npcKnowledge.privateFactsKnown.map(({ id }) => id),
    ["q-aiko"],
  );
  assert.ok(
    npcPrompt.context.state.facts.public.some(({ id }) => id === "q-public"),
  );
  assert.equal(npc.prompt.includes("ledger"), false);
});

test("required facts that do not fit fail the turn instead of being dropped", () => {
  const session = sessionWithQuestFacts();
  session.state.facts.push(
    ...Array.from({ length: 20 }, (_, index) => ({
      id: `q-long-${index}`,
      text: `${index} ${"tide ".repeat(110)}`,
      visibility: "public",
      knownBy: [],
      createdAt: "2026-10-01T00:00:00.000Z",
      source: "story",
    })),
  );
  const base = {
    session,
    history: [],
    kind: "turn",
    playerAction: "I wait.",
  };
  const withoutRequired = contextModule.buildNarratorContext(base).telemetry;
  const policy = contextModule.parseContextPolicy({
    maxContextChars: withoutRequired.contextChars + 2_000,
  });
  assert.doesNotThrow(() =>
    contextModule.buildNarratorContext({ ...base, contextPolicy: policy }),
  );
  assert.throws(
    () =>
      contextModule.buildNarratorContext({
        ...base,
        contextPolicy: policy,
        requiredFactIds: session.state.facts.map(({ id }) => id),
      }),
    contextModule.NarratorContextError,
  );
});
