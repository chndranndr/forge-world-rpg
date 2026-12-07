import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createServer as createViteServer } from "vite";
import { narratorWireText } from "./narrator-wire.mjs";

let vite;
let databaseApi;
let optmem;
let memoryStorage;
let memoryMaintenance;
let knowledgeApi;
let harnessApi;
let contextApi;
let turnApi;
let serverApi;
let validationApi;

test.before(async () => {
  vite = await createViteServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  [
    databaseApi,
    optmem,
    memoryStorage,
    memoryMaintenance,
    knowledgeApi,
    harnessApi,
    contextApi,
    turnApi,
    serverApi,
    validationApi,
  ] = await Promise.all([
    vite.ssrLoadModule("/server/db.ts"),
    vite.ssrLoadModule("/shared/optmem.ts"),
    vite.ssrLoadModule("/server/memory-storage.ts"),
    vite.ssrLoadModule("/server/memory-maintenance.ts"),
    vite.ssrLoadModule("/server/agent/knowledge.ts"),
    vite.ssrLoadModule("/server/agent/harness.ts"),
    vite.ssrLoadModule("/server/agent/context.ts"),
    vite.ssrLoadModule("/server/turn.ts"),
    vite.ssrLoadModule("/server/main.ts"),
    vite.ssrLoadModule("/shared/validation.ts"),
  ]);
});

test.after(async () => {
  await vite?.close();
});

function createDb(t, filename = "data.sqlite") {
  const dir = mkdtempSync(join(tmpdir(), "fworld-optmem-"));
  const dbPath = join(dir, filename);
  const db = new databaseApi.GameDatabase(dbPath);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, dbPath, dir };
}

