import { narratorWireText } from "./narrator-wire.mjs";

import { APICallError } from "ai";
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

let server;
let agent;
let contextModule;
let runtimeModule;

test.before(async () => {
  server = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  const module = await server.ssrLoadModule("/server/agent.ts");
  agent = {
    ...module,
    runNarrator: (input, options) =>
      module.runNarrator(
        input,
        options?.generateText
          ? {
              ...options,
              generateText: async (request) => {
                const result = await options.generateText(request);
                if (!result || typeof result.text !== "string") return result;
                const text = narratorWireText(result.text);
                if (
                  !request.output ||
                  result.finishReason === "content-filter"
                ) {
                  return { ...result, text };
                }
                const output = await request.output.parseCompleteOutput(
                  { text },
                  {
                    response: {},
                    usage: {},
                    finishReason: result.finishReason ?? "stop",
                  },
                );
                return { ...result, text, output };
              },
            }
          : options,
      ),
  };
  contextModule = await server.ssrLoadModule("/server/agent/context.ts");
  runtimeModule = await server.ssrLoadModule("/server/agent/runtime.ts");
});

test.after(async () => {
  await server?.close();
});

function makeSession(provider = "gemini") {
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
      {
        id: "unheld",
        name: "Sealed note",
        description: "Not in the inventory.",
        stackable: false,
        consumable: false,
        effects: [],
        tags: [],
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
    ai: {
      provider,
      model: provider === "gemini" ? "gemini-test" : "vendor/model-test",
    },
    nextSequence: 0,
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
}

function makeInput(overrides = {}) {
  const session = makeSession();
  return {
    session,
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

test("authored guidance enters bounded context without leaking party secrets to NPCs", () => {
  const session = makeSession();
  const definition = session.definitionSnapshot;
  definition.ageRating = "teen-13-plus";
  definition.relationshipParties = [
    {
      id: "harbor-circle",
      name: "Harbor Circle",
      type: "community",
      initialStance: "wary",
      secret: "They hide the brass tide marker.",
    },
  ];
  definition.scenario = {
    ...definition.scenario,
    trigger: "A lantern appears below the pier.",
    narratorStyle: "literary-third-person",
    tempo: "slow",
    turnLength: "medium",
    pointOfView: "second-person",
    contentLimits: "Avoid graphic injury.",
  };
  definition.player = {
    ...definition.player,
    role: "cartographer",
    pronoun: "neutral",
    age: "29 years",
    goal: "Map the coast.",
    fear: "Deep water.",
  };
  definition.npcs[0].voice = "Careful, measured sentences.";
  session.state.inventory[0].owner = "Ren";
  session.state.inventory[0].place = "canvas satchel";

  const player = contextModule.buildNarratorContext(
    makeInput({ session, playerAction: "I inspect the umbrella." }),
  );
  const playerPrompt = JSON.parse(player.prompt);
  assert.equal(playerPrompt.context.game.ageRating, "teen-13-plus");
  assert.deepEqual(playerPrompt.context.game.relationshipParties[0], {
    id: "harbor-circle",
    name: "Harbor Circle",
    type: "community",
    initialStance: "wary",
    secret: "They hide the brass tide marker.",
  });
  assert.equal(
    playerPrompt.context.scenario.narrativeGuidance.pointOfView,
    "second-person",
  );
  assert.equal(
    playerPrompt.context.scenario.narrativeGuidance.approximateWordCount,
    "150–220",
  );
  assert.equal(playerPrompt.context.player.goal, "Map the coast.");
  assert.equal(
    playerPrompt.context.activeNpcs[0].voice,
    "Careful, measured sentences.",
  );
  assert.deepEqual(
    {
      owner: playerPrompt.context.state.inventory[0].owner,
      place: playerPrompt.context.state.inventory[0].place,
    },
    { owner: "Ren", place: "canvas satchel" },
  );
  assert.doesNotMatch(player.system, /Avoid graphic injury/);

  const npcSession = structuredClone(session);
  const npc = contextModule.buildNarratorContext(
    makeInput({
      session: npcSession,
      playerAction: "I ask Aiko about the Harbor Circle.",
    }),
  );
  const npcPrompt = JSON.parse(npc.prompt);
  assert.deepEqual(npc.audience, { kind: "npc", npcId: "aiko" });
  assert.equal(npcPrompt.context.game.relationshipParties[0].secret, undefined);
  assert.equal(
    npcPrompt.context.scenario.contentLimits,
    "Avoid graphic injury.",
  );
  assert.doesNotMatch(JSON.stringify(npcPrompt), /brass tide marker/);
  assert.doesNotMatch(
    JSON.stringify(contextModule.npcContext(definition.npcs[0])),
    /Harbor Circle|brass tide marker/,
  );

  const changedNpcSession = structuredClone(npcSession);
  changedNpcSession.definitionSnapshot.relationshipParties[0].secret =
    "A different private marker.";
  const changedNpc = contextModule.buildNarratorContext(
    makeInput({
      session: changedNpcSession,
      playerAction: "I ask Aiko about the Harbor Circle.",
    }),
  );
  assert.equal(npc.stablePrompt, changedNpc.stablePrompt);

  const changedPlayerSession = structuredClone(session);
  changedPlayerSession.definitionSnapshot.relationshipParties[0].secret =
    "A different private marker.";
  const changedPlayer = contextModule.buildNarratorContext(
    makeInput({
      session: changedPlayerSession,
      playerAction: "I inspect the umbrella.",
    }),
  );
  assert.notEqual(player.stablePrompt, changedPlayer.stablePrompt);
});

function fakeStep(
  options,
  usage = { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
) {
  return (async () => {
    await options.onLanguageModelCallStart({ callId: "request-1" });
    await options.onLanguageModelCallEnd({
      callId: "request-1",
      usage,
      performance: { responseTimeMs: 37.6 },
    });
  })();
}

test("uses the session model, fixed request limits, compact context, and counts a JSON repair", async () => {
  const session = makeSession();
  session.ai.systemPrompt = "Custom narrator system prompt for this session.";
  const history = Array.from({ length: 30 }, (_, sequence) => ({
    id: `m-${sequence}`,
    sessionId: session.id,
    turnId: "turn-1",
    sequence,
    role: "PLAYER",
    content: `message-${sequence}`,
    visibility: "public",
    knownBy: ["player", "aiko"],
    createdAt: "2026-10-01T00:00:00.000Z",
  }));
  const finished = [];
  let telemetry;
  let estimatedChars = 0;
  let systemChars = 0;
  let calls = 0;
  const result = await agent.runNarrator(
    makeInput({
      session,
      history,
      playerAction: "I ask Aiko whether she would like my umbrella.",
      onAttemptFinish: (event) => finished.push(event),
      onContext: (value) => {
        telemetry = value;
      },
      estimateTokens: (chars) => {
        estimatedChars = chars;
        return {
          approximateTokens: Math.ceil(chars / 4),
          method: "test-ratio",
        };
      },
    }),
    {
      generateText: async (options) => {
        calls += 1;
        systemChars = options.system.length;
        assert.ok(
          estimatedChars >= options.system.length + options.prompt.length,
        );
        if (calls === 1) {
          assert.equal(options.model.modelId, "gemini-test");
          assert.equal(options.maxRetries, 0);
          assert.equal(options.maxOutputTokens, 4096);
          assert.match(
            options.system,
            /Custom narrator system prompt for this session\./,
          );
          assert.match(options.system, /knownNpcIdentities/);
          assert.match(options.system, /NPC_PRESENCE/);
          assert.match(options.system, /operation must be exactly/);
          assert.match(options.system, /Effect keys/);
          assert.match(options.system, /ADD_FACT: text/);
          assert.equal(options.stopWhen({ steps: [{}, {}] }), false);
          assert.equal(options.stopWhen({ steps: [{}, {}, {}] }), true);
          assert.equal(options.abortSignal.aborted, false);
          assert.deepEqual(Object.keys(options.tools).sort(), [
            "get_item_details",
            "get_npc_details",
            "run_check",
            "search_memory",
          ]);
          assert.doesNotMatch(options.prompt, /server-only-test-key/);
          const prompt = JSON.parse(options.prompt);
          assert.equal(
            prompt.context.activeNpcs[0].privateKnowledge,
            undefined,
          );
          assert.deepEqual(prompt.context.state.relationships, [
            { npcId: "aiko", id: "trust", name: "Trust", value: 3 },
          ]);
          assert.deepEqual(prompt.context.npcKnowledge.privateKnowledge, [
            "She knows the lighthouse secret.",
          ]);
          assert.doesNotMatch(options.prompt, /entered the lighthouse/);
          assert.equal(prompt.recentMessages.length, 24);
          assert.equal(prompt.recentMessages[0].content, "message-6");
          assert.equal(prompt.recentMessages.at(-1).content, "message-29");
        } else {
          assert.equal(options.tools, undefined);
          assert.match(JSON.parse(options.prompt).correction.reason, /JSON/);
        }
        await fakeStep(options);
        return {
          text:
            calls === 1
              ? "not json"
              : JSON.stringify({ narrative: "The rain eases.", effects: [] }),
        };
      },
    },
  );
  assert.equal(result.response.narrative, "The rain eases.");
  assert.equal(calls, 2);
  assert.equal(finished.length, 2);
  assert.equal(estimatedChars, telemetry.contextChars);
  assert.equal(telemetry.tokenEstimateMethod, "test-ratio");
  assert.ok(telemetry.contextChars - systemChars <= 24_000);
  assert.ok(telemetry.contextChars <= contextModule.MAX_CONTEXT_CHARS);
  assert.ok(telemetry.sections.history.count > 0);
  assert.doesNotMatch(
    JSON.stringify(telemetry),
    /Aiko|umbrella|lighthouse|message-/,
  );
  assert.deepEqual(
    { ...finished[0], latencyMs: null },
    {
      step: 1,
      provider: "gemini",
      model: "gemini-test",
      status: "succeeded",
      usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
      latencyMs: null,
      finishReason: null,
      cachedInputTokens: null,
      reasoningTokens: null,
    },
  );
  assert.equal(finished[0].latencyMs, 38);
  assert.equal(finished[1].step, 2);
  assert.equal(finished[1].usage.totalTokens, 16);
});

test("accepts a narration JSON wrapped in a sentence", async () => {
  const session = makeSession("custom");
  let calls = 0;
  const result = await agent.runNarrator(
    makeInput({
      session,
      playerAction: "Aku menunggu.",
      providerBaseURL: "https://example.invalid/v1",
    }),
    {
      generateText: async (options) => {
        calls += 1;
        await fakeStep(options);
        return {
          text: 'Here is the response:\n{"narrative": "Peta {kuno} itu terbuka.", "effects": []}\nSemoga membantu.',
          finishReason: "stop",
        };
      },
    },
  );
  assert.equal(calls, 1);
  assert.equal(result.response.narrative, "Peta {kuno} itu terbuka.");
});

test("relaxes Gemini safety settings only when the server opts in", async (t) => {
  const seen = [];
  const respond = async (options) => {
    seen.push(options.providerOptions);
    await fakeStep(options);
    return {
      text: JSON.stringify({ narrative: "Hujan.", effects: [] }),
      finishReason: "stop",
    };
  };
  const run = (provider) =>
    agent.runNarrator(
      makeInput({ session: makeSession(provider), playerAction: "Aku diam." }),
      { generateText: respond },
    );

  await run("gemini");
  assert.equal(seen[0], undefined);

  process.env.FWORLD_GEMINI_SAFETY = "off";
  t.after(() => {
    delete process.env.FWORLD_GEMINI_SAFETY;
  });
  seen.length = 0;
  await run("gemini");
  assert.deepEqual(
    seen[0].google.safetySettings.map((entry) => entry.category),
    [
      "HARM_CATEGORY_HARASSMENT",
      "HARM_CATEGORY_HATE_SPEECH",
      "HARM_CATEGORY_SEXUALLY_EXPLICIT",
      "HARM_CATEGORY_DANGEROUS_CONTENT",
    ],
  );
  assert.ok(
    seen[0].google.safetySettings.every(
      (entry) => entry.threshold === "BLOCK_NONE",
    ),
  );

  seen.length = 0;
  await run("openrouter");
  assert.equal(seen[0], undefined);
});

test("turns reasoning off only where the provider accepts it", async (t) => {
  const seen = [];
  const respond = async (options) => {
    seen.push({
      providerOptions: options.providerOptions,
      reasoning: options.reasoning,
    });
    await fakeStep(options);
    return {
      text: JSON.stringify({ narrative: "Hujan.", effects: [] }),
      finishReason: "stop",
    };
  };
  const run = (provider, model) => {
    const session = makeSession(provider);
    session.ai.model = model;
    return agent.runNarrator(
      makeInput({ session, playerAction: "Aku diam." }),
      { generateText: respond },
    );
  };

  await run("gemini", "gemini-3.6-flash");
  assert.deepEqual(seen[0], {
    providerOptions: undefined,
    reasoning: undefined,
  });

  process.env.FWORLD_AI_REASONING = "off";
  process.env.FWORLD_GEMINI_SAFETY = "off";
  t.after(() => {
    delete process.env.FWORLD_AI_REASONING;
    delete process.env.FWORLD_GEMINI_SAFETY;
  });

  seen.length = 0;
  await run("gemini", "gemini-3.6-flash");
  assert.equal(seen[0].reasoning, "none");
  assert.equal(seen[0].providerOptions.google.thinkingConfig, undefined);
  assert.equal(seen[0].providerOptions.google.safetySettings.length, 4);

  seen.length = 0;
  await run("gemini", "gemini-3-pro-preview");
  assert.equal(seen[0].reasoning, "low");

  seen.length = 0;
  await run("gemini", "gemini-2.5-pro");
  assert.equal(seen[0].reasoning, undefined);

  seen.length = 0;
  await run("openrouter", "vendor/model-test");
  assert.equal(seen[0].reasoning, undefined);
  assert.deepEqual(seen[0].providerOptions, {
    openrouter: {
      reasoning: { enabled: false, effort: "none", exclude: true },
    },
  });

  seen.length = 0;
  await run("openrouter", "z-ai/glm-5.3-flash");
  assert.deepEqual(seen[0].providerOptions, {
    openrouter: { reasoning: { effort: "low" } },
  });
});

// Real SDK serialization: runNarrator builds the provider models itself, so
// only the transport is faked and the assertions read the outbound bodies.
function fakeProviderTransport(respond) {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : String(input);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    requests.push({ url, body, init });
    return respond(body, requests.length, url);
  };
  return {
    requests,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

function geminiCompletion(text) {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: { role: "model", parts: [{ text }] },
          finishReason: "STOP",
          index: 0,
        },
      ],
      usageMetadata: {
        promptTokenCount: 10,
        candidatesTokenCount: 5,
        totalTokenCount: 15,
      },
    }),
    { headers: { "content-type": "application/json" } },
  );
}

