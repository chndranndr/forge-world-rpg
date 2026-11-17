import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveProviders,
  runDiagnostics,
} from "../scripts/upgrade-provider-smoke.mjs";

test("smoke diagnostics expose only fixed categories from stored errors and traces", () => {
  const secret = "private-story-and-secret-token";
  const nested = JSON.stringify({
    error: {
      status: "INVALID_ARGUMENT",
      message: secret,
      details: [{ reason: "API_KEY_INVALID", metadata: { secret } }],
    },
  });
  const diagnostic = runDiagnostics(
    {
      error: {
        statusCode: 400,
        errorName: "AI_APICallError",
        responseBody: JSON.stringify({
          error: { metadata: { raw: nested }, message: secret },
        }),
        detail: secret,
      },
    },
    {
      trace: {
        events: [
          {
            kind: "model",
            attempt: 1,
            phase: "initial",
            status: "failed",
            outputMode: "structured",
            classification: "provider_incompatible",
            finishReason: "error",
            detail: secret,
          },
          {
            kind: "model",
            attempt: 2,
            phase: "initial",
            status: "succeeded",
            outputMode: "legacy_fallback",
            classification: secret,
            finishReason: "stop",
          },
          { kind: "tool", detail: secret },
        ],
      },
    },
  );
  assert.deepEqual(diagnostic, {
    httpStatus: 400,
    errorName: "AI_APICallError",
    providerStatus: "INVALID_ARGUMENT",
    providerReason: "API_KEY_INVALID",
    messageCategories: ["unknown"],
    modelEvents: [
      {
        attempt: 1,
        phase: "initial",
        status: "failed",
        outputMode: "structured",
        classification: "provider_incompatible",
        finishReason: "error",
      },
      {
        attempt: 2,
        phase: "initial",
        status: "succeeded",
        outputMode: "legacy_fallback",
        classification: "unknown",
        finishReason: "stop",
      },
    ],
  });
  assert.equal(JSON.stringify(diagnostic).includes(secret), false);
});

test("truncated and arbitrary errors cannot leak or forge categories", () => {
  const secret = "private-story-and-secret-token";
  const diagnostic = runDiagnostics(
    {
      error: {
        statusCode: "400",
        errorName: secret,
        responseBody: `{"error":{"status":"INVALID_ARGUMENT","message":"${secret}`,
      },
    },
    {
      trace: {
        events: [
          {
            kind: "model",
            attempt: -1,
            phase: secret,
            status: secret,
            outputMode: secret,
            classification: secret,
            finishReason: secret,
          },
        ],
      },
    },
  );
  assert.deepEqual(diagnostic, {
    httpStatus: "unknown",
    errorName: "unknown",
    providerStatus: "unknown",
    providerReason: "unknown",
    messageCategories: ["unknown"],
    modelEvents: [
      {
        attempt: "unknown",
        phase: "unknown",
        status: "unknown",
        outputMode: "unknown",
        classification: "unknown",
        finishReason: "unknown",
      },
    ],
  });
  assert.equal(JSON.stringify(diagnostic).includes(secret), false);
});

test("provider messages produce fixed keyword signals without exposing text", () => {
  const secret = "private-story-and-secret-token";
  const run = {
    error: {
      responseBody: JSON.stringify({
        error: {
          message: `Routing failed for model: ${secret}`,
          metadata: {
            raw: JSON.stringify({
              error: {
                message: `response_schema JSON schema parametersJsonSchema tool_choice API key ${secret}`,
              },
            }),
          },
        },
      }),
    },
  };
  const diagnostic = runDiagnostics(run);
  assert.deepEqual(diagnostic.messageCategories, [
    "parameters_json_schema",
    "response_schema",
    "json_schema",
    "model_routing",
    "credential",
    "tool_mode",
  ]);
  assert.equal(JSON.stringify(diagnostic).includes(secret), false);
});

test("resolveProviders defaults Gemini to gemini-4-hydrogen and honors env and CLI overrides", () => {
  assert.deepEqual(resolveProviders([], {}), [
    { provider: "gemini", model: "gemini-4-hydrogen" },
    { provider: "openrouter", model: "google/gemini-3.8-flash" },
  ]);
  assert.deepEqual(
    resolveProviders([], { FWORLD_SMOKE_GEMINI_MODEL: "gemini-3.8-flash" }),
    [
      { provider: "gemini", model: "gemini-3.8-flash" },
      { provider: "openrouter", model: "google/gemini-3.8-flash" },
    ],
  );
  assert.deepEqual(
    resolveProviders(["--gemini-model", "gemini-3.8-flash"], {
      FWORLD_SMOKE_GEMINI_MODEL: "gemini-other",
    }),
    [
      { provider: "gemini", model: "gemini-3.8-flash" },
      { provider: "openrouter", model: "google/gemini-3.8-flash" },
    ],
  );
  assert.deepEqual(resolveProviders(["--gemini-model=gemini-3.8-flash"], {}), [
    { provider: "gemini", model: "gemini-3.8-flash" },
    { provider: "openrouter", model: "google/gemini-3.8-flash" },
  ]);
  assert.throws(
    () => resolveProviders(["--gemini-model"], {}),
    /Missing value for --gemini-model/,
  );
  assert.throws(
    () => resolveProviders(["--gemini-model", "   "], {}),
    /must not be empty/,
  );
});
