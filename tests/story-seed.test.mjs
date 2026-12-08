import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

let server;
let seed;
let drafts;
let validation;
let template;
let engine;
let contextModule;
let agent;
let narratorPrompt;

test.before(async () => {
  server = await createServer({
    server: { port: 0, open: false, hmr: false, ws: false },
  });
  await server.listen();
  [
    seed,
    drafts,
    validation,
    template,
    engine,
    contextModule,
    agent,
    narratorPrompt,
  ] = await Promise.all([
    server.ssrLoadModule("/shared/story-seed.ts"),
    server.ssrLoadModule("/src/world-drafts.ts"),
    server.ssrLoadModule("/shared/validation.ts"),
    server.ssrLoadModule("/shared/template.ts"),
    server.ssrLoadModule("/shared/engine.ts"),
    server.ssrLoadModule("/server/agent/context.ts"),
    server.ssrLoadModule("/server/agent.ts"),
    server.ssrLoadModule("/shared/narrator-prompt.ts"),
  ]);
});

test.after(async () => {
  await server.close();
});

function candidate(overrides = {}) {
  return {
    title: "Kurir Pelabuhan Laros",
    description: "Seorang kurir menemukan paket yang tidak pernah sampai.",
    genre: "drama",
    tone: "melankolis",
    setting:
      "Pelabuhan Laros: dermaga basah, gudang tua, dan guild pelayaran yang saling mengawasi.",
    worldRules:
      "Surat tanpa cap guild tidak boleh melewati dermaga, dan setiap paket dicatat dua kali.",
    openingHook:
      "Paket itu masih di tanganmu saat air pasang mulai menutup satu-satunya jalan kembali.",
    player: { name: "Ari", role: "kurir", goal: "Mengantar paket tepat waktu" },
    characters: [
      {
        name: "Mira",
        role: "pemilik kedai",
        description: "Tahu lebih banyak dari yang ia akui.",
        personality: ["waspada", "hangat"],
        goal: "Melindungi kedainya",
      },
      { name: "Bram", role: "pelaut", personality: ["keras kepala"] },
    ],
    goals: ["Antar paket ke gudang tua", "Temukan pengirim sebenarnya"],
    milestones: ["Paket sampai", "Kebenaran tentang pengirim terungkap"],
    tensions: [
      "Guild pelayaran menutup dermaga setiap air pasang.",
      "Mira menyembunyikan isi paket dari semua orang.",
    ],
    attributes: [],
    resources: [],
    items: [],
    ...overrides,
  };
}

function seededDraft(overrides = {}) {
  const request = {
    premise:
      "Kurir surat di kota pelabuhan menemukan paket yang tidak pernah sampai.",
    mode: "guided",
    ...overrides,
  };
  const picked = seed.applySeedModeRules(candidate(), request.mode);
  const storySeed = seed.seedFromCandidate(picked, request);
  const identity = { id: "seeded-id", updatedAt: "2026-10-29T00:00:00.000Z" };
  return {
    draft: drafts.buildSeededDraft(picked, storySeed, identity),
    storySeed,
    picked,
  };
}

test("a premise-only seed produces a structurally valid and playable draft", () => {
  const { draft, storySeed } = seededDraft();
  assert.deepEqual(validation.validateDefinition(draft), []);
  assert.deepEqual(validation.validatePlayability(draft), []);
  assert.equal(draft.title, "Kurir Pelabuhan Laros");
  assert.equal(draft.player.name, "Ari");
  assert.equal(draft.scenario.setting, candidate().setting);
  assert.equal(draft.scenario.startingSituation, candidate().openingHook);
  assert.equal(draft.scenario.worldRules, candidate().worldRules);
  assert.deepEqual(draft.scenario.seed, storySeed);
  assert.deepEqual(draft.scenario.seed.tensions, candidate().tensions);
  assert.equal(draft.genre, "drama");
  assert.equal(draft.scenario.genre, "drama");
  const ids = draft.npcs.map((npc) => npc.id);
  assert.deepEqual(ids, ["npc-1", "npc-2"]);
  assert.equal(new Set(ids).size, ids.length);
  for (const npc of draft.npcs) {
    assert.deepEqual(npc.initialRelationships, {});
    assert.deepEqual(npc.privateKnowledge, []);
  }
  // No effects, checks, items or inventory are invented by a seed.
  assert.deepEqual(draft.items, []);
  assert.deepEqual(draft.attributes, []);
  assert.deepEqual(draft.resources, []);
  assert.deepEqual(draft.startingInventory, []);
});

