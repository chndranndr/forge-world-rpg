import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

// Phase 6 criteria 6.4 (selective context) and 6.11 (context size does not
// grow linearly with history, lore, or quest/flag volume). Everything runs
// offline against buildNarratorContext; no provider is involved.

let server;
let contextModule;
test.before(async () => {
  server = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  contextModule = await server.ssrLoadModule("/server/agent/context.ts");
});

test.after(async () => {
  await server?.close();
});

const ACTION = "I offer Aiko my umbrella.";
const POLICY = () => contextModule.DEFAULT_CONTEXT_POLICY;
const pad = (n, width = 4) => String(n).padStart(width, "0");

function npc(id, name, description) {
  return {
    id,
    name,
    description,
    personality: ["quiet"],
    goals: ["wander"],
    privateKnowledge: [],
    initialRelationships: { trust: 0 },
  };
}

/**
 * A session with `counts.npcs` inactive NPCs (never met: not in activeCharacters
 * and no npcPresence entry), `counts.flags` world flags and `counts.facts`
 * public facts that share no term with ACTION. Aiko is the only active NPC.
 * `requiredFlag`/`requiredFact` are appended last, after the large catalogs.
 */
function makeSession({
  npcs = 0,
  flags = 0,
  facts = 0,
  requiredFlag,
  requiredFact,
} = {}) {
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
      npc("aiko", "Aiko", "A photographer."),
      ...Array.from({ length: npcs }, (_, i) =>
        npc(
          `npc-${pad(i)}`,
          `Zyxwv Stranger ${pad(i)}`,
          `UNIQUE-NPC-DESC-${pad(i)} lives far from the cafe.`,
        ),
      ),
    ],
    startingInventory: [],
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
  const worldFlags = Object.fromEntries([
    ...Array.from({ length: flags }, (_, i) => [`flag-${pad(i)}`, i % 2 === 0]),
    ...(requiredFlag === undefined ? [] : [[requiredFlag, true]]),
  ]);
  const publicFacts = [
    {
      id: "public-relevant",
      text: "Aiko once borrowed an umbrella.",
      visibility: "public",
      knownBy: [],
      createdAt: "2026-10-01T00:00:00.000Z",
      source: "story",
    },
    ...Array.from({ length: facts }, (_, i) => ({
      id: `fact-${pad(i)}`,
      text: `UNRELATED-FACT-${pad(i)} harbor tide table entry.`,
      visibility: "public",
      knownBy: [],
      createdAt: "2026-10-01T00:00:00.000Z",
      source: "story",
    })),
    ...(requiredFact === undefined
      ? []
      : [
          {
            id: requiredFact.id,
            text: requiredFact.text,
            visibility: "public",
            knownBy: [],
            createdAt: "2026-10-01T00:00:00.000Z",
            source: "story",
          },
        ]),
  ];
  return {
    id: "session-1",
    gameId: definitionSnapshot.id,
    definitionSnapshot,
    state: {
      attributes: { charm: 5 },
      resources: { yen: 100 },
      inventory: [{ itemId: "umbrella", quantity: 1 }],
      relationships: [{ npcId: "aiko", values: { trust: 3 } }],
      facts: publicFacts,
      world: {
        location: "Cafe Nami",
        time: "19:45",
        scene: "Aiko waits by the window.",
        activeCharacters: ["player", "aiko"],
        flags: worldFlags,
      },
    },
    ai: { provider: "gemini", model: "gemini-4-hydrogen" },
    nextSequence: 0,
    updatedAt: "2026-10-01T00:00:00.000Z",
  };
}

function makeLore(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `lore:entry-${pad(i)}`,
    kind: "location",
    name: `Lore name ${pad(i)}`,
    aliases: [],
    summary: `Summary of entry ${pad(i)}.`,
    body: `UNRELATED-LORE-BODY-${pad(i)} ${"harbor ".repeat(40)}`,
    tags: ["harbor"],
    visibility: "public",
    metadata: {},
    provenance: { sourceId: "test" },
  }));
}

function makeHistory(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `m-${pad(i)}`,
    sessionId: "session-1",
    turnId: `t-${pad(i)}`,
    sequence: i,
    role: i % 2 === 0 ? "PLAYER" : "NARRATOR",
    // Fixed width so every window of recent messages has the same size.
    content: `Turn ${pad(i, 5)}: ${"The rain keeps falling on the cafe. ".repeat(4)}`,
    visibility: "public",
    knownBy: [],
    createdAt: "2026-10-01T00:00:00.000Z",
  }));
}