function openRouterCompletion(text) {
  return new Response(
    JSON.stringify({
      id: "gen-test",
      object: "chat.completion",
      created: 1,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: text },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    { headers: { "content-type": "application/json" } },
  );
}

const NARRATION = JSON.stringify({
  narrative: "Hujan reda.",
  effects: [],
  world: null,
  choices: [],
  questProposal: null,
  questIntent: null,
});

test("Gemini reasoning off serializes each model's documented floor", async (t) => {
  process.env.FWORLD_AI_REASONING = "off";
  t.after(() => {
    delete process.env.FWORLD_AI_REASONING;
  });
  const transport = fakeProviderTransport(() => geminiCompletion(NARRATION));
  t.after(transport.restore);

  const run = async (model) => {
    transport.requests.length = 0;
    const session = makeSession("gemini");
    session.ai.model = model;
    const result = await agent.runNarrator(
      makeInput({ session, playerAction: "Aku diam." }),
    );
    assert.equal(result.response.narrative, "Hujan reda.");
    assert.equal(transport.requests.length, 1);
    assert.match(
      transport.requests[0].url,
      /generativelanguage\.googleapis\.com\/v1beta\/models\/.*:generateContent/,
    );
    return transport.requests[0].body;
  };

  // Gemini 3.6 Flash: the installed SDK's minimum thinkingLevel.
  assert.deepEqual(
    (await run("gemini-3.6-flash")).generationConfig.thinkingConfig,
    { thinkingLevel: "minimal" },
  );
  // Gemini 3.8 Flash documents "low" as its floor, not "minimal".
  assert.deepEqual(
    (await run("gemini-3.8-flash")).generationConfig.thinkingConfig,
    { thinkingLevel: "low" },
  );
  // Gemini 2.5 Flash accepts a zero thinking budget.
  assert.deepEqual(
    (await run("gemini-2.5-flash")).generationConfig.thinkingConfig,
    { thinkingBudget: 0 },
  );
  // Gemini 3 Pro rejects "minimal"; its documented floor is "low".
  assert.deepEqual(
    (await run("gemini-3-pro-preview")).generationConfig.thinkingConfig,
    { thinkingLevel: "low" },
  );
  // Gemini 2.5 Pro cannot disable thinking, so no invalid zero is sent.
  assert.equal(
    (await run("gemini-2.5-pro")).generationConfig.thinkingConfig,
    undefined,
  );
});

test("reasoning enabled leaves Gemini and OpenRouter defaults intact", async (t) => {
  delete process.env.FWORLD_AI_REASONING;
  t.after(() => {
    delete process.env.FWORLD_AI_REASONING;
  });
  const transport = fakeProviderTransport((_body, _call, url) =>
    url.includes("openrouter.ai")
      ? openRouterCompletion(NARRATION)
      : geminiCompletion(NARRATION),
  );
  t.after(transport.restore);

  const run = async (provider, model) => {
    transport.requests.length = 0;
    const session = makeSession(provider);
    session.ai.model = model;
    await agent.runNarrator(makeInput({ session, playerAction: "Aku diam." }));
    assert.equal(transport.requests.length, 1);
    return transport.requests[0].body;
  };

  assert.equal(
    (await run("gemini", "gemini-3.6-flash")).generationConfig.thinkingConfig,
    undefined,
  );
  assert.equal(
    (await run("openrouter", "z-ai/glm-5.3-flash")).reasoning,
    undefined,
  );
});

test("OpenRouter reasoning off keeps mandatory reasoning at its floor", async (t) => {
  process.env.FWORLD_AI_REASONING = "off";
  t.after(() => {
    delete process.env.FWORLD_AI_REASONING;
  });
  const transport = fakeProviderTransport(() =>
    openRouterCompletion(NARRATION),
  );
  t.after(transport.restore);

  const run = async (model) => {
    transport.requests.length = 0;
    const session = makeSession("openrouter");
    session.ai.model = model;
    const result = await agent.runNarrator(
      makeInput({ session, playerAction: "Aku diam." }),
    );
    assert.equal(result.response.narrative, "Hujan reda.");
    assert.equal(transport.requests.length, 1);
    return transport.requests[0].body;
  };

  // GLM-5.3 always reasons, so asking for "none" is not a valid request; the
  // documented floor is effort "low" and the details must not be excluded.
  assert.deepEqual((await run("z-ai/glm-5.3-flash")).reasoning, {
    effort: "low",
  });
  // Gemini 3 Flash and Pro also reason mandatorily on OpenRouter: effort
  // "none" is rejected and excluding details would drop the tool-loop
  // signatures, so each family gets its accepted minimum level instead.
  assert.deepEqual((await run("google/gemini-3.6-flash")).reasoning, {
    effort: "minimal",
  });
  assert.deepEqual((await run("google/gemini-3.8-flash")).reasoning, {
    effort: "low",
  });
  assert.deepEqual((await run("google/gemini-3-pro-preview")).reasoning, {
    effort: "low",
  });
  assert.equal((await run("google/gemini-2.5-pro")).reasoning, undefined);
  assert.equal(
    (await run("google/gemini-2.5-pro-preview")).reasoning,
    undefined,
  );
  assert.deepEqual((await run("openai/gpt-4o-mini")).reasoning, {
    enabled: false,
    effort: "none",
    exclude: true,
  });
});

test("OpenRouter Gemini 3 tool continuations keep reasoning details", async (t) => {
  process.env.FWORLD_AI_REASONING = "off";
  t.after(() => {
    delete process.env.FWORLD_AI_REASONING;
  });
  const detail = {
    type: "reasoning.text",
    text: "Ambil detail item dulu.",
    signature: "sig-gemini-3",
    format: "google-gemini-v1",
  };
  const toolCallCompletion = (model, call) =>
    new Response(
      JSON.stringify({
        id: `gen-${call}`,
        object: "chat.completion",
        created: 1,
        model,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              reasoning_details: [detail],
              tool_calls: [
                {
                  id: `call-${call}`,
                  type: "function",
                  function: {
                    name: "get_item_details",
                    arguments: JSON.stringify({ itemId: "umbrella" }),
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  const transport = fakeProviderTransport((body, call) =>
    call % 2 === 1
      ? toolCallCompletion(body.model, call)
      : openRouterCompletion(NARRATION),
  );
  t.after(transport.restore);

  for (const [model, effort] of [
    ["google/gemini-3.6-flash", "minimal"],
    ["google/gemini-3.8-flash", "low"],
    ["google/gemini-3-pro-preview", "low"],
  ]) {
    transport.requests.length = 0;
    const session = makeSession("openrouter");
    session.ai.model = model;
    const result = await agent.runNarrator(
      makeInput({ session, playerAction: "Aku diam." }),
    );
    assert.equal(result.response.narrative, "Hujan reda.");
    assert.equal(transport.requests.length, 2);
    assert.deepEqual(transport.requests[0].body.reasoning, { effort });
    // The signed details come back on the tool loop instead of being dropped
    // by an exclude flag, which is what keeps the continuation valid.
    const continuation = transport.requests[1].body.messages.find(
      (message) => message.role === "assistant",
    );
    assert.equal(continuation.reasoning_details.length, 1);
    assert.equal(continuation.reasoning_details[0].type, "reasoning.text");
    assert.equal(continuation.reasoning_details[0].signature, detail.signature);
    assert.equal(continuation.reasoning_details[0].text, detail.text);
  }
});

test("reasoning off keeps opted-in Gemini safety settings on the repair", async (t) => {
  process.env.FWORLD_AI_REASONING = "off";
  process.env.FWORLD_GEMINI_SAFETY = "off";
  t.after(() => {
    delete process.env.FWORLD_AI_REASONING;
    delete process.env.FWORLD_GEMINI_SAFETY;
  });
  const transport = fakeProviderTransport((_body, call) =>
    geminiCompletion(call === 1 ? "not json" : NARRATION),
  );
  t.after(transport.restore);

  const session = makeSession("gemini");
  session.ai.model = "gemini-3.6-flash";
  const result = await agent.runNarrator(
    makeInput({ session, playerAction: "Aku diam." }),
  );
  assert.equal(result.response.narrative, "Hujan reda.");
  assert.equal(transport.requests.length, 2);
  for (const { body } of transport.requests) {
    assert.deepEqual(body.generationConfig.thinkingConfig, {
      thinkingLevel: "minimal",
    });
    assert.equal(body.safetySettings.length, 4);
    assert.ok(
      body.safetySettings.every((entry) => entry.threshold === "BLOCK_NONE"),
    );
  }
});

test("repairs choice generation after output-limit truncation", async () => {
  const session = makeSession("openrouter");
  const finished = [];
  let calls = 0;
  const result = await agent.runNarrator(
    makeInput({
      session,
      kind: "choices",
      playerAction: "",
      onAttemptFinish: (event) => finished.push(event),
    }),
    {
      generateText: async (options) => {
        calls += 1;
        assert.equal(
          options.maxOutputTokens,
          calls === 1 ? 4_096 : 8_192,
          "the repair gets output headroom for hidden reasoning",
        );
        if (calls === 1) {
          assert.match(options.system, /0–3 distinct/);
          assert.doesNotMatch(options.system, /exactly three|exactly 3/i);
          await fakeStep(options);
          return { text: '{"narrative":"', finishReason: "length" };
        }
        assert.equal(options.tools, undefined);
        assert.match(
          JSON.parse(options.prompt).correction.reason,
          /output token/i,
        );
        await fakeStep(options);
        return {
          text: JSON.stringify({
            narrative: "Pilihan tersedia.",
            effects: [],
            choices: [
              { id: "a", label: "Tawarkan bantuan" },
              { id: "b", label: "Tanya kabar" },
              { id: "c", label: "Biarkan dia memilih" },
            ],
          }),
          finishReason: "stop",
        };
      },
    },
  );

  assert.equal(calls, 2);
  assert.equal(finished.length, 2);
  assert.equal(result.response.choices.length, 3);
});

test("accepts zero or fewer than three choices and rejects more than three", async () => {
  const session = makeSession("openrouter");
  let emptyCalls = 0;
  const empty = await agent.runNarrator(
    makeInput({ session, kind: "choices", playerAction: "" }),
    {
      generateText: async (options) => {
        emptyCalls += 1;
        assert.ok(options.tools);
        assert.equal(options.tools.run_check, undefined);
        await fakeStep(options);
        return {
          text: JSON.stringify({
            narrative: "Aiko waits.",
            effects: [],
            choices: [],
          }),
        };
      },
    },
  );
  assert.equal(emptyCalls, 1);
  assert.deepEqual(empty.response.choices, []);
  let shortCalls = 0;
  const short = await agent.runNarrator(
    makeInput({ session, kind: "choices", playerAction: "" }),
    {
      generateText: async (options) => {
        shortCalls += 1;
        await fakeStep(options);
        return {
          text: JSON.stringify({
            narrative: "Aiko waits.",
            effects: [],
            choices: [
              { id: "a", label: "Ask" },
              { id: "b", label: "Wait" },
            ],
          }),
        };
      },
    },
  );
  assert.equal(shortCalls, 1);
  assert.equal(short.response.choices.length, 2);

  let invalidCalls = 0;
  await assert.rejects(
    agent.runNarrator(
      makeInput({ session, kind: "choices", playerAction: "" }),
      {
        generateText: async (options) => {
          invalidCalls += 1;
          await fakeStep(options);
          return {
            text: JSON.stringify({
              narrative: "Aiko waits.",
              effects: [],
              choices: [
                { id: "a", label: "Ask" },
                { id: "b", label: "Wait" },
                { id: "c", label: "Leave" },
                { id: "d", label: "Return" },
              ],
            }),
          };
        },
      },
    ),
    (error) => error instanceof runtimeModule.NarratorResponseError,
  );
  assert.equal(invalidCalls, 3);
});

test("reports when choice generation remains truncated after repair", async () => {
  const session = makeSession("openrouter");
  await assert.rejects(
    agent.runNarrator(
      makeInput({ session, kind: "choices", playerAction: "" }),
      {
        generateText: async (options) => {
          await fakeStep(options);
          return { text: '{"narrative":"', finishReason: "length" };
        },
      },
    ),
    (error) => {
      assert.equal(error.name, "NarratorResponseError");
      assert.match(error.message, /terpotong/i);
      assert.match(error.message, /coba lagi/i);
      assert.doesNotMatch(error.message, /narrative|choices|token server/i);
      return true;
    },
  );
});

test("keeps one computed check through one repair within three provider requests", async () => {
  const finished = [];
  let calls = 0;
  const result = await agent.runNarrator(
    makeInput({ onAttemptFinish: (event) => finished.push(event) }),
    {
      generateText: async (options) => {
        calls += 1;
        if (calls === 1) {
          await options.onLanguageModelCallStart({ callId: "check-tool" });
          const check = await options.tools.run_check.execute({
            attributeId: "charm",
            difficulty: 5,
            mode: "OFF",
          });
          await options.onLanguageModelCallEnd({
            callId: "check-tool",
            usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
            performance: { responseTimeMs: 37 },
          });
          await options.onLanguageModelCallStart({ callId: "proposal" });
          await options.onLanguageModelCallEnd({
            callId: "proposal",
            usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
            performance: { responseTimeMs: 37 },
          });
          return {
            text: JSON.stringify({
              narrative: "Aiko agrees.",
              effects: [{ type: "ADD_ITEM", target: "missing", quantity: 1 }],
            }),
          };
        } else {
          assert.equal(options.tools, undefined);
          const prompt = JSON.parse(options.prompt);
          assert.equal(prompt.correction.exactCheckResult.score, 5);
          assert.equal(prompt.correction.exactCheckResult.outcome, "SUCCESS");
          await fakeStep(options);
          return {
            text: JSON.stringify({ narrative: "Aiko agrees.", effects: [] }),
          };
        }
      },
    },
  );
  assert.equal(calls, 2);
  assert.equal(finished.length, 3);
  assert.equal(result.check.score, 5);
  assert.equal(result.response.narrative, "Aiko agrees.");
});

test("tools validate snapshot IDs, cap scoped memory, and memoize only one distinct check", async () => {
  const memoryOptions = [];
  let checks;
  const result = await agent.runNarrator(
    makeInput({
      playerAction: "I ask Aiko about the old promise.",
      searchMemory: async (_query, options) => {
        memoryOptions.push(options);
        return Array.from({ length: 8 }, (_, index) => ({
          id: `memory-${index}`,
          text: "x".repeat(1_000),
          kind: "message",
          visibility: "private",
          knownBy: ["aiko"],
          turnId: "memory-turn",
          sequence: index,
          role: "NPC",
          speakerId: "aiko",
          createdAt: "2026-10-01T00:00:00.000Z",
        }));
      },
    }),
    {
      generateText: async (options) => {
        await assert.rejects(
          Promise.resolve().then(() =>
            options.tools.get_npc_details.execute({ npcId: "missing" }),
          ),
          /interlocutor terpilih/,
        );
        await assert.rejects(
          Promise.resolve().then(() =>
            options.tools.get_item_details.execute({ itemId: "missing" }),
          ),
          /Item ID tidak ada/,
        );
        await assert.rejects(
          Promise.resolve().then(() =>
            options.tools.get_item_details.execute({ itemId: "unheld" }),
          ),
          /tidak ada di inventory/,
        );
        await assert.rejects(
          Promise.resolve().then(() =>
            options.tools.search_memory.execute({
              query: "old",
              sessionId: "other",
            }),
          ),
        );
        assert.deepEqual(
          await options.tools.search_memory.execute({
            query: "other actor",
            npcId: "bima",
          }),
          [],
        );
        const hits = await options.tools.search_memory.execute({
          query: "old promise",
          npcId: "aiko",
        });
        assert.ok(hits.length <= 5);
        assert.ok(
          hits.reduce((sum, hit) => sum + hit.id.length + hit.text.length, 0) <=
            4000,
        );
        assert.ok(JSON.stringify(hits).length <= 4000);
        assert.equal(memoryOptions[0].npcId, "aiko");
        assert.equal(memoryOptions[0].limit, 5);
        assert.ok(memoryOptions[0].maxChars <= 4000);
        assert.ok(memoryOptions[0].maxChars > 0);
        assert.equal(memoryOptions[0].signal, options.abortSignal);
        assert.equal(hits[0].kind, "message");
        assert.equal(hits[0].sequence, 0);
        assert.equal(hits[0].speakerId, "aiko");
        assert.equal(Object.hasOwn(hits[0], "knownBy"), false);
        assert.equal(memoryOptions.length, 1);
        assert.deepEqual(
          await options.tools.search_memory.execute({ query: "second query" }),
          [],
        );
        const npc = await options.tools.get_npc_details.execute({
          npcId: "aiko",
        });
        assert.deepEqual(npc.knowledge.privateKnowledge, [
          "She knows the lighthouse secret.",
        ]);
        assert.equal(npc.relationship.trust, 3);
        const item = await options.tools.get_item_details.execute({
          itemId: "umbrella",
        });
        assert.equal(item.description, "A blue umbrella.");
        assert.equal(item.quantity, 1);

        const params = {
          attributeId: "charm",
          difficulty: 5,
          mode: "OFF",
        };
        const check = await options.tools.run_check.execute(params);
        assert.deepEqual(await options.tools.run_check.execute(params), check);
        await assert.rejects(
          Promise.resolve().then(() =>
            options.tools.run_check.execute({ ...params, difficulty: 6 }),
          ),
          /Only one distinct check/,
        );
        checks = check;
        await fakeStep(options);
        return {
          text: JSON.stringify({ narrative: "Aiko accepts.", effects: [] }),
        };
      },
    },
  );
  assert.equal(result.check, checks);
  assert.equal(result.check.outcome, "SUCCESS");
  assert.equal(result.response.type, "narrative");
});

test("player memory search returns player-known facts without NPC-private facts", async () => {
  let searchOptions;
  let results;
  await agent.runNarrator(
    makeInput({
      playerAction: "I search the notes for the courier's letter.",
      searchMemory: async (_query, options) => {
        searchOptions = options;
        return [
          {
            id: "player-history",
            kind: "message",
            text: "The courier hid the letter by the west fountain.",
            sequence: 4,
            role: "NPC",
            createdAt: "2026-10-01T00:00:00.000Z",
          },
          {
            id: "public-route",
            kind: "fact",
            text: "The western road leads to the fountain.",
            visibility: "public",
            knownBy: [],
            createdAt: "2026-10-01T00:00:00.000Z",
          },
          {
            id: "private-npc-note",
            kind: "fact",
            text: "Aiko keeps the lighthouse key.",
            visibility: "private",
            knownBy: ["aiko"],
            createdAt: "2026-10-01T00:00:00.000Z",
          },
          {
            id: "player-secret-note",
            kind: "fact",
            text: "Ren knows where the courier hid the letter.",
            visibility: "private",
            knownBy: ["player"],
            createdAt: "2026-10-01T00:00:01.000Z",
          },
        ];
      },
    }),
    {
      generateText: async (options) => {
        results = await options.tools.search_memory.execute({
          query: "courier letter",
        });
        await fakeStep(options);
        return {
          text: JSON.stringify({
            narrative: "The note is still readable.",
            effects: [],
          }),
        };
      },
    },
  );
  assert.equal(searchOptions.npcId, undefined);
  assert.deepEqual(
    results.map((hit) => [hit.kind, hit.id]),
    [
      ["message", "player-history"],
      ["fact", "public-route"],
      ["fact", "player-secret-note"],
    ],
  );
});

test("opening discards world and effects while preserving narration and choices", async () => {
  let calls = 0;
  const result = await agent.runNarrator(
    makeInput({ kind: "opening", playerAction: "" }),
    {
      generateText: async (options) => {
        calls += 1;
        assert.equal(options.tools, undefined);
        return {
          text: JSON.stringify({
            narrative: "The cafe opens.",
            effects: [
              { type: "ADD_FACT", text: "An ignored opening proposal." },
            ],
            world: {
              location: "Model-proposed location",
              scene: "Model-proposed scene",
            },
            choices: [
              { id: "choice-1", label: "Ask Bima" },
              { id: "choice-2", label: "Watch the door" },
            ],
          }),
        };
      },
    },
  );
  assert.equal(calls, 1);
  assert.equal(result.response.effects.length, 0);
  assert.equal(result.response.world, undefined);
  assert.equal(result.application, null);
  assert.equal(result.response.choices.length, 2);
  assert.equal(result.response.narrative, "The cafe opens.");
});

test("an opening commits when the model sends malformed effects", async () => {
  let calls = 0;
  const result = await agent.runNarrator(
    makeInput({ kind: "opening", playerAction: "" }),
    {
      generateText: async (options) => {
        calls += 1;
        await fakeStep(options);
        return {
          text: JSON.stringify({
            narrative: "The cafe opens.",
            effects: [
              { type: "ADD_FACT", text: "Ignored.", scope: "scene" },
              { type: "SET_FLAGX", target: "x", value: true },
            ],
          }),
        };
      },
    },
  );
  assert.equal(calls, 1);
  assert.equal(result.response.narrative, "The cafe opens.");
  assert.equal(result.response.effects.length, 0);
  assert.equal(result.response.world, undefined);
  assert.equal(result.application, null);
});

test("uses OpenRouter only when selected in the session snapshot", async () => {
  const session = makeSession("openrouter");
  const result = await agent.runNarrator(makeInput({ session }), {
    generateText: async (options) => {
      assert.equal(options.model.modelId, "vendor/model-test");
      assert.match(options.model.provider, /openrouter/i);
      await fakeStep(options, undefined);
      return { text: JSON.stringify({ narrative: "Ready.", effects: [] }) };
    },
  });
  assert.equal(result.response.narrative, "Ready.");
});

test("pins OpenRouter Gemini tool continuations to one provider", async () => {
  const originalFetch = globalThis.fetch;
  const requestBodies = [];
  globalThis.fetch = async (input, init) => {
    const raw =
      init?.body ??
      (input instanceof Request ? await input.clone().text() : "");
    const body = JSON.parse(raw);
    requestBodies.push(body);
    const toolCall = requestBodies.length === 1;
    return new Response(
      JSON.stringify({
        id: `gen-${requestBodies.length}`,
        object: "chat.completion",
        created: 1,
        model: body.model,
        choices: [
          {
            index: 0,
            message: toolCall
              ? {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      index: 0,
                      id: "call-item-details",
                      type: "function",
                      function: {
                        name: "get_item_details",
                        arguments: JSON.stringify({ itemId: "umbrella" }),
                      },
                    },
                  ],
                }
              : {
                  role: "assistant",
                  content: JSON.stringify({
                    narrative: "Ready.",
                    effects: [],
                    world: null,
                    choices: [],
                    questProposal: null,
                    questIntent: null,
                  }),
                },
            finish_reason: toolCall ? "tool_calls" : "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { headers: { "Content-Type": "application/json" } },
    );
  };

  try {
    const gemini = makeSession("openrouter");
    gemini.ai.model = "google/gemini-3.6-flash";
    const result = await agent.runNarrator(makeInput({ session: gemini }));
    assert.equal(result.response.narrative, "Ready.");
    assert.deepEqual(
      requestBodies.slice(0, 2).map(({ provider }) => provider),
      [
        { order: ["google-ai-studio"], allow_fallbacks: false },
        { order: ["google-ai-studio"], allow_fallbacks: false },
      ],
    );

    const otherModel = makeSession("openrouter");
    otherModel.ai.model = "openai/gpt-4o-mini";
    await agent.runNarrator(makeInput({ session: otherModel }));
    assert.equal(requestBodies[2].provider, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fails the active attempt without fabricating usage after a provider error", async () => {
  const started = [];
  const finished = [];
  await assert.rejects(
    agent.runNarrator(
      makeInput({
        onAttemptStart: (event) => started.push(event),
        onAttemptFinish: (event) => finished.push(event),
      }),
      {
        generateText: async (options) => {
          await options.onLanguageModelCallStart({ callId: "failed-request" });
          throw new Error("provider unavailable");
        },
      },
    ),
    /provider unavailable/,
  );
  assert.equal(started.length, 1);
  assert.equal(started[0].status, "started");
  assert.equal(started[0].usage, null);
  assert.equal(started[0].latencyMs, null);
  assert.equal(finished.length, 1);
  assert.equal(finished[0].status, "failed");
  assert.equal(finished[0].usage, null);
  assert.equal(typeof finished[0].latencyMs, "number");
});

test("keeps principal context scoped and unaffected by unrelated actors or items", async () => {
  const session = makeSession();
  const relationships = Array.from({ length: 180 }, (_, index) => ({
    id: `rel-${String(index).padStart(3, "0")}`,
    name: `Relationship ${String(index).padStart(3, "0")}`,
    min: -10,
    max: 10,
    defaultValue: 0,
  }));
  const npcs = ["aiko", "bima", "citra"].map((id) => ({
    id,
    name: id,
    description: `${id} waits nearby.`,
    personality: ["patient"],
    goals: ["keep the peace"],
    privateKnowledge: [`${id.toUpperCase()} private knowledge.`],
    initialRelationships: Object.fromEntries(
      relationships.map(({ id }) => [id, 0]),
    ),
  }));
  const valuesFor = (value) =>
    Object.fromEntries(relationships.map(({ id }) => [id, value]));
  session.definitionSnapshot.relationships = relationships;
  session.definitionSnapshot.npcs = npcs;
  session.state.relationships = npcs.map((npc, index) => ({
    npcId: npc.id,
    values: valuesFor([7, 3, -4][index]),
  }));
  session.state.world.activeCharacters = ["player", "aiko", "bima"];
  session.state.facts = [
    {
      id: "public-archive",
      text: "The archive opens at dusk.",
      visibility: "public",
      knownBy: [],
      createdAt: "2026-10-01T00:00:00.000Z",
      source: "story",
    },
    {
      id: "aiko-fact",
      text: "Aiko knows the archive's hidden stair.",
      visibility: "private",
      knownBy: ["aiko"],
      createdAt: "2026-10-01T00:00:00.000Z",
      source: "story",
    },
    {
      id: "bima-fact",
      text: "Bima's private archive secret.",
      visibility: "private",
      knownBy: ["bima"],
      createdAt: "2026-10-01T00:00:00.000Z",
      source: "story",
    },
  ];
  const history = [
    {
      id: "public-message",
      sessionId: session.id,
      turnId: "turn-1",
      sequence: 0,
      role: "NARRATOR",
      content: "The public archive bell rings.",
      visibility: "public",
      knownBy: ["player"],
      createdAt: "2026-10-01T00:00:00.000Z",
    },
    {
      id: "aiko-message",
      sessionId: session.id,
      turnId: "turn-2",
      sequence: 1,
      role: "NPC",
      speakerId: "aiko",
      content: "Aiko's archive clue.",
      visibility: "private",
      knownBy: ["player", "aiko"],
      createdAt: "2026-10-01T00:00:00.000Z",
    },
    {
      id: "bima-message",
      sessionId: session.id,
      turnId: "turn-3",
      sequence: 2,
      role: "NPC",
      speakerId: "bima",
      content: "Bima's private archive conversation.",
      visibility: "private",
      knownBy: ["player", "bima"],
      createdAt: "2026-10-01T00:00:00.000Z",
    },
    {
      id: "legacy-message",
      sessionId: session.id,
      turnId: "turn-4",
      sequence: 3,
      role: "NPC",
      speakerId: "bima",
      content: "Unknown legacy conversation.",
      createdAt: "2026-10-01T00:00:00.000Z",
    },
  ];
  const storySummaries = [
    {
      sessionId: session.id,
      fromSequence: 0,
      toSequence: 3,
      summary: "The public archive clue.",
      sourceDigest: "public-digest",
      visibility: "public",
      knownBy: [],
      createdAt: "2026-10-01T00:00:00.000Z",
    },
    {
      sessionId: session.id,
      fromSequence: 4,
      toSequence: 7,
      summary: "Aiko's earlier hidden-stair clue.",
      sourceDigest: "aiko-digest",
      visibility: "private",
      knownBy: ["aiko"],
      createdAt: "2026-10-01T00:00:00.000Z",
    },
    {
      sessionId: session.id,
      fromSequence: 8,
      toSequence: 11,
      summary: "Bima's unrelated private archive secret.",
      sourceDigest: "bima-digest",
      visibility: "private",
      knownBy: ["bima"],
      createdAt: "2026-10-01T00:00:00.000Z",
    },
  ];
  const lore = [
    {
      id: "aiko-lore",
      kind: "character",
      name: "Aiko archive notes",
      aliases: [],
      summary: "Aiko local notes.",
      body: "Aiko archive information.",
      tags: [],
      visibility: "narrator",
      metadata: { actorId: "aiko" },
      provenance: { sourceId: "test" },
    },
    {
      id: "bima-lore",
      kind: "character",
      name: "Bima private notes",
      aliases: [],
      summary: "Bima private notes.",
      body: "Bima's private lore secret.",
      tags: [],
      visibility: "narrator",
      metadata: { actorId: "bima" },
      provenance: { sourceId: "test" },
    },
  ];

  const runAndCapture = async (candidate) => {
    let captured;
    const result = await agent.runNarrator(
      makeInput({
        session: candidate,
        playerAction: "I ask Aiko about the archive.",
        history,
        storySummaries,
        lore,
      }),
      {
        generateText: async (options) => {
          const promptText = `${options.system}\n${options.prompt}`;
          const prompt = JSON.parse(options.prompt);
          const context = prompt.context;
          captured = promptText;
          assert.deepEqual(
            context.activeNpcs.map((npc) => npc.id),
            ["aiko", "bima"],
          );
          assert.ok(
            context.activeNpcs.every((npc) => !("privateKnowledge" in npc)),
          );
          assert.ok(context.state.relationships.length > 0);
          assert.ok(
            context.state.relationships.every(({ npcId }) => npcId === "aiko"),
          );
          assert.equal(
            context.state.relationships.find(({ id }) => id === "rel-000")
              .value,
            7,
          );
          assert.deepEqual(context.npcKnowledge.privateKnowledge, [
            "AIKO private knowledge.",
          ]);
          const serialized = JSON.stringify(prompt);
          assert.match(serialized, /Aiko knows the archive's hidden stair/);
          assert.match(serialized, /Aiko's earlier hidden-stair clue/);
          assert.match(serialized, /Aiko's archive clue/);
          assert.doesNotMatch(
            serialized,
            /Bima's private|Bima private|Unknown legacy/,
          );
          assert.ok(options.prompt.length <= 24_000);
          assert.ok(
            options.system.length + options.prompt.length <=
              contextModule.MAX_CONTEXT_CHARS,
          );
          await assert.rejects(
            Promise.resolve().then(() =>
              options.tools.get_npc_details.execute({ npcId: "bima" }),
            ),
            /interlocutor terpilih/,
          );
          const details = await options.tools.get_npc_details.execute({
            npcId: "aiko",
          });
          assert.equal(details.relationship["rel-000"], 7);
          assert.deepEqual(details.knowledge.privateKnowledge, [
            "AIKO private knowledge.",
          ]);
          await fakeStep(options);
          return {
            text: JSON.stringify({
              narrative: "The scene continues.",
              effects: [],
            }),
          };
        },
      },
    );
    assert.equal(result.response.narrative, "The scene continues.");
    return captured;
  };

  const ordinaryPrompt = await runAndCapture(session);
  const expanded = structuredClone(session);
  expanded.definitionSnapshot.npcs.push(
    ...Array.from({ length: 1_000 }, (_, index) => ({
      id: `remote-${index}`,
      name: `Remote ${index}`,
      description: `Unrelated profile ${index}.`,
      personality: [],
      goals: [],
      privateKnowledge: [`Remote secret ${index}.`],
    })),
  );
  expanded.definitionSnapshot.items.push(
    ...Array.from({ length: 1_000 }, (_, index) => ({
      id: `unheld-${index}`,
      name: `Unheld ${index}`,
      description: `Unrelated item ${index}.`,
      stackable: false,
      consumable: false,
      effects: [],
      tags: [],
    })),
  );
  assert.equal(await runAndCapture(expanded), ordinaryPrompt);
});

test("allows input above the former context limit without increasing output", async () => {
  const session = makeSession();
  session.definitionSnapshot.player.description = "x".repeat(480_000);
  let captured;
  const result = await agent.runNarrator(makeInput({ session }), {
    generateText: async (options) => {
      captured = options.system.length + options.prompt.length;
      assert.equal(options.maxOutputTokens, 4_096);
      assert.match(options.prompt, /x{480000}/);
      return {
        text: JSON.stringify({
          narrative: "Hujan turun.",
          effects: [],
        }),
        finishReason: "stop",
      };
    },
  });
  assert.ok(captured > 480_000 && captured <= 512_000);
  assert.equal(result.response.narrative, "Hujan turun.");
});

test("fails before the provider when required context exceeds its limit", async () => {
  const session = makeSession();
  session.definitionSnapshot.player.description = "x".repeat(512_000);
  let providerCalled = false;
  await assert.rejects(
    agent.runNarrator(makeInput({ session }), {
      generateText: async () => {
        providerCalled = true;
        return { text: "{}" };
      },
    }),
    (error) => {
      assert.ok(error instanceof contextModule.NarratorContextError);
      assert.ok(error.actualChars > error.maxChars);
      assert.equal(error.maxChars, 512_000);
      assert.equal(error.maxTokens, 128_000);
      assert.match(error.message, new RegExp(String(error.actualChars)));
      assert.match(error.message, /512000 karakter dan 128000 token/);
      assert.match(error.message, /ringkas konfigurasi game atau aksi pemain/i);
      return true;
    },
  );
  assert.equal(providerCalled, false);
});

test("counts the runtime item instructions in a near-limit repaired turn", async () => {
  const overheads = [];
  await agent.runNarrator(makeInput(), {
    generateText: async (options) => {
      overheads.push(options.system.length + options.prompt.length);
      return {
        text: JSON.stringify({ narrative: "Hujan.", effects: [] }),
        finishReason: "stop",
      };
    },
  });
  assert.equal(overheads.length, 1);
  const session = makeSession();
  session.definitionSnapshot.player.description = "x".repeat(
    contextModule.MAX_CONTEXT_CHARS - overheads[0] - 2_000,
  );
  const lengths = [];
  let estimatedChars = 0;
  let telemetry;
  const result = await agent.runNarrator(
    makeInput({
      session,
      onContext: (value) => {
        telemetry = value;
      },
      estimateTokens: (chars) => {
        estimatedChars = chars;
        return {
          approximateTokens: Math.ceil(chars / 4),
          method: "test-ratio",
        };
      },
    }),
    {
      generateText: async (options) => {
        const chars = options.system.length + options.prompt.length;
        lengths.push(chars);
        assert.match(options.system, /Dynamic items: REGISTER_ITEM/);
        assert.ok(chars <= contextModule.MAX_CONTEXT_CHARS);
        if (lengths.length === 1) {
          return { text: "bukan json", finishReason: "stop" };
        }
        return {
          text: JSON.stringify({ narrative: "Hujan turun.", effects: [] }),
          finishReason: "stop",
        };
      },
    },
  );
  assert.equal(lengths.length, 2);
  assert.ok(lengths[1] > lengths[0]);
  assert.ok(lengths[1] <= contextModule.MAX_CONTEXT_CHARS);
  assert.ok(estimatedChars >= lengths[1]);
  assert.equal(telemetry.contextChars, estimatedChars);
  assert.equal(telemetry.tokenEstimateMethod, "test-ratio");
  assert.equal(result.response.narrative, "Hujan turun.");
});

test("rejects an over-limit repair before a second provider call", async () => {
  const overheads = [];
  await agent.runNarrator(makeInput(), {
    generateText: async (options) => {
      overheads.push(options.system.length + options.prompt.length);
      return {
        text: JSON.stringify({ narrative: "Hujan.", effects: [] }),
        finishReason: "stop",
      };
    },
  });
  const session = makeSession();
  session.definitionSnapshot.player.description = "x".repeat(
    contextModule.MAX_CONTEXT_CHARS - overheads[0] - 300,
  );
  let calls = 0;
  await assert.rejects(
    agent.runNarrator(makeInput({ session }), {
      generateText: async () => {
        calls += 1;
        return { text: "x".repeat(4_000), finishReason: "stop" };
      },
    }),
    (error) => {
      assert.ok(error instanceof contextModule.NarratorContextError);
      assert.ok(error.actualChars > error.maxChars);
      assert.equal(error.maxChars, contextModule.MAX_CONTEXT_CHARS);
      return true;
    },
  );
  assert.equal(calls, 1);
});
test("dead off-scene identities remain available for returns without private details", () => {
  const session = makeSession();
  session.definitionSnapshot.npcs.push({
    id: "sava",
    name: "Sava",
    personality: [],
    goals: [],
    privateKnowledge: ["SAVA_PRIVATE_SECRET"],
    initialRelationships: {},
  });
  session.state.world.npcPresence = { sava: "absent" };
  session.state.world.npcLifecycle = { sava: "dead" };
  session.state.facts.push({
    id: "sava-secret",
    text: "SAVA_PRIVATE_FACT",
    visibility: "private",
    knownBy: ["sava"],
    createdAt: "2026-10-01T00:00:00.000Z",
    source: "story",
  });
  const result = contextModule.buildNarratorContext(
    makeInput({
      session,
      history: [],
      playerAction: "I ask Aiko how Sava can return.",
    }),
  );
  const context = JSON.parse(result.prompt).context;
  assert.deepEqual(result.audience, { kind: "npc", npcId: "aiko" });
  assert.deepEqual(context.knownNpcIdentities, [{ id: "sava", name: "Sava" }]);
  assert.equal(
    context.activeNpcs.some(({ id }) => id === "sava"),
    false,
  );
  assert.doesNotMatch(result.prompt, /SAVA_PRIVATE_SECRET|SAVA_PRIVATE_FACT/);
});

test("mapless explicit absence prevents NPC-scoped narrator selection", () => {
  const session = makeSession();
  const npc = session.definitionSnapshot.npcs[0];
  npc.id = "sava";
  npc.name = "Sava";
  session.worldMap = undefined;
  session.state.world.activeCharacters = ["player", "sava"];
  for (const presence of ["absent", { present: false }]) {
    session.state.world.npcPresence = { sava: presence };
    assert.deepEqual(contextModule.narratorParticipants(session), ["player"]);
    assert.equal(
      contextModule.selectPrincipalNpc(session, "I ask Sava for help."),
      undefined,
    );
  }
  session.state.world.npcPresence = {};
  assert.equal(
    contextModule.selectPrincipalNpc(session, "I ask Sava for help."),
    "sava",
  );
});

test("only explicit NPC address grants private context or NPC-scoped tools", async () => {
  const session = makeSession();
  const npc = session.definitionSnapshot.npcs[0];
  npc.id = "sava";
  npc.name = "Sava";
  npc.privateKnowledge = ["Sava's private lighthouse clue."];
  session.state.relationships = [{ npcId: "sava", values: { trust: 3 } }];
  session.state.world.activeCharacters = ["player", "sava"];
  session.state.facts = [
    {
      id: "sava-secret",
      text: "Sava alone knows the lighthouse entrance.",
      visibility: "private",
      knownBy: ["sava"],
      createdAt: "2026-10-01T00:00:00.000Z",
      source: "story",
    },
  ];
  const history = [
    {
      id: "sava-private-message",
      sessionId: session.id,
      turnId: "sava-private-turn",
      sequence: 0,
      role: "NPC",
      speakerId: "sava",
      content: "Sava whispers about the hidden lighthouse stair.",
      visibility: "private",
      knownBy: ["sava"],
      createdAt: "2026-10-01T00:00:00.000Z",
    },
  ];
  const storySummaries = [
    {
      sessionId: session.id,
      fromSequence: 0,
      toSequence: 0,
      summary: "Sava secretly found a hidden lighthouse stair.",
      sourceDigest: "sava-digest",
      visibility: "private",
      knownBy: ["sava"],
      createdAt: "2026-10-01T00:00:00.000Z",
    },
  ];
  const lore = [
    {
      id: "sava-lore",
      kind: "character",
      name: "Sava's lighthouse clue",
      aliases: [],
      summary: "Sava knows the lighthouse stair.",
      body: "Sava alone knows the hidden lighthouse stair.",
      tags: [],
      visibility: "narrator",
      metadata: { actorId: "sava" },
      provenance: { sourceId: "test" },
    },
  ];

  assert.equal(
    contextModule.selectPrincipalNpc(
      session,
      "Privately ask Sava to show the lighthouse clue.",
    ),
    "sava",
  );
  assert.equal(
    contextModule.selectPrincipalNpc(
      session,
      "Sava, tell me about the lighthouse.",
    ),
    "sava",
  );
  assert.equal(
    contextModule.selectPrincipalNpc(
      session,
      "I remember a story about Sava and the lighthouse.",
    ),
    undefined,
  );
  assert.equal(
    contextModule.selectPrincipalNpc(
      session,
      "I remember asking Sava about the lighthouse.",
    ),
    undefined,
  );
  assert.equal(
    contextModule.selectPrincipalNpc(
      session,
      "I ask Sava's friend about the lighthouse.",
    ),
    undefined,
  );

  const capture = async (playerAction, addressed) => {
    let memorySearches = 0;
    const result = await agent.runNarrator(
      makeInput({
        session,
        history,
        playerAction,
        storySummaries,
        lore,
        searchMemory: async () => {
          memorySearches += 1;
          return [];
        },
      }),
      {
        generateText: async (options) => {
          const prompt = JSON.parse(options.prompt);
          const context = prompt.context;
          const serialized = JSON.stringify(prompt);
          if (addressed) {
            assert.deepEqual(context.actorScope, {
              kind: "npc",
              npcId: "sava",
            });
            assert.deepEqual(context.npcKnowledge.privateKnowledge, [
              "Sava's private lighthouse clue.",
            ]);
            assert.match(
              serialized,
              /Sava alone knows the lighthouse entrance/,
            );
            assert.match(
              serialized,
              /Sava whispers about the hidden lighthouse stair/,
            );
            assert.match(
              serialized,
              /Sava secretly found a hidden lighthouse stair/,
            );
            assert.match(
              serialized,
              /Sava alone knows the hidden lighthouse stair/,
            );
            assert.deepEqual(
              await options.tools.search_memory.execute({
                query: "lighthouse",
                npcId: "another-npc",
              }),
              [],
            );
            await assert.rejects(
              Promise.resolve().then(() =>
                options.tools.get_npc_details.execute({ npcId: "another-npc" }),
              ),
              /interlocutor terpilih/,
            );
          } else {
            assert.deepEqual(context.actorScope, { kind: "player-narrator" });
            assert.equal(context.npcKnowledge, null);
            assert.deepEqual(context.state.relationships, []);
            assert.doesNotMatch(
              serialized,
              /Sava's private lighthouse clue|Sava alone knows|Sava whispers|Sava secretly found/,
            );
            await assert.rejects(
              Promise.resolve().then(() =>
                options.tools.get_npc_details.execute({ npcId: "sava" }),
              ),
              /interlocutor terpilih/,
            );
            assert.deepEqual(
              await options.tools.search_memory.execute({
                query: "lighthouse",
                npcId: "sava",
              }),
              [],
            );
          }
          await fakeStep(options);
          return {
            text: JSON.stringify({
              narrative: "The scene continues.",
              effects: [],
            }),
          };
        },
      },
    );
    assert.equal(result.response.type, "narrative");
    assert.equal(memorySearches, 0);
  };

  await capture("I ask Sava about the lighthouse.", true);
  await capture("Sava, tell me about the lighthouse.", true);
  await capture("I remember a story about Sava and the lighthouse.", false);
});

test("relationship catalog exposes ids without a principal while values stay principal-only", () => {
  const session = makeSession();
  session.definitionSnapshot.relationships.push({
    id: "tarik",
    name: "Ketertarikan",
    min: -10,
    max: 10,
    defaultValue: 0,
  });
  session.state.relationships = [
    { npcId: "aiko", values: { trust: 3, tarik: 9 } },
  ];

  const anonymous = contextModule.buildNarratorContext(
    makeInput({ session, playerAction: "I watch the rain." }),
  );
  const anonymousContext = JSON.parse(anonymous.prompt).context;
  assert.deepEqual(anonymousContext.actorScope, { kind: "player-narrator" });
  assert.deepEqual(anonymousContext.state.relationships, []);
  assert.deepEqual(anonymousContext.game.relationshipCatalog, [
    { id: "trust", name: "Trust" },
    { id: "tarik", name: "Ketertarikan" },
  ]);
  assert.doesNotMatch(anonymous.prompt, /"values"|"tarik":9/);
  assert.match(
    anonymous.system,
    /RELATIONSHIP_CHANGE target must be one of the ids in game\.relationshipCatalog/,
  );

  const addressed = JSON.parse(
    contextModule.buildNarratorContext(
      makeInput({ session, playerAction: "I ask Aiko about the rain." }),
    ).prompt,
  ).context;
  assert.deepEqual(addressed.actorScope, { kind: "npc", npcId: "aiko" });
  assert.deepEqual(
    addressed.game.relationshipCatalog,
    anonymousContext.game.relationshipCatalog,
  );
  assert.deepEqual(addressed.state.relationships, [
    { npcId: "aiko", id: "trust", name: "Trust", value: 3 },
    { npcId: "aiko", id: "tarik", name: "Ketertarikan", value: 9 },
  ]);
});

test("movement turns scope the principal and NPC tools to the allowed destination", async () => {
  const session = makeSession();
  session.state.world.locationId = "loc:cafe";
  session.state.world.location = "Cafe Nami";
  session.state.world.activeCharacters = ["player"];
  session.state.world.npcPresence = { aiko: { locationId: "loc:harbor" } };
  session.definitionSnapshot.npcs.push({
    id: "bima",
    name: "Bima",
    personality: [],
    goals: [],
    privateKnowledge: ["Bima's private cargo lead."],
    initialRelationships: {},
  });
  const worldMap = {
    locations: [
      { id: "loc:cafe", name: "Cafe Nami", aliases: ["cafe"], npcIds: [] },
      { id: "loc:harbor", name: "Harbor", aliases: ["harbor"], npcIds: [] },
    ],
    connections: [{ fromId: "loc:cafe", toId: "loc:harbor" }],
    flags: {},
  };
  const addressed =
    "I ask Aiko about the lighthouse as we travel to the harbor.";
  const allowed = { kind: "allowed", fromId: "loc:cafe", toId: "loc:harbor" };
  const blocked = { kind: "blocked", fromId: "loc:cafe", toId: "loc:harbor" };

  const capture = async ({
    playerAction,
    movement,
    scoped,
    destinationActive,
  }) => {
    let details;
    const result = await agent.runNarrator(
      makeInput({
        session,
        playerAction,
        worldMap,
        movement,
        effectContext: { worldMap, loreEntries: [], playerAction },
      }),
      {
        generateText: async (options) => {
          const prompt = JSON.parse(options.prompt);
          const localNpcIds = prompt.context.activeNpcs.map(({ id }) => id);
          assert.equal(
            localNpcIds.includes("aiko"),
            destinationActive,
            "scene participants must follow the effective location",
          );
          if (scoped) {
            assert.deepEqual(prompt.context.actorScope, {
              kind: "npc",
              npcId: "aiko",
            });
            details = await Promise.resolve().then(() =>
              options.tools.get_npc_details.execute({ npcId: "aiko" }),
            );
            await assert.rejects(
              Promise.resolve().then(() =>
                options.tools.get_npc_details.execute({ npcId: "bima" }),
              ),
              /interlocutor terpilih/,
            );
          } else {
            assert.deepEqual(prompt.context.actorScope, {
              kind: "player-narrator",
            });
            assert.equal(prompt.context.npcKnowledge, null);
            const serialized = JSON.stringify(prompt);
            for (const hidden of [
              "She knows the lighthouse secret.",
              "Bima's private cargo lead.",
            ]) {
              assert.equal(serialized.includes(hidden), false, hidden);
            }
            await assert.rejects(
              Promise.resolve().then(() =>
                options.tools.get_npc_details.execute({ npcId: "aiko" }),
              ),
              /interlocutor terpilih/,
            );
          }
          await fakeStep(options);
          return {
            text: JSON.stringify({
              narrative: "The journey continues.",
              effects: [],
            }),
          };
        },
      },
    );
    return { result, details };
  };

  const positive = await capture({
    playerAction: addressed,
    movement: allowed,
    scoped: true,
    destinationActive: true,
  });
  assert.equal(positive.details.name, "Aiko");
  assert.deepEqual(positive.details.knowledge.privateKnowledge, [
    "She knows the lighthouse secret.",
  ]);
  assert.equal(
    positive.result.application.state.world.locationId,
    "loc:harbor",
  );
  assert.ok(
    positive.result.application.state.world.activeCharacters.includes("aiko"),
  );

  const denied = await capture({
    playerAction: addressed,
    movement: blocked,
    scoped: false,
    destinationActive: false,
  });
  assert.equal(denied.result.application.state.world.locationId, "loc:cafe");
  assert.ok(
    !denied.result.application.state.world.activeCharacters.includes("aiko"),
  );

  const mention = await capture({
    playerAction: "I remember Aiko as we travel to the harbor.",
    movement: allowed,
    scoped: false,
    destinationActive: true,
  });
  assert.equal(mention.result.application.state.world.locationId, "loc:harbor");
  assert.ok(
    mention.result.application.state.world.activeCharacters.includes("aiko"),
  );
});

test("hides actor-bound lore from a different principal", async () => {
  const session = makeSession();
  session.state.world.location = "Cafe Nami";
  session.state.world.locationId = "loc:cafe";
  session.state.world.discoveredLoreIds = [];
  const worldMap = {
    locations: [
      { id: "loc:cafe", name: "Cafe Nami", aliases: [], npcIds: ["aiko"] },
    ],
    connections: [],
    flags: {},
  };
  const secret = {
    id: "secret:bima-mural",
    kind: "other",
    name: "Bima's sealed mural note",
    aliases: [],
    summary: "Only Bima knows the writing behind the frame.",
    body: "Bima alone can read the hidden inscription.",
    tags: [],
    visibility: "discovery",
    metadata: {
      actorId: "bima",
      discoverAt: ["loc:cafe"],
      discoveryKeywords: ["mural"],
    },
    provenance: { sourceId: "test" },
  };
  const playerAction = "Aiko, I inspect the mural.";
  const prompts = [];
  let calls = 0;
  const result = await agent.runNarrator(
    makeInput({
      session,
      playerAction,
      worldMap,
      lore: [secret],
      effectContext: { worldMap, loreEntries: [secret], playerAction },
    }),
    {
      generateText: async (options) => {
        calls += 1;
        prompts.push({
          text: `${options.system}\n${options.prompt}`,
          value: JSON.parse(options.prompt),
        });
        await fakeStep(options);
        return {
          text: JSON.stringify({
            narrative: "The mural remains unread.",
            effects:
              calls === 1 ? [{ type: "DISCOVER_LORE", loreId: secret.id }] : [],
          }),
        };
      },
    },
  );

  assert.equal(calls, 2);
  for (const { text, value } of prompts) {
    for (const hidden of [
      secret.id,
      secret.name,
      secret.summary,
      secret.body,
    ]) {
      assert.equal(text.includes(hidden), false, hidden);
    }
    assert.deepEqual(value.context.lore, []);
  }
  assert.deepEqual(result.response.effects, []);
  assert.deepEqual(result.application.state.world.discoveredLoreIds, []);
});

test("uses opaque discovery handles across a gated lore repair", async () => {
  const session = makeSession();
  session.state.world.location = "Vault";
  session.state.world.locationId = "loc:vault";
  session.state.world.flags = { vaultOpen: false };
  session.state.world.discoveredLoreIds = [];
  const worldMap = {
    locations: [{ id: "loc:vault", name: "Vault", aliases: [], npcIds: [] }],
    connections: [],
    flags: { vaultOpen: false },
  };
  const secret = {
    id: "secret:vault-mural",
    kind: "other",
    name: "The sealed vault mural",
    aliases: [],
    summary: "A hidden route is painted beneath the old mural.",
    body: "The passage opens behind a stone panel.",
    tags: ["vault-private-tag"],
    visibility: "discovery",
    metadata: {
      discoverAt: ["loc:vault"],
      requiredFlag: "vaultOpen",
      discoveryKeywords: ["vault-private-keyword"],
    },
    provenance: { sourceId: "test" },
  };
  const playerAction = "I inspect the mural.";
  const prompts = [];
  let opaqueHandle;
  let calls = 0;
  const result = await agent.runNarrator(
    makeInput({
      session,
      playerAction,
      worldMap,
      lore: [secret],
      effectContext: { worldMap, loreEntries: [secret], playerAction },
    }),
    {
      generateText: async (options) => {
        calls += 1;
        const prompt = JSON.parse(options.prompt);
        prompts.push({
          text: `${options.system}\n${options.prompt}`,
          value: prompt,
        });
        if (calls === 1) opaqueHandle = prompt.context.lore[0]?.id;
        await fakeStep(options);
        return {
          text: JSON.stringify({
            narrative: "The mural gives way.",
            effects:
              calls === 1
                ? [{ type: "DISCOVER_LORE", loreId: opaqueHandle }]
                : [
                    {
                      type: "SET_FLAG",
                      target: "vaultOpen",
                      value: true,
                    },
                    { type: "DISCOVER_LORE", loreId: opaqueHandle },
                  ],
          }),
        };
      },
    },
  );

  assert.equal(calls, 2);
  assert.equal(typeof opaqueHandle, "string");
  assert.ok(opaqueHandle.length > 0);
  assert.notEqual(opaqueHandle, secret.id);
  assert.deepEqual(
    result.response.effects.map(({ type }) => type),
    ["SET_FLAG", "DISCOVER_LORE"],
  );
  assert.equal(result.response.effects[1].loreId, secret.id);
  assert.equal(result.application.state.world.flags.vaultOpen, true);
  assert.deepEqual(result.application.state.world.discoveredLoreIds, [
    secret.id,
  ]);

  const hiddenValues = [
    secret.id,
    secret.name,
    secret.summary,
    secret.body,
    ...secret.tags,
    ...secret.metadata.discoveryKeywords,
  ];
  for (const { text, value } of prompts) {
    for (const hidden of hiddenValues) {
      assert.equal(text.includes(hidden), false, hidden);
      assert.equal(opaqueHandle.includes(hidden), false, hidden);
    }
    for (const key of Object.keys(secret.metadata)) {
      assert.equal(text.includes(`"${key}"`), false, key);
    }
    assert.deepEqual(value.context.lore, [
      { id: opaqueHandle, discoveryCandidate: true },
    ]);
  }
});

const proposalCandidate = {
  title: "Return the umbrella",
  description: null,
  grounds: ["I offer Aiko my umbrella."],
  stages: [
    {
      title: "Find Aiko",
      objectives: [
        {
          description: "Be with Aiko",
          condition: { kind: "npc_presence", npcName: "Aiko", present: true },
        },
      ],
    },
  ],
};

function proposalCalls(replies) {
  const calls = [];
  return {
    calls,
    generateText: async (options) => {
      calls.push(options);
      const reply = replies[calls.length - 1];
      if (!reply) throw new Error("Unexpected provider request");
      return { text: JSON.stringify(reply) };
    },
  };
}

test("a requested quest is written by a second call that sees only player-visible text", async () => {
  const { calls, generateText } = proposalCalls([
    {
      narrative: "Aiko hands over the umbrella.",
      effects: [],
      questProposal: "requested",
    },
    { questProposal: proposalCandidate },
  ]);
  const input = makeInput({
    questProposals: { existingTitles: ["Old quest"] },
  });
  const result = await agent.runNarrator(input, { generateText });

  assert.equal(calls.length, 2);
  assert.deepEqual(result.response.questProposal, proposalCandidate);
  const proposalPrompt = `${calls[1].system}\n${calls[1].prompt}`;
  assert.ok(proposalPrompt.includes("Aiko hands over the umbrella."));
  assert.ok(proposalPrompt.includes("Ren works at the cafe."));
  assert.ok(proposalPrompt.includes("Old quest"));
  for (const hidden of [
    "She knows the lighthouse secret.",
    "Ren entered the lighthouse last night.",
  ]) {
    assert.equal(proposalPrompt.includes(hidden), false, hidden);
  }
  assert.equal(calls[1].tools, undefined);
});

test("the quest proposal call names only NPCs the player has met or just saw", async () => {
  const { calls, generateText } = proposalCalls([
    {
      narrative: "Aiko waves as Mira steps in from the rain.",
      effects: [],
      questProposal: "requested",
    },
    { questProposal: proposalCandidate },
  ]);
  const input = makeInput({ questProposals: { existingTitles: [] } });
  const npc = (id, name) => ({
    id,
    name,
    description: `${name} profile.`,
    personality: [],
    goals: [],
    privateKnowledge: [],
    initialRelationships: {},
  });
  input.session.definitionSnapshot.npcs.push(
    npc("warden", "Warden Ashgrave"),
    npc("kei", "Kei"),
    npc("mira", "Mira"),
    // "Ai" occurs inside "Aiko" and "rain": a name must match as a whole word.
    npc("ai", "Ai"),
  );
  // Kei was met earlier and is now away; Warden has never been met.
  input.session.state.world.npcPresence = { kei: "absent" };
  await agent.runNarrator(input, { generateText });

  assert.equal(calls.length, 2);
  const names = JSON.parse(calls[1].prompt).names.npcs;
  assert.deepEqual([...names].sort(), ["Aiko", "Kei", "Mira"]);
  assert.equal(calls[1].prompt.includes("Warden Ashgrave"), false);
});

test("no second call without a request signal or when the server accepts no proposals", async () => {
  const reply = {
    narrative: "Aiko smiles.",
    effects: [],
    questProposal: null,
  };
  const plain = proposalCalls([reply]);
  const first = await agent.runNarrator(
    makeInput({ questProposals: { existingTitles: [] } }),
    { generateText: plain.generateText },
  );
  assert.equal(plain.calls.length, 1);
  assert.equal("questProposal" in first.response, false);

  const gated = proposalCalls([{ ...reply, questProposal: "requested" }]);
  const second = await agent.runNarrator(makeInput(), {
    generateText: gated.generateText,
  });
  assert.equal(gated.calls.length, 1);
  assert.equal("questProposal" in second.response, false);
});

test("an invalid proposal reply is repaired inside the shared four-request cap, then fails", async () => {
  const bad = { questProposal: { title: "No stages" } };
  const { calls, generateText } = proposalCalls([
    { narrative: "Aiko nods.", effects: [], questProposal: "requested" },
    bad,
    bad,
    bad,
    bad,
  ]);
  await assert.rejects(
    agent.runNarrator(makeInput({ questProposals: { existingTitles: [] } }), {
      generateText,
    }),
    /Respons AI|perbaikan/,
  );
  assert.ok(calls.length <= 4, String(calls.length));
  assert.equal(calls.length, 4);
});

test("runQuestProposal uses structured output on Gemini/OpenRouter, legacy on custom, and shares tokenBudget", async () => {
  const { calls: geminiCalls, generateText: geminiGen } = proposalCalls([
    {
      narrative: "Aiko nods.",
      effects: [],
      questProposal: "requested",
    },
    { questProposal: proposalCandidate },
  ]);
  let telemetry;
  await agent.runNarrator(
    makeInput({
      session: makeSession("gemini"),
      questProposals: { existingTitles: [] },
      onContext: (value) => {
        telemetry = value;
      },
    }),
    { generateText: geminiGen },
  );
  assert.ok(
    geminiCalls[1].output,
    "gemini questProposal should use Output.object",
  );
  const geminiOutcome = telemetry.trace.events.find(
    (event) => event.kind === "outcome",
  );
  assert.equal(geminiOutcome?.outputMode, "structured");
  assert.equal(
    telemetry.trace.events.filter((event) => event.kind === "outcome").length,
    1,
  );

  const customSession = makeSession("custom");
  const customCalls = [];
  const customTraces = [];
  const customRes = await agent.runNarrator(
    makeInput({
      session: customSession,
      providerBaseURL: "http://127.0.0.1:11434/v1",
      questProposals: { existingTitles: [] },
      onContext: (value) => {
        customTraces.push(value.trace);
      },
    }),
    {
      generateText: async (options) => {
        customCalls.push(options);
        if (customCalls.length === 1) {
          return {
            text: JSON.stringify({
              narrative: "Aiko waves.",
              effects: [],
              questProposal: "requested",
            }),
          };
        }
        if (customCalls.length === 2) {
          return { text: "{not-json" };
        }
        if (customCalls.length === 3) {
          return { text: JSON.stringify({ questProposal: { title: "Bad" } }) };
        }
        return { text: JSON.stringify({ questProposal: proposalCandidate }) };
      },
    },
  );
  assert.equal(customCalls.length, 4);
  assert.equal(customCalls[1].output, undefined);
  assert.deepEqual(customRes.response.questProposal, proposalCandidate);
  const customValidations = customTraces[0].events.filter(
    (event) => event.kind === "validation",
  );
  assert.deepEqual(
    customValidations.map((event) => event.classification),
    [null, "json_syntax_invalid", "response_schema_invalid", null],
  );

  const fallbackCalls = [];
  const fallbacks = [];
  const fallbackResult = await agent.runNarrator(
    makeInput({
      session: makeSession("openrouter"),
      questProposals: { existingTitles: [] },
      onFallback: (event) => fallbacks.push(event),
    }),
    {
      generateText: async (options) => {
        fallbackCalls.push(options);
        if (fallbackCalls.length === 1) {
          return {
            text: JSON.stringify({
              narrative: "Aiko beckons.",
              effects: [],
              questProposal: "requested",
            }),
          };
        }
        if (fallbackCalls.length === 2) {
          throw new APICallError({
            message: "response_format json_schema unsupported",
            url: "https://openrouter.ai/api/v1/chat/completions",
            requestBodyValues: {},
            statusCode: 400,
            responseHeaders: {},
            responseBody: '{"error":{"message":"json_schema unsupported"}}',
            isRetryable: false,
          });
        }
        return { text: JSON.stringify({ questProposal: proposalCandidate }) };
      },
    },
  );
  assert.equal(fallbackCalls.length, 3);
  assert.ok(fallbackCalls[1].output);
  assert.equal(fallbackCalls[2].output, undefined);
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0].outputMode, "legacy_fallback");
  assert.deepEqual(fallbackResult.response.questProposal, proposalCandidate);

  let skipProposalCalls = 0;
  const skippedProposal = await agent.runNarrator(
    makeInput({
      tokenBudget: 15,
      questProposals: { existingTitles: [] },
    }),
    {
      generateText: async (request) => {
        skipProposalCalls += 1;
        await request.onLanguageModelCallStart?.({ callId: "skip-1" });
        await request.onLanguageModelCallEnd?.({
          callId: "skip-1",
          usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
          finishReason: "stop",
          performance: {},
        });
        return {
          text: JSON.stringify({
            narrative: "Aiko whispers.",
            effects: [],
            questProposal: "requested",
          }),
        };
      },
    },
  );
  assert.equal(skipProposalCalls, 1);
  assert.equal("questProposal" in skippedProposal.response, false);

  let budgetCalls = 0;
  let budgetTelemetry;
  await assert.rejects(
    agent.runNarrator(
      makeInput({
        tokenBudget: 15,
        questProposals: { existingTitles: [] },
        onContext: (value) => {
          budgetTelemetry = value;
        },
      }),
      {
        generateText: async (request) => {
          budgetCalls += 1;
          const callId = `budget-${budgetCalls}`;
          await request.onLanguageModelCallStart?.({ callId });
          await request.onLanguageModelCallEnd?.({
            callId,
            usage: { inputTokens: 6, outputTokens: 4, totalTokens: 10 },
            finishReason: "stop",
            performance: {},
          });
          if (budgetCalls === 1) {
            return {
              text: JSON.stringify({
                narrative: "Aiko whispers.",
                effects: [],
                questProposal: "requested",
              }),
            };
          }
          return {
            text: JSON.stringify({ questProposal: { title: "Incomplete" } }),
          };
        },
      },
    ),
    (error) => error instanceof runtimeModule.NarratorTokenBudgetError,
  );
  assert.equal(budgetCalls, 2);
  const outcome = budgetTelemetry.trace.events.find(
    (event) => event.kind === "outcome",
  );
  assert.equal(outcome.classification, "token_budget_exceeded");
});