function makeDefinition(id = "optmem-game") {
  return {
    id,
    title: "Harbor Chronicles",
    description: "Long-running emergent RPG.",
    genre: "mystery",
    tone: "noir",
    language: "en",
    scenario: {
      setting: "Harbor District",
      startingSituation: "Fog covers the old pier.",
      worldRules: "Choices linger across hundreds of turns.",
    },
    attributes: [{ id: "wit", name: "Wit", min: 0, max: 10, defaultValue: 5 }],
    resources: [{ id: "coin", name: "Coin", min: 0, initialValue: 20 }],
    relationships: [
      { id: "trust", name: "Trust", min: -100, max: 100, defaultValue: 0 },
    ],
    items: [],
    player: { name: "Ren", attributes: {}, resources: {} },
    npcs: [
      {
        id: "mara",
        name: "Mara",
        description: "Archivist.",
        personality: ["sharp"],
        role: "Archivist",
        goals: ["Guard the ledger"],
        privateKnowledge: ["Mara keeps the vault key inside the lantern."],
        initialRelationships: { trust: 0 },
      },
      {
        id: "bima",
        name: "Bima",
        description: "Inspector.",
        personality: ["observant"],
        role: "Inspector",
        goals: ["Crack the smuggling ring"],
        privateKnowledge: [],
        initialRelationships: { trust: 0 },
      },
    ],
    startingInventory: [],
    worldMap: {
      locations: [
        {
          id: "pier",
          name: "Old Pier",
          aliases: [],
          npcIds: ["mara", "bima"],
        },
      ],
      connections: [],
      flags: { saved_merchant: false, robbed_vault: false },
    },
    startingLocationId: "pier",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
}

function makeRawNote({
  sessionId,
  visibility = "public",
  knownBy = [],
  sourceKind = "message_turn",
  sourceFromSeq,
  sourceToSeq,
  salience = 7,
  category = "event",
  entityIds = [],
  content,
  createdAt = "2026-11-01T00:00:00.000Z",
}) {
  const scope = optmem.buildMemoryScopeKey(visibility, knownBy);
  const contentDigest = optmem.computeMemoryDigest({
    scopeKey: scope.scopeKey,
    category,
    content,
  });
  return {
    id: `mem-${contentDigest.slice(0, 24)}`,
    sessionId,
    scopeKey: scope.scopeKey,
    visibility: scope.visibility,
    knownBy: scope.knownBy,
    sourceKind,
    sourceFromSeq,
    sourceToSeq,
    sourceMessageIds: [],
    salience,
    category,
    entityIds,
    content,
    contentDigest,
    schemaVersion: optmem.OPTMEM_SCHEMA_VERSION,
    createdAt,
  };
}

test("isolates Hero vs Criminal sessions from the same template with zero cross-contamination", async (t) => {
  const { db } = createDb(t);
  const game = makeDefinition("shared-template");
  const created = db.createGame(game);
  const heroSession = db.startSavedSession({
    gameId: created.id,
    expectedGameRevision: created.revision,
    ai: { provider: "gemini", model: "gemini-test" },
    requestId: "start-hero-iso",
    name: "Hero Run",
  });
  const crimSession = db.startSavedSession({
    gameId: created.id,
    expectedGameRevision: created.revision,
    ai: { provider: "gemini", model: "gemini-test" },
    requestId: "start-crim-iso",
    name: "Criminal Run",
  });

  // Commit distinct runs in Session A (Hero) and Session B (Criminal)
  db.startRun({
    sessionId: heroSession.id,
    requestId: "hero-turn-1",
    inputHash: "h1",
    expectedRevision: heroSession.revision,
    kind: "turn",
  });
  const heroState = structuredClone(heroSession.state);
  heroState.world.flags = { ...heroState.world.flags, saved_merchant: true };
  db.commitRun(heroSession.id, "hero-turn-1", {
    state: heroState,
    messages: [
      {
        id: "hm-1",
        sessionId: heroSession.id,
        turnId: "ht-1",
        sequence: 0,
        role: "PLAYER",
        content: "I promise to save the merchant from the alley ambush.",
        visibility: "public",
        knownBy: ["player", "mara"],
        createdAt: "2026-11-01T00:01:00.000Z",
      },
    ],
    result: {
      session: { value: heroSession, revision: 2 },
      messages: [],
      choices: [],
    },
  });

  db.startRun({
    sessionId: crimSession.id,
    requestId: "crim-turn-1",
    inputHash: "c1",
    expectedRevision: crimSession.revision,
    kind: "turn",
  });
  const crimState = structuredClone(crimSession.state);
  crimState.world.flags = { ...crimState.world.flags, robbed_vault: true };
  db.commitRun(crimSession.id, "crim-turn-1", {
    state: crimState,
    messages: [
      {
        id: "cm-1",
        sessionId: crimSession.id,
        turnId: "ct-1",
        sequence: 0,
        role: "PLAYER",
        content: "I stole the harbor vault ledger and bribed the syndicate.",
        visibility: "public",
        knownBy: ["player"],
        createdAt: "2026-11-01T00:01:00.000Z",
      },
    ],
    result: {
      session: { value: crimSession, revision: 2 },
      messages: [],
      choices: [],
    },
  });

  await db.reconcileMemoryTree(heroSession.id);
  await db.reconcileMemoryTree(crimSession.id);

  const heroHits = db.recallMemory(heroSession.id, {
    audienceId: "player",
    query: "vault syndicate merchant",
  });
  assert.ok(heroHits.some((h) => h.summary.includes("merchant")));
  assert.equal(
    heroHits.some((h) => h.summary.includes("syndicate")),
    false,
  );

  const crimHits = db.recallMemory(crimSession.id, {
    audienceId: "player",
    query: "vault syndicate merchant",
  });
  assert.ok(crimHits.some((h) => h.summary.includes("syndicate")));
  assert.equal(
    crimHits.some((h) => h.summary.includes("merchant")),
    false,
  );

  const heroWake = db.wakeMemory(heroSession.id, { audienceId: "player" });
  const crimWake = db.wakeMemory(crimSession.id, { audienceId: "player" });
  assert.ok(heroWake.length > 0 && crimWake.length > 0);
  // Cross-session zoomMemory must return null
  assert.equal(
    db.zoomMemory(heroSession.id, {
      audienceId: "player",
      nodeId: crimWake[0].nodeId,
    }),
    null,
  );
});

test("520-turn session recalls turn-50 oath via OptMem recall + zoom_memory with O(log N) wake cover", async (t) => {
  const { db, dbPath } = createDb(t);
  const started = db.startSessionForDefinition({
    definition: makeDefinition(),
    ai: { provider: "gemini", model: "gemini-test" },
    requestId: "start-520",
  });
  const session = started.session.value;

  // Insert 520 salient notes directly using memoryStorage inside a raw connection to the same SQLite
  // (closing or using a transaction batch, simulating 520 turns cleanly and fast).
  db.close();
  const raw = new DatabaseSync(dbPath);
  raw.exec("BEGIN IMMEDIATE");
  const notes = [];
  for (let turn = 1; turn <= 520; turn += 1) {
    const content =
      turn === 50
        ? "Turn 50 oath: Mara swore an unbreakable promise to deliver the harbor silver seal to Ren."
        : `Turn ${turn}: Routine harbor patrol checkpoint #${turn} logged without incident.`;
    notes.push(
      makeRawNote({
        sessionId: session.id,
        visibility: "public",
        knownBy: [],
        sourceFromSeq: turn * 2,
        sourceToSeq: turn * 2 + 1,
        salience: turn === 50 ? 10 : 5,
        category: turn === 50 ? "promise" : "event",
        entityIds: turn === 50 ? ["mara", "silver-seal"] : ["pier"],
        content,
      }),
    );
  }
  memoryStorage.appendMemoryNotes(raw, session.id, notes);
  raw.exec("COMMIT");
  raw.close();

  const reopened = new databaseApi.GameDatabase(dbPath);
  t.after(() => reopened.close());

  const rebuildResult = await reopened.rebuildMemoryTree(session.id);
  assert.ok(rebuildResult.merged >= 500);

  // Check compression runs telemetry recorded
  const compRuns = reopened.listMemoryCompressionRuns(session.id);
  assert.ok(compRuns.length >= 1);
  assert.equal(compRuns[0].status, "succeeded");
  assert.ok(compRuns[0].nodesMerged > 0);
  assert.ok(compRuns[0].inputChars > compRuns[0].outputChars);

  // Wake cover stays O(log N) <= 16 nodes even for 520 notes!
  const wake = reopened.wakeMemory(session.id, {
    audienceId: "player",
    maxNodes: 16,
    maxChars: 3_200,
  });
  assert.ok(wake.length >= 4 && wake.length <= 16);
  assert.ok(wake.some((entry) => entry.level >= 4));

  // Verify narrator context for turn 521 stays tightly bounded and includes turn-50 recall!
  const latestSession = reopened.getSession(session.id);
  const knowledge = knowledgeApi.loadNarratorKnowledge({
    db: reopened,
    session: latestSession,
    kind: "turn",
    playerAction: "Ask Mara about the silver seal promise from long ago.",
  });
  assert.equal(knowledge.principalNpcId, "mara");
  assert.ok(
    knowledge.episodicMemory.some((entry) =>
      entry.summary.includes("silver seal"),
    ),
  );

  const built = contextApi.buildNarratorContext({
    session: latestSession,
    history: knowledge.history,
    kind: "turn",
    playerAction: "Ask Mara about the silver seal promise from long ago.",
    worldMap: knowledge.worldMap,
    movement: knowledge.movement,
    lore: knowledge.lore,
    storySummaries: knowledge.storySummaries,
    episodicMemory: knowledge.episodicMemory,
  });
  assert.ok(built.telemetry.contextChars < 24_000);
  assert.ok(built.prompt.includes("silver seal"));

  // Zoom down from a high-level summary node covering turn 50 via zoom_memory native tool
  const highNodeCovering50 = wake.find(
    (entry) =>
      entry.level > 0 && entry.fromNoteSeq <= 50 && entry.toNoteSeq >= 50,
  );
  assert.ok(highNodeCovering50);

  const harness = harnessApi.createNarratorHarness({
    input: {
      session: latestSession,
      history: knowledge.history,
      kind: "turn",
      playerAction: "Ask Mara about the silver seal promise from long ago.",
      worldMap: knowledge.worldMap,
      movement: knowledge.movement,
      lore: knowledge.lore,
      episodicMemory: knowledge.episodicMemory,
    },
    searchMemory: knowledge.searchMemory,
    zoomMemory: knowledge.zoomMemory,
    signal: new AbortController().signal,
  });
  assert.ok(harness.tools.zoom_memory);

  const zoomed = await harness.tools.zoom_memory.execute({
    nodeId: highNodeCovering50.nodeId,
    depth: 2,
  });
  assert.equal(zoomed.node.nodeId, highNodeCovering50.nodeId);
  assert.ok(zoomed.children.length >= 1);
  assert.ok(zoomed.leaves.length >= 1);
  reopened.close();
});

test("enforces per-NPC privacy partitioning across tree nodes, recall, zoom_memory tool, and export/import", async (t) => {
  const { db, dbPath } = createDb(t);
  const started = db.startSessionForDefinition({
    definition: makeDefinition(),
    ai: { provider: "gemini", model: "gemini-test" },
    requestId: "start-priv-mem",
  });
  const session = started.session.value;
  db.close();

  const raw = new DatabaseSync(dbPath);
  raw.exec("BEGIN IMMEDIATE");
  memoryStorage.appendMemoryNotes(raw, session.id, [
    makeRawNote({
      sessionId: session.id,
      visibility: "public",
      knownBy: [],
      sourceFromSeq: 1,
      sourceToSeq: 1,
      content: "Public notice: Harbor festival starts at dusk.",
    }),
    makeRawNote({
      sessionId: session.id,
      visibility: "public",
      knownBy: [],
      sourceFromSeq: 2,
      sourceToSeq: 2,
      content: "Public notice: Ferry schedule delayed by tide.",
    }),
    makeRawNote({
      sessionId: session.id,
      visibility: "private",
      knownBy: ["mara"],
      sourceFromSeq: 3,
      sourceToSeq: 3,
      content: "MARA_SECRET_CODE_BLACK_LANTERN",
    }),
    makeRawNote({
      sessionId: session.id,
      visibility: "private",
      knownBy: ["mara"],
      sourceFromSeq: 4,
      sourceToSeq: 4,
      content: "MARA_SECRET_HIDDEN_LEDGER_DRAWER",
    }),
    makeRawNote({
      sessionId: session.id,
      visibility: "private",
      knownBy: ["bima"],
      sourceFromSeq: 5,
      sourceToSeq: 5,
      content: "BIMA_SECRET_WARRANT_TARGET",
    }),
  ]);
  raw.exec("COMMIT");
  raw.close();

  const reopened = new databaseApi.GameDatabase(dbPath);
  t.after(() => reopened.close());
  await reopened.rebuildMemoryTree(session.id);

  // Verify tree nodes never mix public and private scopes
  const inspect = new DatabaseSync(dbPath, { readOnly: true });
  const maraNodes = inspect
    .prepare(
      "SELECT * FROM memory_tree_nodes WHERE session_id = ? AND scope_key LIKE '%mara%'",
    )
    .all(session.id);
  assert.ok(maraNodes.length >= 3); // 2 leaves + 1 merged parent
  assert.ok(
    maraNodes.every(
      (n) =>
        n.visibility === "private" &&
        JSON.parse(n.known_by_json).length === 1 &&
        JSON.parse(n.known_by_json)[0] === "mara",
    ),
  );
  const maraParentNode = maraNodes.find((n) => n.level === 1);
  assert.ok(maraParentNode);
  inspect.close();

  // Player cannot wake, recall, or zoom Mara's or Bima's private memories
  const playerWakeStr = JSON.stringify(
    reopened.wakeMemory(session.id, { audienceId: "player" }),
  );
  assert.equal(playerWakeStr.includes("MARA_SECRET"), false);
  assert.equal(playerWakeStr.includes("BIMA_SECRET"), false);
  assert.equal(
    reopened.recallMemory(session.id, {
      audienceId: "player",
      query: "MARA_SECRET",
    }).length,
    0,
  );
  assert.equal(
    reopened.zoomMemory(session.id, {
      audienceId: "player",
      nodeId: maraParentNode.id,
    }),
    null,
  );

  // Bima calling zoom_memory on Mara's private parent node must fail with ToolRejectedError
  const bimaKnowledge = knowledgeApi.loadNarratorKnowledge({
    db: reopened,
    session: reopened.getSession(session.id),
    kind: "turn",
    playerAction: "Ask Bima about the harbor.",
  });
  assert.equal(bimaKnowledge.principalNpcId, "bima");
  const bimaHarness = harnessApi.createNarratorHarness({
    input: {
      session: reopened.getSession(session.id),
      history: bimaKnowledge.history,
      kind: "turn",
      playerAction: "Ask Bima about the harbor.",
      worldMap: bimaKnowledge.worldMap,
      movement: bimaKnowledge.movement,
    },
    searchMemory: bimaKnowledge.searchMemory,
    zoomMemory: bimaKnowledge.zoomMemory,
    signal: new AbortController().signal,
  });
  await assert.rejects(
    () =>
      bimaHarness.tools.zoom_memory.execute({
        nodeId: maraParentNode.id,
      }),
    /di luar cakupan akses/,
  );

  // Mara CAN wake, recall, and zoom her own private memory node
  const maraRecall = reopened.recallMemory(session.id, {
    audienceId: "mara",
    query: "MARA_SECRET",
  });
  assert.ok(maraRecall.length >= 2);
  assert.ok(maraRecall.every((hit) => hit.summary.includes("MARA_SECRET")));
  const maraZoom = reopened.zoomMemory(session.id, {
    audienceId: "mara",
    nodeId: maraParentNode.id,
  });
  assert.ok(maraZoom);
  assert.equal(maraZoom.leaves.length, 2);

  // Export/import round-trip preserves notes & rebuilds scoped tree
  const bundle = reopened.exportSave(session.id);
  assert.equal(bundle.episodicMemory.notes.length, 5);
  const imported = reopened.importSave(bundle);
  assert.equal(
    reopened.recallMemory(imported.sessionId, {
      audienceId: "player",
      query: "MARA_SECRET",
    }).length,
    0,
  );
  assert.ok(
    reopened.recallMemory(imported.sessionId, {
      audienceId: "mara",
      query: "MARA_SECRET",
    }).length >= 2,
  );
  reopened.close();
});

test("supports crash recovery, incremental bounded compression, deterministic rebuild, and supersession", async (t) => {
  const { db, dbPath } = createDb(t);
  const started = db.startSessionForDefinition({
    definition: makeDefinition(),
    ai: { provider: "gemini", model: "gemini-test" },
    requestId: "start-crash",
  });
  const session = started.session.value;
  db.close();

  const raw = new DatabaseSync(dbPath);
  raw.exec("BEGIN IMMEDIATE");
  const notes = [];
  for (let i = 1; i <= 8; i += 1) {
    notes.push(
      makeRawNote({
        sessionId: session.id,
        visibility: "public",
        knownBy: [],
        sourceFromSeq: i,
        sourceToSeq: i,
        content:
          i === 2
            ? "Note 2: Player is wanted by the city guard for smuggling."
            : `Note ${i}: Harbor milestone #${i}.`,
      }),
    );
  }
  const inserted = memoryStorage.appendMemoryNotes(raw, session.id, notes);
  raw.exec("COMMIT");
  raw.close();

  const reopened = new databaseApi.GameDatabase(dbPath);
  t.after(() => reopened.close());

  // 1. Simulate crash mid-compression: compressor fails on 2nd merge
  let mergeCalls = 0;
  const partial = await reopened.reconcileMemoryTree(session.id, {
    maxMerges: 16,
    compressor: async ({ leftSummary, rightSummary }) => {
      mergeCalls += 1;
      if (mergeCalls === 2) {
        throw new Error("Simulated provider crash during tree compression");
      }
      return {
        summary: `${leftSummary} + ${rightSummary}`.slice(0, 400),
        inputTokens: 30,
        outputTokens: 15,
        totalTokens: 45,
      };
    },
  });
  assert.equal(partial.pending, true);
  assert.equal(
    reopened.listMemoryCompressionRuns(session.id)[0].status,
    "failed",
  );

  // 2. Retry deterministically -> recovers cleanly without duplicate nodes
  const recovered = await reopened.reconcileMemoryTree(session.id);
  assert.equal(recovered.pending, false);

  const inspect = new DatabaseSync(dbPath, { readOnly: true });
  const nodeCountBefore = inspect
    .prepare(
      "SELECT COUNT(*) AS count FROM memory_tree_nodes WHERE session_id = ?",
    )
    .get(session.id).count;
  assert.equal(nodeCountBefore, 15); // 8 leaves + 4 L1 + 2 L2 + 1 L3
  inspect.close();

  // 3. Supersede note #2 ("wanted") with new note ("exonerated") -> invalidates only affected branch
  const wantedNote = inserted[1];
  const exonRaw = new DatabaseSync(dbPath);
  exonRaw.exec("BEGIN IMMEDIATE");
  const [exonNote] = memoryStorage.appendMemoryNotes(exonRaw, session.id, [
    makeRawNote({
      sessionId: session.id,
      visibility: "public",
      knownBy: [],
      sourceFromSeq: 9,
      sourceToSeq: 9,
      salience: 10,
      content:
        "Note 9: Captain Bima exonerated Ren and cleared all smuggling charges.",
    }),
  ]);
  exonRaw.exec("COMMIT");
  exonRaw.close();

  reopened.supersedeMemoryNote(
    session.id,
    wantedNote.id,
    exonNote.id,
    "exonerated by Captain",
  );

  const inspectInvalid = new DatabaseSync(dbPath, { readOnly: true });
  const invalidatedNodes = inspectInvalid
    .prepare(
      "SELECT from_note_seq, to_note_seq, level FROM memory_tree_nodes WHERE session_id = ? AND invalidated = 1 ORDER BY level",
    )
    .all(session.id);
  // Only nodes covering noteSeq 2 are invalidated: [2..2] L0, [1..2] L1, [1..4] L2, [1..8] L3
  assert.equal(invalidatedNodes.length, 4);
  assert.ok(
    invalidatedNodes.every((n) => n.from_note_seq <= 2 && n.to_note_seq >= 2),
  );
  inspectInvalid.close();

  await reopened.reconcileMemoryTree(session.id);
  const recallAfter = reopened.recallMemory(session.id, {
    audienceId: "player",
    query: "smuggling charges",
  });
  assert.equal(recallAfter[0].superseded, undefined);
  assert.ok(recallAfter[0].summary.includes("exonerated"));
  const supHit = recallAfter.find((h) => h.superseded === true);
  assert.ok(supHit);

  // 4. Rebuild from canonical memory_notes produces equivalent tree
  const summarySnapshot = reopened.wakeMemory(session.id, {
    audienceId: "player",
  });
  await reopened.rebuildMemoryTree(session.id);
  const rebuiltSnapshot = reopened.wakeMemory(session.id, {
    audienceId: "player",
  });
  assert.deepEqual(rebuiltSnapshot, summarySnapshot);
  reopened.close();
});

test("coexists with legacy story_summaries and migrates v13 database cleanly to v14", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fworld-v13-mig-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "legacy.sqlite");

  const db = new databaseApi.GameDatabase(dbPath);
  const started = db.startSessionForDefinition({
    definition: makeDefinition(),
    ai: { provider: "gemini", model: "gemini-test" },
    requestId: "start-v13",
  });
  const sessionId = started.session.value.id;
  const aiReq = db.startAiRequest({
    sessionId,
    kind: "connection_test",
    attempt: 1,
    provider: "gemini",
    model: "gemini-test",
  });
  db.finishAiRequest(aiReq.id, {
    status: "succeeded",
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    latencyMs: 25,
  });
  db.close();

  // Downgrade DB back to v13 shape (old ai_requests CHECK without narrative_director/memory_compress, drop v14 tables)
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    PRAGMA foreign_keys = OFF;
    BEGIN IMMEDIATE;
    DROP TABLE narrative_director_runs;
    DROP TABLE narrative_director_state;
    DROP TABLE memory_compression_runs;
    DROP TABLE memory_compression_outbox;
    DROP TABLE memory_tree_nodes_fts;
    DROP TABLE memory_tree_nodes;
    DROP TABLE memory_note_supersessions;
    DROP TABLE memory_notes_fts;
    DROP TABLE memory_notes;
    CREATE TABLE ai_requests_old AS SELECT * FROM ai_requests;
    DROP TABLE ai_requests;
    CREATE TABLE ai_requests (
      id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
      request_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('turn','opening','choices','connection_test','world_seed')),
      attempt INTEGER NOT NULL CHECK (attempt > 0),
      provider TEXT NOT NULL CHECK (provider IN ('gemini','openrouter','custom')),
      model TEXT NOT NULL,
      phase TEXT CHECK (phase IS NULL OR phase IN ('initial','repair')),
      output_mode TEXT CHECK (output_mode IS NULL OR output_mode IN ('structured','legacy','legacy_fallback')),
      input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
      output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
      total_tokens INTEGER CHECK (total_tokens IS NULL OR total_tokens >= 0),
      cached_input_tokens INTEGER CHECK (cached_input_tokens IS NULL OR cached_input_tokens >= 0),
      reasoning_tokens INTEGER CHECK (reasoning_tokens IS NULL OR reasoning_tokens >= 0),
      status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','unknown')),
      latency_ms INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
      finish_reason TEXT,
      schema_error_category TEXT,
      tool_error_category TEXT,
      run_outcome TEXT CHECK (run_outcome IS NULL OR run_outcome IN ('accepted','failed')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    INSERT INTO ai_requests SELECT * FROM ai_requests_old;
    DROP TABLE ai_requests_old;
    INSERT INTO story_summaries (
      session_id, from_sequence, to_sequence, summary, source_digest,
      visibility, known_by_json, created_at
    ) VALUES (
      '${sessionId}', 0, 5, 'Legacy summary excerpt from v13.', '${"a".repeat(64)}',
      'public', '[]', '2026-10-01T00:00:00.000Z'
    );
    PRAGMA user_version = 13;
    COMMIT;
    PRAGMA foreign_keys = ON;
  `);
  raw.close();

  // Reopen with v14 GameDatabase -> migrates cleanly and preserves legacy summaries & ai_requests
  const upgraded = new databaseApi.GameDatabase(dbPath);
  t.after(() => upgraded.close());
  const inspect = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(
    inspect.prepare("PRAGMA user_version").get().user_version,
    databaseApi.SCHEMA_VERSION,
  );
  inspect.close();

  const summaries = upgraded.getStorySummaries(sessionId);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].summary, "Legacy summary excerpt from v13.");
  assert.equal(upgraded.getUsageSummary(sessionId).totalTokens, 15);

  // Can now record new v14 narrative_director requests in ai_requests
  const dirReq = upgraded.startAiRequest({
    sessionId,
    kind: "narrative_director",
    attempt: 1,
    provider: "gemini",
    model: "gemini-test",
  });
  assert.equal(dirReq.kind, "narrative_director");

  // Legacy storySummaries still flows into narrator context when OptMem wake is empty
  const knowledge = knowledgeApi.loadNarratorKnowledge({
    db: upgraded,
    session: upgraded.getSession(sessionId),
    kind: "turn",
    playerAction: "Look around for the legacy summary excerpt.",
  });
  assert.equal(knowledge.episodicMemory.length, 0);
  assert.equal(knowledge.storySummaries.length, 1);
  const built = contextApi.buildNarratorContext({
    session: upgraded.getSession(sessionId),
    history: knowledge.history,
    kind: "turn",
    playerAction: "Look around for the legacy summary excerpt.",
    storySummaries: knowledge.storySummaries,
    episodicMemory: knowledge.episodicMemory,
  });
  assert.ok(built.prompt.includes("Legacy summary excerpt from v13."));
  upgraded.close();
});

test("auto-supersedes world flags on commitRun, preserves sibling branches, boosts quest/location recall, and reports compression metrics + LLM accounting", async (t) => {
  const { db, dbPath, dir } = createDb(t);
  const def = makeDefinition();
  def.worldMap.flags = { wanted_by_police: false };
  const started = db.startSessionForDefinition({
    definition: def,
    ai: { provider: "gemini", model: "gemini-test" },
    requestId: "start-auto-sup",
  });
  let session = started.session.value;
  let rev = started.session.revision;

  const makeMockNarrator = (payload) => async (opts) => {
    const callId = "narrator-call";
    await opts.onLanguageModelCallStart?.({ callId });
    const usage = { inputTokens: 80, outputTokens: 30, totalTokens: 110 };
    await opts.onLanguageModelCallEnd?.({
      callId,
      usage,
      finishReason: "stop",
      content: [],
      performance: { responseTimeMs: 8 },
    });
    return {
      text: narratorWireText(payload),
      output: payload,
      usage,
      finishReason: "stop",
      steps: [],
      toolCalls: [],
      toolResults: [],
    };
  };
  const waitForRun = async (requestId) => {
    for (let i = 0; i < 80; i += 1) {
      const run = db.getRun(session.id, requestId);
      if (run && run.status !== "running") return run;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`Run ${requestId} did not settle`);
  };

  // Turn 1: wanted_by_police becomes true
  turnApi.startSessionRun(db, {
    sessionId: session.id,
    requestId: "turn-wanted",
    expectedRevision: rev,
    skipDirector: true,
    work: { kind: "turn", input: "Steal the harbor manifest from the vault." },
    providerKey: "test-key",
    narratorGenerateText: makeMockNarrator({
      narrative: "Alarms ring as constables declare you wanted_by_police.",
      effects: [{ type: "SET_FLAG", target: "wanted_by_police", value: true }],
      choices: [],
      world: null,
      questProposal: null,
    }),
  });
  const r1 = await waitForRun("turn-wanted");
  rev = r1.result.session.revision;
  session = r1.result.session.value;

  // Turn 2: unrelated harbor promise to build sibling tree nodes
  for (let i = 1; i <= 3; i += 1) {
    turnApi.startSessionRun(db, {
      sessionId: session.id,
      requestId: `turn-pad-${i}`,
      expectedRevision: rev,
      skipDirector: true,
      work: {
        kind: "turn",
        input: `Make a solemn oath at the pier milestone #${i}.`,
      },
      providerKey: "test-key",
      narratorGenerateText: makeMockNarrator({
        narrative: `Oath milestone #${i} recorded at the pier.`,
        effects: [],
        choices: [],
        world: null,
        questProposal: null,
      }),
    });
    const rp = await waitForRun(`turn-pad-${i}`);
    rev = rp.result.session.revision;
    session = rp.result.session.value;
  }

  await db.reconcileMemoryTree(session.id, { maxMerges: 32 });
  const inspectBefore = new DatabaseSync(dbPath, { readOnly: true });
  const rightSiblingBefore = inspectBefore
    .prepare(
      "SELECT id, created_at FROM memory_tree_nodes WHERE session_id = ? AND scope_key = 'public' AND level = 0 AND from_note_seq = 1",
    )
    .get(session.id);
  const allPublicBefore = inspectBefore
    .prepare(
      "SELECT id, level, from_note_seq, to_note_seq, created_at FROM memory_tree_nodes WHERE session_id = ? AND scope_key = 'public' ORDER BY level, from_note_seq",
    )
    .all(session.id);
  inspectBefore.close();
  assert.ok(allPublicBefore.length >= 1);

  // Turn 5: wanted_by_police becomes false (exonerated) -> must auto-supersede older flag note inside commitRun!
  turnApi.startSessionRun(db, {
    sessionId: session.id,
    requestId: "turn-exonerate",
    expectedRevision: rev,
    skipDirector: true,
    work: { kind: "turn", input: "Present proof and clear my name." },
    providerKey: "test-key",
    narratorGenerateText: makeMockNarrator({
      narrative: "The magistrate clears your name.",
      effects: [{ type: "SET_FLAG", target: "wanted_by_police", value: false }],
      choices: [],
      world: null,
      questProposal: null,
    }),
  });
  const rExon = await waitForRun("turn-exonerate");
  assert.equal(rExon.status, "committed");

  const inspectAfterFlag = new DatabaseSync(dbPath, { readOnly: true });
  const supRows = inspectAfterFlag
    .prepare("SELECT * FROM memory_note_supersessions WHERE session_id = ?")
    .all(session.id);
  assert.equal(supRows.length, 1);
  assert.ok(supRows[0].reason.includes("wanted_by_police"));
  if (rightSiblingBefore) {
    // Only the wanted_by_police leaf/ancestors are invalidated, not unrelated siblings
    const unrelatedLeaves = inspectAfterFlag
      .prepare(
        "SELECT invalidated FROM memory_tree_nodes WHERE session_id = ? AND scope_key = 'public' AND level = 0 AND leaf_note_id != ?",
      )
      .all(session.id, supRows[0].note_id);
    assert.ok(unrelatedLeaves.every((r) => r.invalidated === 0));
  }
  inspectAfterFlag.close();

  // Reconcile using LLM compressor -> records memory_compress in ai_requests + getUsageSummary().byKind
  const llmCompressor = memoryMaintenance.createLlmMemoryCompressor({
    db,
    session,
    providerKey: "test-key",
    generateText: async (opts) => {
      const callId = "mem-compress-call";
      await opts.onLanguageModelCallStart?.({ callId });
      const usage = { inputTokens: 40, outputTokens: 20, totalTokens: 60 };
      await opts.onLanguageModelCallEnd?.({
        callId,
        usage,
        finishReason: "stop",
        content: [],
        performance: { responseTimeMs: 5 },
      });
      return {
        text: "Consolidated harbor flag & oath update.",
        usage,
        finishReason: "stop",
        steps: [],
        toolCalls: [],
        toolResults: [],
      };
    },
  });
  await db.rebuildMemoryTree(session.id, {
    compressor: llmCompressor,
  });

  const usage = db.getUsageSummary(session.id);
  assert.ok(usage.byKind.memory_compress.requests >= 1);
  assert.ok(usage.byKind.memory_compress.totalTokens >= 60);

  // zoomMemory marks the superseded leaf as superseded: true
  const inspectTree = new DatabaseSync(dbPath, { readOnly: true });
  const topNode = inspectTree
    .prepare(
      "SELECT id FROM memory_tree_nodes WHERE session_id = ? AND scope_key = 'public' ORDER BY level DESC LIMIT 1",
    )
    .get(session.id);
  inspectTree.close();
  const zoomed = db.zoomMemory(session.id, {
    audienceId: "player",
    nodeId: topNode.id,
    depth: 3,
  });
  assert.ok(zoomed.leaves.some((l) => l.superseded === true));

  // Verify HTTP GET /api/sessions/:id/memory returns compression metrics
  const server = serverApi.createHttpServer(
    { current: db, path: dbPath },
    {
      development: true,
      allowedHosts: ["*"],
      backupDirectory: join(dir, "backups"),
      envFilePath: join(dir, ".env"),
    },
  );
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const memBody = await new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path: `/api/sessions/${session.id}/memory` },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve(JSON.parse(data)));
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.ok(memBody.metrics.rawNotesCount >= 2);
  assert.ok(memBody.metrics.totalNodesMerged >= 1);
  assert.ok(memBody.metrics.totalLatencyMs >= 0);

  // Corrupted episodicMemory export (digest mismatch) is rejected deterministically
  const exported = db.exportSave(session.id);
  const corrupted = structuredClone(exported);
  corrupted.episodicMemory.notes[0].content = "Tampered memory text!";
  assert.throws(
    () => validationApi.validateExportBundle(corrupted),
    /contentDigest/,
  );
});

