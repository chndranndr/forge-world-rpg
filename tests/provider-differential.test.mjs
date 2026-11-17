import assert from "node:assert/strict";
import test from "node:test";
import {
  classify,
  runDifferential,
} from "../scripts/provider-differential.mjs";

test("differential is bounded, isolates schema and tool strictness, and redacts errors", async () => {
  const calls = [];
  const reports = [];
  await runDifferential({
    googleKey: "fake-google-secret",
    openrouterKey: "fake-router-secret",
    fetchImpl: async (_url, init) => {
      calls.push(JSON.parse(init.body));
      return new Response(
        JSON.stringify({
          error: {
            status: "INVALID_ARGUMENT",
            message: "private fake-google-secret",
            details: [{ reason: "API_KEY_INVALID" }],
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    },
    report: (line) => reports.push(JSON.parse(line)),
  });
  assert.equal(calls.length, 5);
  assert.equal(reports.length, 5);
  assert.ok(
    reports.every(
      (entry) => entry.result === "error" && entry.httpStatus === 400,
    ),
  );
  assert.ok(!JSON.stringify(reports).includes("secret"));
  const [structured, plain, relaxed, routerStructured, routerPlain] = calls;
  assert.ok(
    structured.generationConfig.responseJsonSchema ??
      structured.generationConfig.responseSchema,
  );
  assert.equal(
    plain.generationConfig.responseJsonSchema ??
      plain.generationConfig.responseSchema,
    undefined,
  );
  assert.deepEqual(structured.tools, plain.tools);
  assert.deepEqual(plain.contents, relaxed.contents);
  assert.notDeepEqual(plain.toolConfig, relaxed.toolConfig);
  assert.equal(routerStructured.response_format.type, "json_schema");
  assert.equal(routerPlain.response_format, undefined);
  assert.deepEqual(routerStructured.messages, routerPlain.messages);
  assert.equal(
    classify({ statusCode: 400, responseBody: '{"error":{"status":"secret"}' })
      .providerStatus,
    "unknown",
  );
});

test("missing credentials skip without network or local data", async () => {
  const reports = [];
  await runDifferential({
    fetchImpl: () => {
      throw new Error("unexpected call");
    },
    report: (line) => reports.push(JSON.parse(line)),
  });
  assert.deepEqual(reports, [
    { result: "skipped", category: "missing_credentials" },
  ]);
});