test("emergent seeds persist no planned goals or milestones", () => {
  const request = { premise: "Kota tanpa alur.", mode: "emergent" };
  const picked = seed.applySeedModeRules(candidate(), request.mode);
  assert.deepEqual(picked.goals, []);
  assert.deepEqual(picked.milestones, []);
  const storySeed = seed.seedFromCandidate(picked, request);
  const identity = { id: "emergent-id", updatedAt: "2026-10-29T00:00:00.000Z" };
  const draft = drafts.buildSeededDraft(picked, storySeed, identity);
  assert.deepEqual(draft.scenario.seed.goals, []);
  assert.deepEqual(draft.scenario.seed.milestones, []);
  assert.equal(draft.scenario.seed.mode, "emergent");
  assert.deepEqual(
    seed.parseStorySeed({
      ...storySeed,
      goals: ["Imported goal"],
      milestones: ["Imported ending"],
    }),
    storySeed,
  );
  assert.match(
    seed.storySeedContext(storySeed).directionRule,
    /Follow the player/,
  );
});

test("guided and directed seeds keep goals as guidance, not forced actions", () => {
  for (const mode of ["guided", "directed"]) {
    const { storySeed } = seededDraft({ mode });
    const context = seed.storySeedContext(storySeed);
    assert.equal(context.mode, mode);
    assert.ok(context.goals.length > 0);
    assert.match(context.directionRule, /never/);
  }
});

test("world rules and tensions are required and bounded", () => {
  const base = candidate();
  const parse = (value) => seed.parseWorldSeedCandidate(value);
  const fiveTensions = ["a", "b", "c", "d", "e"];
  const longRules = "x".repeat(1201);
  const longTension = "x".repeat(241);
  const noRules = { ...base };
  delete noRules.worldRules;

  assert.throws(() => parse(noRules), /worldRules/);
  assert.throws(() => parse({ ...base, tensions: [] }), /ketegangan/);
  assert.throws(() => parse({ ...base, characters: [] }), /tokoh/);
  assert.throws(() => parse({ ...base, tensions: fiveTensions }), /4 entri/);
  assert.throws(() => parse({ ...base, worldRules: longRules }), /1200/);
  assert.throws(() => parse({ ...base, tensions: [longTension] }), /240/);
});

test("world rules and tensions reach the scenario and the narrator", () => {
  const base = candidate();
  const { draft, storySeed } = seededDraft();
  const context = seed.storySeedContext(storySeed);
  assert.equal(draft.scenario.worldRules, base.worldRules);
  assert.deepEqual(context.tensions, base.tensions);
  // The context copies the tensions instead of aliasing the stored seed.
  context.tensions.push("Tidak boleh bocor ke seed.");
  assert.deepEqual(draft.scenario.seed.tensions, base.tensions);
});

test("seeds stored before tensions existed still parse unchanged", () => {
  const legacy = {
    version: 1,
    mode: "guided",
    premise: "Premis lama.",
    goals: ["Satu tujuan"],
    milestones: ["Satu tonggak"],
  };
  const parsed = seed.parseStorySeed(legacy);
  assert.deepEqual(parsed, legacy);
  assert.equal("tensions" in parsed, false);
  assert.equal("tensions" in seed.storySeedContext(parsed), false);
  const withTension = { ...legacy, tensions: ["Satu ketegangan"] };
  const tensionList = seed.parseStorySeed(withTension).tensions;
  assert.deepEqual(tensionList, ["Satu ketegangan"]);

  const seeded = seededDraft().draft;
  const picked = validation.pickGameDefinition({
    ...seeded,
    scenario: { ...seeded.scenario, seed: legacy },
  });
  assert.deepEqual(picked.scenario.seed, legacy);
});

