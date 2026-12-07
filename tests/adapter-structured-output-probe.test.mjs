import assert from "node:assert/strict";
import test from "node:test";
import {
  NoObjectGeneratedError,
  Output,
  generateText,
  stepCountIs,
  tool,
} from "ai";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { createServer } from "vite";

import { z } from "zod";

import { narratorWireText } from "./narrator-wire.mjs";

// Offline capability probe for ai@7.0.126 + pinned adapters (Google 4.0.87,
// OpenRouter 3.1.0, OpenAI-compatible 3.0.71). Every provider reply below is a
// local fixture, so results are adapter-level request/response facts only, not
// evidence that a remote model accepts the same requests.

globalThis.AI_SDK_LOG_WARNINGS = false;

const itemEffectSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("HEAL"), amount: z.number().int().positive() }),
  z.object({ type: z.literal("GRANT_TAG"), tag: z.string().min(1) }),
]);

const effectSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ADJUST_RESOURCE"),
    resourceId: z.string().min(1),
    delta: z.number().int(),
  }),
  z.object({
    type: z.literal("REGISTER_ITEM"),
    item: z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      effects: z.array(itemEffectSchema),
    }),
  }),
]);

const probeSchema = z.object({
  narrative: z.string(),
  effects: z.array(effectSchema),
  choices: z.array(z.object({ id: z.string(), label: z.string() })).max(3),
});

const probeOutput = () =>
  Output.object({
    schema: probeSchema,
    name: "probe_turn",
    description: "Offline adapter probe output.",
  });

const PROBE_RESULT = {
  narrative: "Probe scene.",
  effects: [
    {
      type: "REGISTER_ITEM",
      item: {
        id: "lantern",
        name: "Lantern",
        effects: [{ type: "GRANT_TAG", tag: "light" }],
      },
    },
  ],
  choices: [],
};

function captureFetch(script) {
  const calls = [];
  return {
    calls,
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const index = calls.push({ url, headers: init?.headers, body }) - 1;
      const reply = script(index, calls);
      return new Response(JSON.stringify(reply.body ?? {}), {
        status: reply.status ?? 200,
        headers: { "content-type": "application/json" },
      });
    },
  };
}

function googleText(text) {
  return {
    candidates: [
      {
        content: { role: "model", parts: [{ text }] },
        finishReason: "STOP",
        index: 0,
      },
    ],
    usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7 },
  };
}

function googleToolCall(name, args) {
  return {
    candidates: [
      {
        content: { role: "model", parts: [{ functionCall: { name, args } }] },
        finishReason: "STOP",
        index: 0,
      },
    ],
    usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 7 },
  };
}

function chatCompletion(message, finishReason = "stop") {
  return {
    id: "chatcmpl-probe",
    object: "chat.completion",
    created: 0,
    model: "probe-model",
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage: { prompt_tokens: 9, completion_tokens: 5, total_tokens: 14 },
  };
}

function chatToolCall(name, args) {
  return chatCompletion(
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call-probe",
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    "tool_calls",
  );
}

function schemaBranch(variantSchema, type) {
  const branch = variantSchema.oneOf.find((entry) => {
    const typeSchema = entry.properties.type;
    return (typeSchema.enum ?? [typeSchema.const]).includes(type);
  });
  assert.ok(branch, `missing ${type} branch in serialized schema`);
  return branch;
}

function probeTool() {
  return tool({
    description: "Look up an item.",
    inputSchema: z.object({ itemId: z.string().min(1) }),
    strict: true,
    execute: async ({ itemId }) => ({ itemId, found: true }),
  });
}