function makeSummaries(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `s-${pad(i)}`,
    sessionId: "session-1",
    fromSequence: i * 10,
    toSequence: i * 10 + 9,
    summary: `Summary block ${pad(i)}: the cafe stayed quiet.`,
    visibility: "public",
    knownBy: [],
    createdAt: "2026-10-01T00:00:00.000Z",
  }));
}

function build(input) {
  return contextModule.buildNarratorContext({
    kind: "turn",
    playerAction: ACTION,
    history: [],
    ...input,
  });
}

function countMarker(text, marker) {
  return text.split(marker).length - 1;
}

test("large inactive catalogs stay out of the narrator context", () => {
  const small = build({
    session: makeSession({ npcs: 2, flags: 3, facts: 3 }),
    lore: makeLore(3),
  });
  const large = build({
    session: makeSession({ npcs: 200, flags: 500, facts: 300 }),
    lore: makeLore(500),
  });
  const parsed = JSON.parse(large.prompt);

  // 200 never-met NPCs: neither their names nor descriptions appear.
  assert.equal(large.prompt.includes("Zyxwv Stranger"), false);
  assert.equal(large.prompt.includes("UNIQUE-NPC-DESC-"), false);
  assert.equal(large.prompt.includes("npc-0199"), false);
  assert.deepEqual(parsed.context.state.world.activeCharacters, [
    "player",
    "aiko",
  ]);
  assert.deepEqual(
    parsed.context.activeNpcs.map(({ id }) => id),
    ["aiko"],
  );
  assert.equal(parsed.context.knownNpcIdentities, undefined);

  // 500 lore entries: only a budgeted head is sent, never the whole catalog.
  const loreSent = countMarker(large.prompt, "UNRELATED-LORE-BODY-");
  assert.ok(loreSent > 0 && loreSent <= 24, `lore entries sent: ${loreSent}`);
  assert.equal(large.prompt.includes("UNRELATED-LORE-BODY-0499"), false);
  assert.equal(large.prompt.includes("UNRELATED-LORE-BODY-0100"), false);
  assert.ok(
    large.telemetry.sections.lore.chars <= POLICY().sectionChars.lore,
    "lore section stays within its character budget",
  );
  assert.ok(large.telemetry.sections.lore.omitted > 0);

  // 300 unrelated public facts: none match the action, so none are sent,
  // while the one relevant fact still is.
  assert.equal(large.prompt.includes("UNRELATED-FACT-"), false);
  assert.ok(large.prompt.includes("Aiko once borrowed an umbrella."));

  // 500 world flags: at most the policy limit is sent.
  const flagCount = Object.keys(parsed.context.state.world.flags).length;
  assert.ok(flagCount <= POLICY().maxWorldFlags, `flags sent: ${flagCount}`);
  assert.ok(large.telemetry.omissions.includes("limit.worldFlags"));
  assert.equal(large.prompt.includes("flag-0499"), false);

  // Size bound. Fixed cost (system prompt plus response contract) dominates, and
  // the large session adds only budget-capped optional sections: up to 64
  // flags and ~2.6k chars of lore on top of the small session. Measured: small
  // 17993 chars vs large 19931 (1.11x); 1.5x leaves headroom for harmless wording
  // changes while a catalog leak (hundreds of NPCs/flags/facts, tens of
  // thousands of chars) would exceed it many times over.
  assert.ok(
    large.telemetry.contextChars <= small.telemetry.contextChars * 1.5,
    `large ${large.telemetry.contextChars} vs small ${small.telemetry.contextChars}`,
  );
});