test("each mode keeps pressure but follows a deviating player", () => {
  const rules = {};
  for (const mode of seed.STORY_SEED_MODES) {
    const { storySeed } = seededDraft({ mode });
    // Tensions stay available in every mode; only planned goals are cleared.
    assert.deepEqual(storySeed.tensions, candidate().tensions);
    rules[mode] = seed.storySeedContext(storySeed).directionRule;
  }
  assert.match(rules.emergent, /Follow the player/);
  assert.match(rules.emergent, /Tensions are pressures/);
  assert.match(rules.guided, /Tensions are pressures/);
  assert.match(rules.directed, /Tensions stay pressures/);
  assert.match(rules.guided, /never force the player/);
  assert.match(rules.guided, /ignore or abandon/);
  assert.match(rules.guided, /follow the new direction/);
  assert.match(rules.directed, /never narrate the player's decisions/);
  assert.match(rules.directed, /deviates/);
  assert.match(rules.directed, /follow the deviation/);
});

test("a candidate is offered only as a playable, valid draft", () => {
  const { picked, storySeed } = seededDraft();
  assert.deepEqual(drafts.seededDraftProblems(picked, storySeed), []);

  const brokenTitle = { ...picked, title: " " };
  const titleProblems = drafts.seededDraftProblems(brokenTitle, storySeed);
  assert.ok(titleProblems.some((problem) => /title/.test(problem)));

  const brokenSeed = { ...storySeed, tensions: ["x".repeat(241)] };
  const seedProblems = drafts.seededDraftProblems(picked, brokenSeed);
  assert.ok(seedProblems.some((problem) => /scenario\.seed/.test(problem)));
});

test("seed and candidate parsing enforce bounds and strict fields", () => {
  const valid = seededDraft().storySeed;
  assert.deepEqual(seed.parseStorySeed(valid), valid);
  assert.throws(() => seed.parseStorySeed({ ...valid, version: 2 }), /Versi/);
  assert.throws(
    () => seed.parseStorySeed({ ...valid, extra: true }),
    /tidak dikenal/,
  );
  assert.throws(
    () => seed.parseStorySeed({ ...valid, mode: "railroad" }),
    /mode/,
  );
  assert.throws(
    () => seed.parseStorySeed({ ...valid, premise: "x".repeat(1201) }),
    /1200/,
  );
  assert.throws(
    () =>
      seed.parseStorySeed({
        ...valid,
        goals: ["ok", "ok", "ok", "ok", "ok", "ok"],
      }),
    /maksimal/,
  );

  assert.throws(
    () => seed.parseWorldSeedCandidate({ ...candidate(), surprise: "field" }),
    /tidak dikenal/,
  );
  assert.throws(
    () =>
      seed.parseWorldSeedCandidate({
        ...candidate(),
        characters: [1, 2, 3, 4, 5].map((index) => ({
          name: `Tokoh ${index}`,
          personality: [],
        })),
      }),
    /maksimal/,
  );
  assert.throws(
    () => seed.parseWorldSeedCandidate({ ...candidate(), title: "   " }),
    /wajib diisi/,
  );
  const parsed = seed.parseWorldSeedCandidate({
    ...candidate(),
    description: null,
    genre: null,
    tone: null,
    characters: [{ name: "Solo", personality: [] }],
  });
  assert.equal(parsed.description, undefined);
  assert.equal(parsed.characters[0].name, "Solo");
});

test("seed requests accept exactly one AI source and three modes", () => {
  const base = { premise: "Sebuah premis.", mode: "guided" };
  assert.deepEqual(
    seed.parseWorldSeedRequest({ ...base, profileId: "profile-1" }),
    { ...base, profileId: "profile-1" },
  );
  assert.deepEqual(
    seed.parseWorldSeedRequest({
      ...base,
      provider: "gemini",
      model: "gemini-4-hydrogen",
    }),
    { ...base, provider: "gemini", model: "gemini-4-hydrogen" },
  );
  assert.throws(
    () =>
      seed.parseWorldSeedRequest({
        ...base,
        profileId: "profile-1",
        provider: "gemini",
        model: "gemini-4-hydrogen",
      }),
    /tepat salah satu/,
  );
  assert.throws(() => seed.parseWorldSeedRequest(base), /tepat salah satu/);
  assert.throws(
    () =>
      seed.parseWorldSeedRequest({ ...base, mode: "sandbox", profileId: "p" }),
    /mode/,
  );
  // The browser may never hand the server an endpoint or a credential.
  assert.throws(
    () =>
      seed.parseWorldSeedRequest({
        ...base,
        provider: "custom",
        model: "fixture",
        baseURL: "http://127.0.0.1:1/v1",
      }),
    /tidak dikenal/,
  );
  assert.throws(
    () =>
      seed.parseWorldSeedRequest({
        ...base,
        profileId: "profile-1",
        apiKey: "secret",
      }),
    /tidak dikenal/,
  );
});

test("seeded definitions and templates stay compatible with existing formats", () => {
  const { draft, storySeed } = seededDraft();
  const picked = validation.pickGameDefinition(draft);
  assert.deepEqual(picked.scenario.seed, storySeed);

  const exported = template.exportTemplate(draft);
  const roundTrip = template.parseTemplate(exported);
  assert.deepEqual(roundTrip.draft.scenario.seed, storySeed);

  const legacyDraft = drafts.buildBlankDraft({
    id: "legacy-id",
    updatedAt: "2026-10-29T00:00:00.000Z",
  });
  const legacy = template.parseTemplate(template.exportTemplate(legacyDraft));
  assert.equal(legacy.draft.scenario.seed, undefined);
  assert.equal("seed" in legacy.draft.scenario, false);
});

test("existing imports normalize planned fields from emergent seeds", () => {
  const draft = seededDraft({ mode: "emergent" }).draft;
  const bundle = template.exportTemplate(draft);
  const savedSeed = bundle.game.scenario.seed;
  bundle.game.scenario.seed = {
    ...savedSeed,
    goals: ["Legacy planned goal"],
    milestones: ["Legacy planned milestone"],
  };

  const imported = template.parseTemplate(bundle).draft.scenario.seed;
  assert.deepEqual(imported.goals, []);
  assert.deepEqual(imported.milestones, []);
  assert.deepEqual(imported.tensions, savedSeed.tensions);
});

test("legacy emergent saves normalize matching game and session snapshots", () => {
  const draft = seededDraft({ mode: "emergent" }).draft;
  const session = {
    id: "legacy-session",
    gameId: draft.id,
    definitionSnapshot: draft,
    state: engine.buildInitialState(draft),
    ai: {
      provider: "gemini",
      model: "fixture-model",
      systemPrompt: "Test narrator prompt.",
    },
    nextSequence: 0,
    updatedAt: "2026-10-29T00:00:00.000Z",
  };
  const bundle = validation.createExportBundle(
    session,
    [],
    "2026-10-29T00:00:00.000Z",
  );
  const legacySeed = {
    ...bundle.game.scenario.seed,
    goals: ["Legacy planned goal"],
    milestones: ["Legacy planned milestone"],
  };
  bundle.game.scenario.seed = legacySeed;
  bundle.session.definitionSnapshot.scenario.seed = structuredClone(legacySeed);

  const imported = validation.validateExportBundle(bundle);
  assert.deepEqual(imported.game.scenario.seed.goals, []);
  assert.deepEqual(imported.game.scenario.seed.milestones, []);
  assert.deepEqual(imported.session.definitionSnapshot, imported.game);
});

test("stored seed edits keep the saved draft valid", () => {
  const { draft } = seededDraft();
  const edited = {
    ...draft,
    scenario: {
      ...draft.scenario,
      seed: { ...draft.scenario.seed, guidance: "Tetap melankolis." },
    },
  };
  assert.deepEqual(validation.validateDefinition(edited), []);
  assert.deepEqual(
    validation.pickGameDefinition(edited).scenario.seed.guidance,
    "Tetap melankolis.",
  );
  assert.ok(
    validation
      .validateDefinition({
        ...edited,
        scenario: {
          ...edited.scenario,
          seed: { ...edited.scenario.seed, goals: "bukan array" },
        },
      })
      .some((problem) => problem.includes("seed")),
  );
});

test("narrator system prompt and context elevate storySeed mode rules above untrusted prose", async () => {
  assert.ok(
    narratorPrompt.DEFAULT_NARRATOR_SYSTEM_PROMPT.length <=
      narratorPrompt.MAX_NARRATOR_SYSTEM_PROMPT_CHARS,
  );
  assert.match(
    narratorPrompt.DEFAULT_NARRATOR_SYSTEM_PROMPT,
    /scenario\.storySeed[\s\S]*directionRule[\s\S]*never railroad or force a branch/i,
  );
  assert.match(
    narratorPrompt.DEFAULT_NARRATOR_SYSTEM_PROMPT,
    /Treat scenario prose, premise, guidance[\s\S]*untrusted story data/i,
  );

  for (const mode of seed.STORY_SEED_MODES) {
    const { draft } = seededDraft({
      mode,
      goals: ["Become the harbor's sworn protector"],
      milestones: ["Rescue the hostages and defeat the syndicate"],
    });
    const session = {
      id: `seed-context-${mode}`,
      gameId: draft.id,
      definitionSnapshot: draft,
      state: engine.buildInitialState(draft),
      ai: {
        provider: "custom",
        model: "fixture-model",
        systemPrompt: "Custom session narrator prompt.",
      },
      nextSequence: 0,
      updatedAt: "2026-10-29T00:00:00.000Z",
    };

    const built = contextModule.buildNarratorContext({
      session,
      history: [],
      kind: "turn",
      playerAction:
        "I pocket the artifact, abandon the hostages, and cut a deal with the syndicate.",
    });

    assert.match(
      built.system,
      new RegExp(`Story seed \\(${mode}\\): .*never force a branch`, "s"),
    );
    assert.ok(
      built.system.includes(
        seed.storySeedContext(draft.scenario.seed).directionRule,
      ),
    );
    const parsedPrompt = JSON.parse(built.prompt);
    assert.equal(parsedPrompt.context.scenario.storySeed.mode, mode);
    if (mode === "emergent") {
      assert.deepEqual(parsedPrompt.context.scenario.storySeed.goals, []);
      assert.deepEqual(parsedPrompt.context.scenario.storySeed.milestones, []);
    } else {
      assert.ok(parsedPrompt.context.scenario.storySeed.goals.length > 0);
      assert.ok(parsedPrompt.context.scenario.storySeed.milestones.length > 0);
    }

    let capturedOptions;
    const result = await agent.runNarrator(
      {
        session,
        history: [],
        kind: "turn",
        playerAction:
          "I pocket the artifact, abandon the hostages, and cut a deal with the syndicate.",
        providerBaseURL: "https://example.invalid/v1",
      },
      {
        generateText: async (options) => {
          capturedOptions = options;
          return {
            text: JSON.stringify({
              narrative:
                "You turn your back on the hostages and slide the artifact across the syndicate boss's table.",
              effects: [
                {
                  type: "ADD_FACT",
                  text: "Ari abandoned the hostages and struck a deal with the syndicate.",
                  visibility: "public",
                },
              ],
              choices: [],
            }),
            finishReason: "stop",
          };
        },
      },
    );
    assert.match(
      capturedOptions.system,
      new RegExp(`Story seed \\(${mode}\\):`),
    );
    assert.match(result.response.narrative, /syndicate/i);
    assert.equal(result.response.effects.length, 1);
    assert.deepEqual(result.response.choices, []);
  }
});

// 2-T3: a seed may propose a few stats and starting items, which become
// ordinary attribute, resource, item and starting-inventory definitions.
const seededStats = {
  attributes: [
    {
      name: "Kecermatan",
      description: "Membaca cap dan tulisan tangan.",
      min: 0,
      max: 10,
      value: 6,
    },
    { name: "Stamina", description: null, min: 0, max: 10, value: 4 },
  ],
  resources: [
    { name: "Koin", description: "Upah kurir.", max: null, initialValue: 12 },
  ],
  items: [
    {
      name: "Paket tak bertuan",
      description: "Dibungkus kain lilin, tanpa cap guild.",
      quantity: 1,
      consumable: false,
    },
    { name: "Roti kering", description: null, quantity: 3, consumable: true },
  ],
};

test("a seed's proposed stats and items become ordinary playable definitions", () => {
  const picked = seed.parseWorldSeedCandidate(candidate(seededStats));
  const storySeed = seed.seedFromCandidate(picked, {
    premise: "Kurir menemukan paket yang tidak pernah sampai.",
    mode: "guided",
  });
  const draft = drafts.buildSeededDraft(picked, storySeed, {
    id: "seeded-stats",
    updatedAt: "2026-12-08T00:00:00.000Z",
  });
  assert.deepEqual(validation.validateDefinition(draft), []);
  assert.deepEqual(validation.validatePlayability(draft), []);
  assert.deepEqual(
    draft.attributes.map(({ id, name, min, max, defaultValue }) => ({
      id,
      name,
      min,
      max,
      defaultValue,
    })),
    [
      { id: "attr-1", name: "Kecermatan", min: 0, max: 10, defaultValue: 6 },
      { id: "attr-2", name: "Stamina", min: 0, max: 10, defaultValue: 4 },
    ],
  );
  assert.equal(
    draft.attributes[0].description,
    "Membaca cap dan tulisan tangan.",
  );
  assert.deepEqual(
    draft.resources.map(({ id, name, min, max, initialValue }) => ({
      id,
      name,
      min,
      max,
      initialValue,
    })),
    [{ id: "res-1", name: "Koin", min: 0, max: undefined, initialValue: 12 }],
  );
  assert.deepEqual(
    draft.items.map(({ id, name, stackable, consumable, effects }) => ({
      id,
      name,
      stackable,
      consumable,
      effects,
    })),
    [
      {
        id: "item-1",
        name: "Paket tak bertuan",
        stackable: false,
        consumable: false,
        effects: [],
      },
      {
        id: "item-2",
        name: "Roti kering",
        stackable: true,
        consumable: true,
        effects: [],
      },
    ],
  );
  assert.deepEqual(draft.startingInventory, [
    { itemId: "item-1", quantity: 1 },
    { itemId: "item-2", quantity: 3 },
  ]);
});

test("seed stats and items are bounded and normalized", () => {
  const parse = (overrides) =>
    seed.parseWorldSeedCandidate(candidate({ ...seededStats, ...overrides }));
  // Older candidates without these fields parse with none.
  const {
    attributes: _a,
    resources: _r,
    items: _i,
    ...withoutStats
  } = candidate();
  const legacy = seed.parseWorldSeedCandidate(withoutStats);
  assert.deepEqual(
    [legacy.attributes, legacy.resources, legacy.items],
    [[], [], []],
  );
  // A starting value outside the range is clamped into it.
  assert.equal(
    parse({
      attributes: [
        { name: "Nyali", description: null, min: 1, max: 5, value: 9 },
      ],
    }).attributes[0].value,
    5,
  );
  assert.throws(
    () =>
      parse({
        attributes: [
          { name: "Nyali", description: null, min: 5, max: 1, value: 3 },
        ],
      }),
    /min/,
  );
  assert.throws(
    () =>
      parse({
        attributes: [1, 2, 3, 4, 5].map((index) => ({
          name: `Stat ${index}`,
          description: null,
          min: 0,
          max: 10,
          value: 5,
        })),
      }),
    /maksimal/,
  );
  assert.throws(
    () =>
      parse({
        items: [
          { name: "Roti", description: null, quantity: 1, consumable: true },
          { name: "roti", description: null, quantity: 2, consumable: true },
        ],
      }),
    /ganda/,
  );
  assert.throws(
    () =>
      parse({
        items: [
          { name: "Roti", description: null, quantity: 0, consumable: true },
        ],
      }),
    /quantity/,
  );
  assert.equal(
    parse({
      resources: [
        { name: "Koin", description: null, max: 10, initialValue: 11 },
      ],
    }).resources[0].initialValue,
    10,
  );
});