test("openrouter chat: canonical narrator schema is strict-compatible", async () => {
  const server = await createServer({
    server: { port: 0, open: false, hmr: false, ws: false },
  });
  try {
    const { NarratorResponseSchema } = await server.ssrLoadModule(
      "/shared/narrator-response.ts",
    );
    const wireResponse = {
      narrative: "The tag is legible.",
      effects: [
        {
          type: "ADD_FACT",
          text: "The parcel tag is legible.",
          visibility: null,
          knownBy: null,
          revealableTo: null,
        },
      ],
      world: { location: null, locationId: null, time: null, scene: null },
      choices: [],
    };
    const { fetch, calls } = captureFetch(() => ({
      body: chatCompletion({
        role: "assistant",
        content: narratorWireText(JSON.stringify(wireResponse)),
      }),
    }));
    const model = createOpenRouter({ apiKey: "test-key", fetch }).chat(
      "google/gemini-4-hydrogen",
    );
    const result = await generateText({
      model,
      prompt: "probe",
      output: Output.object({
        schema: NarratorResponseSchema,
        name: "narrator_response",
      }),
      maxRetries: 0,
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.response_format.type, "json_schema");
    assert.equal(calls[0].body.response_format.json_schema.strict, true);
    const schema = calls[0].body.response_format.json_schema.schema;
    const assertRequiredObjectFields = (value) => {
      if (!value || typeof value !== "object") return;
      if (value.type === "object" && value.properties) {
        assert.equal(value.additionalProperties, false);
        assert.deepEqual(
          [...value.required].sort(),
          Object.keys(value.properties).sort(),
        );
      }
      for (const child of Object.values(value)) {
        if (Array.isArray(child)) child.forEach(assertRequiredObjectFields);
        else assertRequiredObjectFields(child);
      }
    };
    assertRequiredObjectFields(schema);
    assert.equal(result.output.narrative, wireResponse.narrative);
    assert.deepEqual(result.output.effects, [
      { type: "ADD_FACT", text: "The parcel tag is legible." },
    ]);
    assert.equal(result.output.world, undefined);
    assert.deepEqual(result.output.choices, []);
  } finally {
    await server.close();
  }
});

test("canonical nested narrator effects, tools, limits and usage across pinned adapters", async () => {
  const server = await createServer({
    server: { port: 0, open: false, hmr: false, ws: false },
  });
  try {
    const { NarratorResponseSchema } = await server.ssrLoadModule(
      "/shared/narrator-response.ts",
    );
    const effect = {
      type: "REGISTER_ITEM",
      id: "lantern",
      name: "Lantern",
      stackable: false,
      consumable: false,
      effects: [
        { type: "ADD_FACT", text: "The lantern is lit." },
        {
          type: "RESOURCE_CHANGE",
          target: "energy",
          operation: "ADD",
          value: 1,
        },
      ],
      tags: ["light"],
      quantity: 1,
    };
    const wire = narratorWireText(
      JSON.stringify({
        narrative: "The lantern lights up.",
        effects: [effect],
      }),
    );

    for (const adapter of [
      "google",
      "openrouter",
      "custom-json",
      "custom-schema",
    ]) {
      const google = adapter === "google";
      const { fetch, calls } = captureFetch((index) => ({
        body: google
          ? index === 0
            ? googleToolCall("lookup", { itemId: "lantern" })
            : googleText(wire)
          : index === 0
            ? chatToolCall("lookup", { itemId: "lantern" })
            : chatCompletion({ role: "assistant", content: wire }),
      }));
      const model = google
        ? createGoogleGenerativeAI({ apiKey: "test-key", fetch })(
            "gemini-4-hydrogen",
          )
        : adapter === "openrouter"
          ? createOpenRouter({ apiKey: "test-key", fetch }).chat(
              "google/gemini-4-hydrogen",
            )
          : createOpenAICompatible({
              name: "custom",
              baseURL: "http://127.0.0.1:1/v1",
              supportsStructuredOutputs: adapter === "custom-schema",
              fetch,
            })("probe-model");
      const result = await generateText({
        model,
        prompt: "probe",
        tools: { lookup: probeTool() },
        stopWhen: stepCountIs(3),
        output: Output.object({
          schema: NarratorResponseSchema,
          name: "narrator_response",
        }),
        maxOutputTokens: 1234,
        maxRetries: 0,
      });

      assert.equal(calls.length, 2, adapter);
      assert.equal(result.steps.length, 2, adapter);
      assert.equal(result.toolCalls.length, 1, adapter);
      assert.deepEqual(result.output.effects, [effect], adapter);
      assert.equal(result.output.narrative, "The lantern lights up.", adapter);
      const inputTokens = google ? 11 : 9;
      const outputTokens = google ? 7 : 5;
      for (const step of result.steps) {
        assert.equal(step.usage.inputTokens, inputTokens, adapter);
        assert.equal(step.usage.outputTokens, outputTokens, adapter);
      }
      assert.equal(result.totalUsage.inputTokens, inputTokens * 2, adapter);
      assert.equal(result.totalUsage.outputTokens, outputTokens * 2, adapter);
      for (const { body } of calls) {
        assert.equal(
          google ? body.generationConfig.maxOutputTokens : body.max_tokens,
          1234,
          adapter,
        );
        if (adapter === "custom-json") {
          assert.deepEqual(body.response_format, { type: "json_object" });
          continue;
        }
        const schema = google
          ? body.generationConfig.responseJsonSchema
          : body.response_format.json_schema.schema;
        const register = schemaBranch(
          schema.properties.effects.items,
          "REGISTER_ITEM",
        );
        const nested = register.properties.effects.items;
        assert.ok(schemaBranch(nested, "ADD_FACT"), adapter);
        assert.ok(schemaBranch(nested, "RESOURCE_CHANGE"), adapter);
        if (!google) {
          assert.equal(body.response_format.type, "json_schema");
          assert.equal(body.response_format.json_schema.strict, true);
        }
      }
      if (google) {
        assert.equal(
          calls[1].body.contents.at(-1).parts[0].functionResponse.name,
          "lookup",
        );
      } else {
        assert.deepEqual(
          calls[1].body.messages.map((message) => message.role),
          ["user", "assistant", "tool"],
        );
      }
    }
  } finally {
    await server.close();
  }
});

test("google direct: tool-free Output.object sends responseJsonSchema and returns the parsed object", async () => {
  const { fetch, calls } = captureFetch(() => ({
    body: googleText(JSON.stringify(PROBE_RESULT)),
  }));
  const model = createGoogleGenerativeAI({ apiKey: "test-key", fetch })(
    "gemini-4-hydrogen",
  );

  const result = await generateText({
    model,
    prompt: "probe",
    output: probeOutput(),
    maxRetries: 0,
  });

  assert.equal(calls.length, 1, "exactly one model request");
  assert.equal(result.steps.length, 1);
  assert.equal(result.finishReason, "stop");
  assert.deepEqual(result.output, PROBE_RESULT);
  assert.equal(result.usage.inputTokens, 11);
  assert.equal(result.usage.outputTokens, 7);

  const body = calls[0].body;
  assert.match(
    calls[0].url,
    /\/v1beta\/models\/gemini-4-hydrogen:generateContent$/,
  );
  assert.equal(body.tools, undefined, "no tools on a tool-free call");
  assert.equal(body.generationConfig.responseMimeType, "application/json");
  assert.equal(
    body.generationConfig.responseSchema,
    undefined,
    "JSON Schema is sent as responseJsonSchema, not the OpenAPI responseSchema",
  );

  const schema = body.generationConfig.responseJsonSchema;
  assert.equal(schema.type, "object");
  assert.deepEqual(schema.required, ["narrative", "effects", "choices"]);
  assert.equal(schema.additionalProperties, false);
  const effects = schema.properties.effects.items;
  assert.equal(
    effects.oneOf.length,
    2,
    "discriminated union is serialized as oneOf",
  );
  const registerItem = schemaBranch(effects, "REGISTER_ITEM");
  assert.deepEqual(registerItem.properties.type.enum, ["REGISTER_ITEM"]);
  assert.equal(
    registerItem.properties.item.properties.effects.items.oneOf.length,
    2,
    "nested item effects use their own oneOf",
  );
  assert.equal(
    registerItem.properties.item.properties.effects.items.oneOf[1].properties
      .type.enum[0],
    "GRANT_TAG",
  );
  assert.equal(registerItem.properties.item.additionalProperties, false);
});

test("google direct: native tool call then structured final step keeps responseJsonSchema", async () => {
  const { fetch, calls } = captureFetch((index) => ({
    body:
      index === 0
        ? googleToolCall("lookup", { itemId: "lantern" })
        : googleText(JSON.stringify(PROBE_RESULT)),
  }));
  const model = createGoogleGenerativeAI({ apiKey: "test-key", fetch })(
    "gemini-4-hydrogen",
  );

  const result = await generateText({
    model,
    prompt: "probe",
    tools: { lookup: probeTool() },
    stopWhen: stepCountIs(3),
    output: probeOutput(),
    maxRetries: 0,
  });

  assert.equal(calls.length, 2, "tool step plus final step");
  assert.equal(result.steps.length, 2);
  assert.equal(result.toolCalls.length, 1);
  assert.deepEqual(result.output, PROBE_RESULT);

  const declaration = calls[0].body.tools[0].functionDeclarations[0];
  assert.equal(declaration.name, "lookup");
  assert.equal(
    declaration.strict,
    undefined,
    "Google's function declaration does not serialize the SDK strict flag",
  );
  assert.equal(
    declaration.parameters,
    undefined,
    "google uses parametersJsonSchema",
  );
  assert.equal(declaration.parametersJsonSchema.type, "object");
  assert.deepEqual(declaration.parametersJsonSchema.required, ["itemId"]);
  assert.equal(declaration.parametersJsonSchema.additionalProperties, false);

  assert.equal(
    calls[0].body.generationConfig.responseMimeType,
    "application/json",
  );
  assert.ok(
    calls[0].body.generationConfig.responseJsonSchema.properties.effects,
  );
  const parts = calls[1].body.contents.at(-1).parts;
  assert.equal(parts[0].functionResponse.name, "lookup");
  assert.deepEqual(parts[0].functionResponse.response.content, {
    itemId: "lantern",
    found: true,
  });
  assert.ok(
    calls[1].body.generationConfig.responseJsonSchema.properties.effects,
    "the final no-tools step still requests the schema",
  );
});

test("google direct: malformed structured output raises NoObjectGeneratedError", async () => {
  const nonJson = captureFetch(() => ({ body: googleText("bukan json") }));
  const model = () =>
    createGoogleGenerativeAI({ apiKey: "test-key", fetch: nonJson.fetch })(
      "gemini-4-hydrogen",
    );

  await assert.rejects(
    () =>
      generateText({
        model: model(),
        prompt: "probe",
        output: probeOutput(),
        maxRetries: 0,
      }),
    (error) => {
      assert.ok(NoObjectGeneratedError.isInstance(error));
      assert.equal(error.name, "AI_NoObjectGeneratedError");
      assert.match(error.message, /could not parse the response/);
      assert.equal(error.text, "bukan json");
      return true;
    },
  );
  assert.equal(nonJson.calls.length, 1);

  const badEnum = captureFetch(() => ({
    body: googleText(
      JSON.stringify({
        narrative: "Probe scene.",
        effects: [{ type: "UNKNOWN_EFFECT" }],
        choices: [],
      }),
    ),
  }));
  const badModel = () =>
    createGoogleGenerativeAI({ apiKey: "test-key", fetch: badEnum.fetch })(
      "gemini-4-hydrogen",
    );

  await assert.rejects(
    () =>
      generateText({
        model: badModel(),
        prompt: "probe",
        output: probeOutput(),
        maxRetries: 0,
      }),
    (error) => {
      assert.ok(NoObjectGeneratedError.isInstance(error));
      assert.match(error.message, /did not match schema/);
      return true;
    },
  );
  assert.equal(
    badEnum.calls.length,
    1,
    "an invalid enum is never repaired at adapter level",
  );
});

test("openrouter chat: tool-free Output.object sends a strict json_schema response format", async () => {
  const { fetch, calls } = captureFetch(() => ({
    body: chatCompletion({
      role: "assistant",
      content: JSON.stringify(PROBE_RESULT),
    }),
  }));
  const model = createOpenRouter({ apiKey: "test-key", fetch }).chat(
    "google/gemini-4-hydrogen",
  );

  const result = await generateText({
    model,
    prompt: "probe",
    output: probeOutput(),
    maxRetries: 0,
  });

  assert.equal(calls.length, 1);
  assert.equal(result.steps.length, 1);
  assert.deepEqual(result.output, PROBE_RESULT);

  const body = calls[0].body;
  assert.equal(body.model, "google/gemini-4-hydrogen");
  assert.match(calls[0].url, /\/chat\/completions$/);
  assert.equal(body.response_format.type, "json_schema");
  assert.equal(body.response_format.json_schema.name, "probe_turn");
  assert.equal(body.response_format.json_schema.strict, true);

  const schema = body.response_format.json_schema.schema;
  const effects = schema.properties.effects.items;
  assert.equal(effects.oneOf.length, 2);
  const registerItem = schemaBranch(effects, "REGISTER_ITEM");
  assert.equal(
    registerItem.properties.type.const,
    "REGISTER_ITEM",
    "openrouter keeps const discriminators",
  );
  const nested = registerItem.properties.item.properties.effects.items;
  assert.equal(nested.oneOf.length, 2);
  assert.equal(nested.oneOf[0].properties.type.const, "HEAL");
});

test("openrouter chat: native tool call then structured final step", async () => {
  const { fetch, calls } = captureFetch((index) => ({
    body:
      index === 0
        ? chatToolCall("lookup", { itemId: "lantern" })
        : chatCompletion({
            role: "assistant",
            content: JSON.stringify(PROBE_RESULT),
          }),
  }));
  const model = createOpenRouter({ apiKey: "test-key", fetch }).chat(
    "google/gemini-4-hydrogen",
  );

  const result = await generateText({
    model,
    prompt: "probe",
    tools: { lookup: probeTool() },
    stopWhen: stepCountIs(3),
    output: probeOutput(),
    maxRetries: 0,
  });

  assert.equal(calls.length, 2);
  assert.equal(result.steps.length, 2);
  assert.equal(result.toolCalls.length, 1);
  assert.deepEqual(result.output, PROBE_RESULT);

  const first = calls[0].body;
  assert.equal(first.tools[0].function.name, "lookup");
  assert.equal(
    first.tools[0].function.strict,
    undefined,
    "OpenRouter chat drops a tool-level strict flag; only response_format carries strict",
  );
  assert.equal(first.tools[0].function.parameters.additionalProperties, false);
  assert.equal(first.response_format.type, "json_schema");

  const roles = calls[1].body.messages.map((message) => message.role);
  assert.deepEqual(roles, ["user", "assistant", "tool"]);
  assert.equal(calls[1].body.messages[1].tool_calls[0].function.name, "lookup");
  assert.deepEqual(calls[1].body.messages[2], {
    role: "tool",
    tool_call_id: "call-probe",
    content: JSON.stringify({ itemId: "lantern", found: true }),
    name: "lookup",
  });
  assert.equal(calls[1].body.response_format.type, "json_schema");
});

test("openai-compatible default mode documents json_object downgrade", async () => {
  const { fetch, calls } = captureFetch(() => ({
    body: chatCompletion({
      role: "assistant",
      content: JSON.stringify(PROBE_RESULT),
    }),
  }));
  const provider = createOpenAICompatible({
    name: "custom",
    baseURL: "http://127.0.0.1:1/v1",
    fetch,
  });

  const result = await generateText({
    model: provider("probe-model"),
    prompt: "probe",
    output: probeOutput(),
    maxRetries: 0,
  });

  assert.equal(calls.length, 1);
  assert.deepEqual(result.output, PROBE_RESULT);
  assert.deepEqual(calls[0].body.response_format, { type: "json_object" });
  assert.equal(
    calls[0].body.response_format.json_schema,
    undefined,
    "the schema is not transmitted without supportsStructuredOutputs",
  );
  assert.deepEqual(result.warnings, [
    {
      type: "unsupported",
      feature: "responseFormat",
      details:
        "JSON response format schema is only supported with structuredOutputs",
    },
  ]);
});

test("openai-compatible json_schema mode sends strict schema and strict tool declarations", async () => {
  const { fetch, calls } = captureFetch((index) => ({
    body:
      index === 0
        ? chatToolCall("lookup", { itemId: "lantern" })
        : chatCompletion({
            role: "assistant",
            content: JSON.stringify(PROBE_RESULT),
          }),
  }));
  const provider = createOpenAICompatible({
    name: "custom",
    baseURL: "http://127.0.0.1:1/v1",
    supportsStructuredOutputs: true,
    fetch,
  });

  const result = await generateText({
    model: provider("probe-model"),
    prompt: "probe",
    tools: { lookup: probeTool() },
    stopWhen: stepCountIs(3),
    output: probeOutput(),
    maxRetries: 0,
  });

  assert.equal(calls.length, 2);
  assert.equal(result.steps.length, 2);
  assert.equal(result.toolCalls.length, 1);
  assert.deepEqual(result.output, PROBE_RESULT);
  assert.deepEqual(result.warnings, []);

  const first = calls[0].body;
  assert.equal(first.response_format.type, "json_schema");
  assert.equal(first.response_format.json_schema.strict, true);
  assert.equal(first.response_format.json_schema.name, "probe_turn");
  assert.equal(
    first.response_format.json_schema.schema.properties.effects.items.oneOf
      .length,
    2,
  );
  assert.equal(first.tools[0].function.strict, true);
  assert.equal(first.tools[0].function.parameters.additionalProperties, false);
  assert.equal(first.tool_choice, "auto");
});

test("openai-compatible json_object mode rejects schema violations client-side", async () => {
  const { fetch, calls } = captureFetch(() => ({
    body: chatCompletion({
      role: "assistant",
      content: JSON.stringify({
        narrative: "Probe scene.",
        effects: [
          {
            type: "REGISTER_ITEM",
            item: {
              id: "lantern",
              name: "Lantern",
              effects: [{ type: "HEAL", amount: 0 }],
            },
          },
        ],
        choices: [],
      }),
    }),
  }));
  const provider = createOpenAICompatible({
    name: "custom",
    baseURL: "http://127.0.0.1:1/v1",
    fetch,
  });

  await assert.rejects(
    () =>
      generateText({
        model: provider("probe-model"),
        prompt: "probe",
        output: probeOutput(),
        maxRetries: 0,
      }),
    (error) => {
      assert.ok(NoObjectGeneratedError.isInstance(error));
      assert.match(error.message, /did not match schema/);
      return true;
    },
  );
  assert.equal(calls.length, 1);
});
