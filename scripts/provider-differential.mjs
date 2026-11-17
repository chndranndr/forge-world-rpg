import { pathToFileURL } from "node:url";
import { createServer } from "vite";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { generateText, Output, stepCountIs } from "ai";

// This diagnostic sends only the synthetic session below. It never opens the
// application database, executes tools, creates a context cache, or retries.
globalThis.AI_SDK_LOG_WARNINGS = false;

const session = {
  id: "synthetic-session",
  gameId: "synthetic-world",
  definitionSnapshot: {
    id: "synthetic-world",
    title: "Synthetic world",
    scenario: {
      setting: "A quiet town.",
      startingSituation: "A traveler arrives.",
    },
    attributes: [],
    resources: [],
    relationships: [],
    items: [],
    npcs: [],
    player: { name: "Traveler", attributes: {}, resources: {} },
    startingInventory: [],
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  state: {
    attributes: {},
    resources: {},
    inventory: [],
    relationships: [],
    facts: [],
    world: {
      location: "Town",
      time: "day",
      scene: "A traveler arrives.",
      activeCharacters: ["player"],
    },
  },
  ai: { provider: "gemini", model: "gemini-4-hydrogen" },
  nextSequence: 0,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

export function classify(error) {
  const status =
    Number.isInteger(error?.statusCode) &&
    error.statusCode >= 100 &&
    error.statusCode <= 599
      ? error.statusCode
      : "unknown";
  let body;
  try {
    body = JSON.parse(error?.responseBody);
    if (typeof body?.error?.metadata?.raw === "string")
      body = JSON.parse(body.error.metadata.raw);
  } catch {
    body = undefined;
  }
  const allowed = [
    "INVALID_ARGUMENT",
    "UNAUTHENTICATED",
    "PERMISSION_DENIED",
    "RESOURCE_EXHAUSTED",
    "NOT_FOUND",
    "INTERNAL",
    "UNAVAILABLE",
    "DEADLINE_EXCEEDED",
  ];
  return {
    result: "error",
    httpStatus: status,
    providerStatus: allowed.includes(body?.error?.status)
      ? body.error.status
      : "unknown",
    providerReason:
      Array.isArray(body?.error?.details) &&
      body.error.details.some((item) => item?.reason === "API_KEY_INVALID")
        ? "API_KEY_INVALID"
        : "unknown",
    category:
      error?.name === "AbortError" || error?.name === "TimeoutError"
        ? "timeout"
        : status !== "unknown"
          ? "http_error"
          : "other",
  };
}

export async function runDifferential({
  googleKey,
  openrouterKey,
  fetchImpl = fetch,
  report = console.log,
} = {}) {
  if (!googleKey && !openrouterKey) {
    report(
      JSON.stringify({ result: "skipped", category: "missing_credentials" }),
    );
    return;
  }
  let calls = 0;
  const limitedFetch = (url, init) => {
    if (++calls > 5) throw new Error("request limit");
    return fetchImpl(url, { ...init, redirect: "error" });
  };
  const vite = await createServer({
    configFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    optimizeDeps: { noDiscovery: true },
  });
  try {
    const [{ createNarratorHarness }, schemas] = await Promise.all([
      vite.ssrLoadModule("/server/agent/harness.ts"),
      vite.ssrLoadModule("/shared/narrator-response.ts"),
    ]);
    const harness = createNarratorHarness({
      input: {
        session,
        history: [],
        kind: "turn",
        playerAction: "I walk to the next street.",
      },
      searchMemory: async () => [],
      signal: new AbortController().signal,
    });
    const opening = createNarratorHarness({
      input: {
        session: {
          ...session,
          ai: { provider: "openrouter", model: "google/gemini-3.8-flash" },
        },
        history: [],
        kind: "opening",
        playerAction: "",
      },
      searchMemory: async () => [],
      signal: new AbortController().signal,
    });
    const tools = Object.fromEntries(
      Object.entries(harness.tools).map(
        ([name, { execute, ...definition }]) => [name, definition],
      ),
    );
    const nonStrictTools = Object.fromEntries(
      Object.entries(tools).map(([name, definition]) => [
        name,
        { ...definition, strict: false },
      ]),
    );
    const description =
      "Validated narrator narrative, effects, choices, and optional untrusted quest proposal.";
    const output = (schema) =>
      Output.object({ schema, name: "narrator_response", description });
    const safety =
      process.env.FWORLD_GEMINI_SAFETY === "off"
        ? {
            google: {
              safetySettings: [
                "HARM_CATEGORY_HARASSMENT",
                "HARM_CATEGORY_HATE_SPEECH",
                "HARM_CATEGORY_SEXUALLY_EXPLICIT",
                "HARM_CATEGORY_DANGEROUS_CONTENT",
              ].map((category) => ({ category, threshold: "BLOCK_NONE" })),
            },
          }
        : undefined;
    const googleModel =
      googleKey &&
      createGoogleGenerativeAI({ apiKey: googleKey, fetch: limitedFetch })(
        "gemini-4-hydrogen",
      );
    const routerModel =
      openrouterKey &&
      createOpenRouter({ apiKey: openrouterKey, fetch: limitedFetch }).chat(
        "google/gemini-3.8-flash",
        { provider: { order: ["google-ai-studio"], allow_fallbacks: false } },
      );
    const common = { maxRetries: 0, stopWhen: stepCountIs(1) };
    const google = {
      ...common,
      model: googleModel,
      system: harness.context.system,
      prompt: harness.context.prompt,
      tools,
      maxOutputTokens: 4096,
      ...(safety ? { providerOptions: safety } : {}),
      ...(process.env.FWORLD_AI_REASONING === "off"
        ? { reasoning: "none" }
        : {}),
    };
    const router = {
      ...common,
      model: routerModel,
      system: opening.context.system,
      prompt: opening.context.prompt,
      maxOutputTokens: 8192,
      ...(process.env.FWORLD_AI_REASONING === "off"
        ? { providerOptions: { openrouter: { reasoning: { effort: "low" } } } }
        : {}),
    };
    const cases = [
      [
        "gemini_structured_tools",
        googleKey,
        { ...google, output: output(schemas.NarratorResponseSchema) },
      ],
      ["gemini_no_schema", googleKey, google],
      [
        "gemini_no_schema_non_strict_tools",
        googleKey,
        { ...google, tools: nonStrictTools },
      ],
      [
        "openrouter_structured",
        openrouterKey,
        { ...router, output: output(schemas.NarratorOpeningSchema) },
      ],
      ["openrouter_no_schema", openrouterKey, router],
    ];
    for (const [name, key, options] of cases) {
      if (!key) {
        report(
          JSON.stringify({
            case: name,
            result: "skipped",
            category: "missing_credentials",
          }),
        );
        continue;
      }
      try {
        await generateText({
          ...options,
          abortSignal: AbortSignal.timeout(60_000),
        });
        report(JSON.stringify({ case: name, result: "success" }));
      } catch (error) {
        report(JSON.stringify({ case: name, ...classify(error) }));
      }
    }
  } finally {
    await vite.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await runDifferential({
      googleKey: process.env.GOOGLE_GENERATIVE_AI_API_KEY,
      openrouterKey: process.env.OPENROUTER_API_KEY,
    });
  } catch {
    console.log(JSON.stringify({ result: "error", category: "setup_failed" }));
    process.exitCode = 1;
  }
}