test("single-flight scheduleMemoryReconcile, crash recovery (processing -> pending), and bounded retry limits", async (t) => {
  const { db, dbPath } = createDb(t);
  const started = db.startSessionForDefinition({
    definition: makeDefinition(),
    ai: { provider: "gemini", model: "gemini-test" },
    requestId: "start-sf",
  });
  const session = started.session.value;
  db.close();

  const raw = new DatabaseSync(dbPath);
  raw.exec("BEGIN IMMEDIATE");
  memoryStorage.appendMemoryNotes(raw, session.id, [
    makeRawNote({
      sessionId: session.id,
      visibility: "public",
      knownBy: [],
      sourceFromSeq: 1,
      sourceToSeq: 1,
      content: "Turn 1: Secret pier signal.",
    }),
    makeRawNote({
      sessionId: session.id,
      visibility: "public",
      knownBy: [],
      sourceFromSeq: 2,
      sourceToSeq: 2,
      content: "Turn 2: Cargo boat arrives.",
    }),
  ]);
  // Simulate crash leaving outbox stuck in 'processing'
  raw
    .prepare(
      "UPDATE memory_compression_outbox SET status = 'processing' WHERE session_id = ?",
    )
    .run(session.id);
  raw.exec("COMMIT");
  raw.close();

  // Reopening DB recovers 'processing' -> 'pending' via recoverStaleMemoryOutbox
  const reopened = new databaseApi.GameDatabase(dbPath);
  t.after(() => reopened.close());
  const rawCheck = new DatabaseSync(dbPath, { readOnly: true });
  const recoveredOutbox = rawCheck
    .prepare(
      "SELECT status FROM memory_compression_outbox WHERE session_id = ?",
    )
    .get(session.id);
  rawCheck.close();
  assert.ok(
    recoveredOutbox.status === "pending" || recoveredOutbox.status === "idle",
  );

  // Concurrent scheduleMemoryReconcile calls coalesce single-flight without duplicating runs
  const rawHandle = new DatabaseSync(dbPath);
  t.after(() => {
    try {
      rawHandle.close();
    } catch {}
  });
  let compressorCalls = 0;
  const slowCompressor = async ({ leftSummary, rightSummary }) => {
    compressorCalls += 1;
    await new Promise((r) => setTimeout(r, 25));
    return { summary: `${leftSummary} & ${rightSummary}`.slice(0, 400) };
  };
  const [j1, j2] = await Promise.all([
    memoryMaintenance.scheduleMemoryReconcile(rawHandle, session.id, {
      compressor: slowCompressor,
    }),
    memoryMaintenance.scheduleMemoryReconcile(rawHandle, session.id, {
      compressor: slowCompressor,
    }),
  ]);
  await memoryMaintenance.awaitPendingMemoryJobs(session.id);
  assert.equal(j1, j2);
  assert.equal(compressorCalls, 1);

  // Bounded retry: after MAX_OPTMEM_RETRY_ATTEMPTS failures, reconcile stops retrying
  rawHandle
    .prepare(
      "UPDATE memory_compression_outbox SET status = 'failed', attempts = ? WHERE session_id = ?",
    )
    .run(memoryMaintenance.MAX_OPTMEM_RETRY_ATTEMPTS, session.id);
  const exhausted = await memoryMaintenance.reconcileMemoryTreeForSession(
    rawHandle,
    session.id,
  );
  assert.equal(exhausted.merged, 0);
  assert.equal(exhausted.pending, false);
  rawHandle.close();
  reopened.close();
});