test("context size stays flat as history, lore, facts and flags grow", () => {
  const sizes = {};
  for (const turns of [50, 500, 2000]) {
    const context = build({
      session: makeSession({ npcs: turns / 10, flags: turns, facts: turns }),
      history: makeHistory(turns),
      lore: makeLore(turns),
      storySummaries: makeSummaries(turns / 5),
    });
    const parsed = JSON.parse(context.prompt);
    assert.ok(
      parsed.recentMessages.length > 0 &&
        parsed.recentMessages.length <= POLICY().maxRecentMessages,
      `recentMessages at ${turns} turns: ${parsed.recentMessages.length}`,
    );
    // The window is the newest turns, not the oldest.
    assert.ok(
      parsed.recentMessages
        .at(-1)
        .content.startsWith(`Turn ${pad(turns - 1, 5)}`),
    );
    assert.equal(context.prompt.includes("Turn 00000"), false);
    sizes[turns] = context.telemetry.contextChars;
  }

  // 50 -> 500 -> 2000 turns (40x growth) may change the prompt only by a few
  // chars (for example wider message numbers). Measured: 24165 / 24596 /
  // 24596 chars (1.02x), so a 1.1x ceiling is tight enough to catch any linear growth while
  // tolerating small formatting drift.
  assert.ok(
    sizes[500] <= sizes[50] * 1.1,
    `500 turns ${sizes[500]} vs 50 turns ${sizes[50]}`,
  );
  assert.ok(
    sizes[2000] <= sizes[50] * 1.1,
    `2000 turns ${sizes[2000]} vs 50 turns ${sizes[50]}`,
  );
});

test("required flags and facts survive 2000-turn history and large catalogs", () => {
  const requiredFlag = "quest-flag-final";
  const requiredFact = {
    id: "quest-fact-final",
    text: "REQUIRED-FACT-MARKER the lantern was returned.",
  };
  const session = makeSession({
    npcs: 200,
    flags: 500,
    facts: 2000,
    requiredFlag,
    requiredFact,
  });
  const base = {
    session,
    history: makeHistory(2000),
    lore: makeLore(500),
    storySummaries: makeSummaries(400),
  };

  const without = build(base);
  assert.equal(without.prompt.includes(requiredFlag), false);
  assert.equal(without.prompt.includes("REQUIRED-FACT-MARKER"), false);

  const withRequired = build({
    ...base,
    requiredFlagIds: [requiredFlag],
    requiredFactIds: [requiredFact.id],
  });
  const parsed = JSON.parse(withRequired.prompt);
  const flags = parsed.context.state.world.flags;
  assert.equal(flags[requiredFlag], true);
  assert.ok(Object.keys(flags).length <= POLICY().maxWorldFlags);
  assert.ok(
    parsed.context.state.facts.public.some(
      ({ id, text }) => id === requiredFact.id && text === requiredFact.text,
    ),
  );
  assert.ok(
    parsed.recentMessages.length <= POLICY().maxRecentMessages,
    "history stays within policy",
  );
  // Requiring items costs a few chars, not a catalog.
  assert.ok(
    withRequired.telemetry.contextChars <= without.telemetry.contextChars + 500,
    `required ${withRequired.telemetry.contextChars} vs optional ${without.telemetry.contextChars}`,
  );
});

test("required context is bounded only by policy and never silently trimmed", () => {
  const requiredFlag = "quest-flag-final";
  const session = makeSession({ flags: 10, requiredFlag });
  assert.throws(
    () =>
      build({
        session,
        requiredFlagIds: [requiredFlag],
        contextPolicy: { ...POLICY(), maxContextChars: 1_000 },
      }),
    (error) => error instanceof contextModule.NarratorContextError,
  );
});

test("snapshot-based sizing preserves scoped selection, ordering and budget decisions", () => {
  const session = makeSession({ npcs: 32, facts: 16, flags: 80 });
  const options = {
    session,
    history: makeHistory(300),
    lore: makeLore(24),
    storySummaries: makeSummaries(16),
  };
  const estimate = (chars) => ({
    approximateTokens: Math.ceil((chars * 7) / 19),
    method: "fixture-ratio",
  });
  const full = build({ ...options, estimateTokens: estimate });
  const maxContextTokens = full.telemetry.approximateTokens - 128;
  let reads = 0;
  const limited = {
    ...options,
    contextPolicy: { ...POLICY(), maxContextTokens },
  };
  const expected = build({ ...limited, estimateTokens: estimate });
  const actual = build({
    ...limited,
    createTokenEstimator(provider, model) {
      reads++;
      assert.equal(provider, session.ai.provider);
      assert.equal(model, session.ai.model);
      return estimate;
    },
  });
  assert.equal(reads, 1);
  assert.notEqual(expected.prompt, full.prompt);
  assert.ok(actual.telemetry.approximateTokens <= maxContextTokens);
  assert.deepEqual(actual, expected);
});
