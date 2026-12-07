import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer as createViteServer } from "vite";

// Phase 7 criterion 7.8: the quest journal and story recap served over HTTP
// must match committed server state across reload, duplicate requests,
// backup restore, and scenario edits applied to a different session.

let vite;
let serverApi;
let databaseApi;

test.before(async () => {
  vite = await createViteServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  [serverApi, databaseApi] = await Promise.all([
    vite.ssrLoadModule("/server/main.ts"),
    vite.ssrLoadModule("/server/db.ts"),
  ]);
});

test.after(async () => {
  await vite?.close();
});

async function openApi(t) {
  const directory = mkdtempSync(join(tmpdir(), "fworld-journal-api-"));
  const databasePath = join(directory, "data.sqlite");
  const ref = {
    current: new databaseApi.GameDatabase(databasePath),
    path: databasePath,
  };
  const server = serverApi.createHttpServer(ref, {
    development: true,
    allowedHosts: ["*"],
    backupDirectory: join(directory, "backups"),
    envFilePath: join(directory, ".env"),
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    ref.current.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, path, body, expectedStatus) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        Origin: "http://127.0.0.1:5173",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (expectedStatus !== undefined) {
      assert.equal(
        response.status,
        expectedStatus,
        `${method} ${path}: ${text}`,
      );
    }
    return text ? JSON.parse(text) : undefined;
  };
  return { ref, call };
}

function flagObjective(id, flagId) {
  return {
    id,
    description: `Turn on the ${flagId}`,
    condition: { kind: "flag", flagId, equals: true },
  };
}

function authoredGame(id) {
  const quest = (questId, flagId, overrides = {}) => ({
    version: 1,
    revision: 1,
    id: questId,
    title: `Quest ${questId}`,
    provenance: { kind: "authored", sourceId: id },
    prerequisites: [],
    excludesQuestIds: [],
    stages: [
      {
        id: "main",
        title: `Stage of ${questId}`,
        objectives: [flagObjective(`${questId}-obj`, flagId)],
      },
    ],
    completion: { mode: "all", stageIds: ["main"] },
    rewards: [
      { type: "resource", targetId: "coin", operation: "add", value: 10 },
    ],
    consequences: {
      failure: [],
      abandon: [
        {
          type: "resource",
          targetId: "coin",
          operation: "subtract",
          value: 1,
        },
      ],
    },
    ...overrides,
  });
  return {
    id,
    title: "The Gate Letter",
    description: "A small route-finding story.",
    scenario: {
      setting: "Prontera and Morroc are connected by a direct road.",
      startingSituation: "A traveler waits at the Prontera gate.",
      worldRules: "Travel follows the validated road map.",
    },
    attributes: [],
    resources: [
      { id: "coin", name: "Coin", min: 0, max: 100, initialValue: 30 },
    ],
    relationships: [],
    items: [],
    player: { name: "Ren", attributes: {}, resources: {} },
    npcs: [
      {
        id: "aiko",
        name: "Aiko",
        personality: ["watchful"],
        goals: ["keep the gate safe"],
        privateKnowledge: ["Aiko's private gate note."],
        initialRelationships: {},
      },
    ],
    startingInventory: [],
    worldMap: {
      locations: [
        { id: "loc:prontera", name: "Prontera", aliases: [], npcIds: ["aiko"] },
        { id: "loc:morroc", name: "Morroc", aliases: [], npcIds: [] },
      ],
      connections: [{ fromId: "loc:prontera", toId: "loc:morroc" }],
      flags: { relay: false, gate: false, beacon: false, lamp: false },
    },
    startingLocationId: "loc:prontera",
    questCatalog: {
      version: 1,
      revision: 1,
      quests: [
        quest("alpha", "relay"),
        quest("bravo", "gate"),
        quest("charlie", "beacon"),
      ],
    },
    updatedAt: "2026-10-12T00:00:00.000Z",
  };
}

async function createGameAndSession(call, gameId, name) {
  const created = await call(
    "POST",
    "/games",
    { definition: authoredGame(gameId) },
    201,
  );
  const session = await startSession(call, gameId, created.revision, name);
  return { gameRevision: created.revision, sessionId: session.id };
}

async function startSession(call, gameId, gameRevision, name) {
  const started = await call(
    "POST",
    `/games/${gameId}/sessions`,
    {
      requestId: crypto.randomUUID(),
      expectedGameRevision: gameRevision,
      name,
      ai: { provider: "gemini", model: "gemini-test" },
    },
    201,
  );
  return { id: started.value.id, revision: started.revision };
}

async function sessionRevision(call, sessionId) {
  return (await call("GET", `/sessions/${sessionId}`, undefined, 200)).revision;
}

async function waitForRun(call, sessionId, requestId) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const run = await call("GET", `/sessions/${sessionId}/runs/${requestId}`);
    if (run && run.status !== "running") return run;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`run ${requestId} did not finish`);
}

async function questCommand(call, sessionId, requestId, type, questId) {
  const expectedRevision = await sessionRevision(call, sessionId);
  const accepted = await call(
    "POST",
    `/sessions/${sessionId}/quests/commands`,
    { requestId, expectedRevision, command: { type, questId } },
    202,
  );
  assert.ok(["running", "succeeded"].includes(accepted.status));
  const run = await waitForRun(call, sessionId, requestId);
  assert.equal(run.status, "succeeded", JSON.stringify(run.error));
  return { expectedRevision, run };
}

async function snapshot(call, sessionId) {
  const [journal, recap] = await Promise.all([
    call("GET", `/sessions/${sessionId}/quests`, undefined, 200),
    call("GET", `/sessions/${sessionId}/recap`, undefined, 200),
  ]);
  return { journal, recap };
}

// The journal and recap are projections of committed quest state; every
// status and decision they show must be derivable from that state alone.
function assertMatchesCommittedState(shot, questState, revision) {
  assert.equal(shot.journal.revision, revision);
  assert.equal(shot.recap.revision, revision);
  const progressById = new Map(
    questState.progress.map((progress) => [progress.questId, progress]),
  );
  for (const entry of shot.journal.quests) {
    assert.equal(entry.status, progressById.get(entry.id)?.status, entry.id);
  }
  const visible = new Map(
    shot.journal.quests.map((entry) => [entry.id, entry]),
  );
  const expected = [];
  for (const progress of questState.progress) {
    const entry = visible.get(progress.questId);
    if (!entry) continue;
    for (const [kind, sequence] of [
      ["accepted", progress.acceptedAtSequence],
      ["completed", progress.completedAtSequence],
      ["failed", progress.failedAtSequence],
      ["abandoned", progress.abandonedAtSequence],
    ]) {
      if (sequence === undefined) continue;
      expected.push({
        sequence,
        kind,
        questId: entry.id,
        questTitle: entry.title,
      });
    }
  }
  expected.sort(
    (a, b) => a.sequence - b.sequence || a.questId.localeCompare(b.questId),
  );
  assert.deepEqual(shot.recap.decisions, expected);
  const unresolved = shot.journal.quests
    .filter((entry) => entry.status === "active")
    .flatMap((entry) =>
      entry.stages
        .filter((stage) => stage.status === "active")
        .flatMap((stage) =>
          stage.objectives
            .filter((objective) => !objective.complete)
            .map((objective) => ({
              questId: entry.id,
              questTitle: entry.title,
              objective: objective.description,
            })),
        ),
    );
  assert.deepEqual(shot.recap.unresolved, unresolved);
}

function statusOf(shot) {
  return Object.fromEntries(
    shot.journal.quests.map((entry) => [entry.id, entry.status]),
  );
}

test("journal and recap are identical after a database reload", async (t) => {
  const { ref, call } = await openApi(t);
  const { sessionId } = await createGameAndSession(call, "journal-reload", "A");
  const fresh = await snapshot(call, sessionId);
  assert.deepEqual(statusOf(fresh), {
    alpha: "available",
    bravo: "available",
    charlie: "available",
  });
  assert.deepEqual(fresh.recap.decisions, []);

  await questCommand(call, sessionId, "accept-alpha", "accept", "alpha");
  await questCommand(call, sessionId, "accept-bravo", "accept", "bravo");
  await questCommand(call, sessionId, "abandon-bravo", "abandon", "bravo");
  const before = await snapshot(call, sessionId);
  assert.deepEqual(statusOf(before), {
    alpha: "active",
    bravo: "abandoned",
    charlie: "available",
  });
  assert.deepEqual(
    before.recap.decisions.map(({ kind, questId }) => `${kind}:${questId}`),
    ["accepted:alpha", "accepted:bravo", "abandoned:bravo"],
  );
  assert.deepEqual(before.recap.unresolved, [
    {
      questId: "alpha",
      questTitle: "Quest alpha",
      objective: "Turn on the relay",
    },
  ]);
  const revision = await sessionRevision(call, sessionId);
  assertMatchesCommittedState(
    before,
    ref.current.getQuestSessionState(sessionId),
    revision,
  );

  ref.current.close();
  ref.current = new databaseApi.GameDatabase(ref.path);

  const after = await snapshot(call, sessionId);
  assert.deepEqual(after, before);
  assert.equal(await sessionRevision(call, sessionId), revision);
  assertMatchesCommittedState(
    after,
    ref.current.getQuestSessionState(sessionId),
    revision,
  );
});

test("a duplicate quest command with the same requestId changes nothing", async (t) => {
  const { ref, call } = await openApi(t);
  const { sessionId } = await createGameAndSession(call, "journal-dup", "A");
  const { expectedRevision } = await questCommand(
    call,
    sessionId,
    "accept-alpha",
    "accept",
    "alpha",
  );
  const before = await snapshot(call, sessionId);
  const revision = await sessionRevision(call, sessionId);
  assert.ok(revision > expectedRevision);

  const replay = await call(
    "POST",
    `/sessions/${sessionId}/quests/commands`,
    {
      requestId: "accept-alpha",
      expectedRevision,
      command: { type: "accept", questId: "alpha" },
    },
    202,
  );
  assert.equal(replay.status, "succeeded");
  const settled = await waitForRun(call, sessionId, "accept-alpha");
  assert.equal(settled.status, "succeeded");

  const after = await snapshot(call, sessionId);
  assert.deepEqual(after, before);
  assert.equal(after.recap.decisions.length, 1);
  assert.equal(await sessionRevision(call, sessionId), revision);
  assertMatchesCommittedState(
    after,
    ref.current.getQuestSessionState(sessionId),
    revision,
  );

  // Two concurrent replays of a not-yet-committed command also commit once.
  const racing = {
    requestId: "accept-bravo",
    expectedRevision: revision,
    command: { type: "accept", questId: "bravo" },
  };
  const responses = await Promise.all([
    call("POST", `/sessions/${sessionId}/quests/commands`, racing),
    call("POST", `/sessions/${sessionId}/quests/commands`, racing),
  ]);
  for (const response of responses) {
    assert.ok(["running", "succeeded"].includes(response.status));
  }
  assert.equal(
    (await waitForRun(call, sessionId, "accept-bravo")).status,
    "succeeded",
  );
  const raced = await snapshot(call, sessionId);
  assert.deepEqual(
    raced.recap.decisions.map(({ kind, questId }) => `${kind}:${questId}`),
    ["accepted:alpha", "accepted:bravo"],
  );
  assert.equal(await sessionRevision(call, sessionId), revision + 1);
  assertMatchesCommittedState(
    raced,
    ref.current.getQuestSessionState(sessionId),
    revision + 1,
  );
});

test("restoring a backup returns the journal and recap to the backed-up state", async (t) => {
  const { ref, call } = await openApi(t);
  const { sessionId } = await createGameAndSession(call, "journal-backup", "A");
  await questCommand(call, sessionId, "accept-alpha", "accept", "alpha");
  await questCommand(call, sessionId, "accept-bravo", "accept", "bravo");
  await questCommand(call, sessionId, "abandon-bravo", "abandon", "bravo");
  const backedUp = await snapshot(call, sessionId);
  const backedUpRevision = await sessionRevision(call, sessionId);
  const backup = await call("POST", "/backups", {}, 201);

  await questCommand(call, sessionId, "accept-charlie", "accept", "charlie");
  const changed = await snapshot(call, sessionId);
  assert.notDeepEqual(changed, backedUp);
  assert.equal(statusOf(changed).charlie, "active");
  assert.equal(await sessionRevision(call, sessionId), backedUpRevision + 1);

  const database = ref.current;
  await call("POST", `/backups/${backup.id}/restore`, {}, 204);
  assert.notEqual(ref.current, database, "restore swaps the open database");

  const restored = await snapshot(call, sessionId);
  assert.deepEqual(restored, backedUp);
  assert.equal(statusOf(restored).charlie, "available");
  assert.equal(await sessionRevision(call, sessionId), backedUpRevision);
  assertMatchesCommittedState(
    restored,
    ref.current.getQuestSessionState(sessionId),
    backedUpRevision,
  );

  // The restored session is still writable and the journal follows it.
  await questCommand(call, sessionId, "accept-charlie-2", "accept", "charlie");
  const resumed = await snapshot(call, sessionId);
  assert.equal(statusOf(resumed).charlie, "active");
  assertMatchesCommittedState(
    resumed,
    ref.current.getQuestSessionState(sessionId),
    backedUpRevision + 1,
  );
});

test("scenario edits applied to a new session leave another session's journal and recap untouched", async (t) => {
  const { ref, call } = await openApi(t);
  const gameId = "journal-edit";
  const { gameRevision, sessionId: first } = await createGameAndSession(
    call,
    gameId,
    "First",
  );
  await questCommand(call, first, "accept-alpha", "accept", "alpha");
  const before = await snapshot(call, first);
  const revision = await sessionRevision(call, first);

  // The quest catalog is locked while sessions run, so a catalog edit is
  // refused; a scenario/resource-name edit is accepted and only affects
  // sessions started afterwards.
  const catalogEdit = authoredGame(gameId);
  catalogEdit.questCatalog.revision = 2;
  catalogEdit.questCatalog.quests[0].title = "Quest alpha (rewritten)";
  await call(
    "PUT",
    `/games/${gameId}`,
    { expectedRevision: gameRevision, definition: catalogEdit },
    400,
  );
  const edited = authoredGame(gameId);
  edited.scenario.setting = "A rewritten setting.";
  edited.resources[0].name = "Gold";
  edited.updatedAt = "2026-10-13T00:00:00.000Z";
  const updated = await call(
    "PUT",
    `/games/${gameId}`,
    { expectedRevision: gameRevision, definition: edited },
    200,
  );
  const second = await startSession(call, gameId, updated.revision, "Second");
  await questCommand(call, second.id, "accept-bravo", "accept", "bravo");

  const secondShot = await snapshot(call, second.id);
  assert.deepEqual(
    secondShot.journal.quests.find((entry) => entry.id === "bravo").rewards,
    [{ kind: "resource", name: "Gold", operation: "add", amount: 10 }],
  );
  assertMatchesCommittedState(
    secondShot,
    ref.current.getQuestSessionState(second.id),
    await sessionRevision(call, second.id),
  );

  // Session 1 keeps its original snapshot of the scenario and quests.
  const after = await snapshot(call, first);
  assert.deepEqual(after, before);
  assert.equal(await sessionRevision(call, first), revision);
  assert.deepEqual(
    after.journal.quests.find((entry) => entry.id === "alpha").rewards,
    [{ kind: "resource", name: "Coin", operation: "add", amount: 10 }],
  );
  assertMatchesCommittedState(
    after,
    ref.current.getQuestSessionState(first),
    revision,
  );
});

test("recap revision tracks the session revision after every committed step", async (t) => {
  const { ref, call } = await openApi(t);
  const { sessionId } = await createGameAndSession(call, "journal-rev", "A");
  const check = async () => {
    const revision = await sessionRevision(call, sessionId);
    const shot = await snapshot(call, sessionId);
    assertMatchesCommittedState(
      shot,
      ref.current.getQuestSessionState(sessionId),
      revision,
    );
    return revision;
  };
  const revisions = [await check()];
  await questCommand(call, sessionId, "r-accept-alpha", "accept", "alpha");
  revisions.push(await check());
  await questCommand(call, sessionId, "r-accept-bravo", "accept", "bravo");
  revisions.push(await check());
  await questCommand(call, sessionId, "r-abandon-alpha", "abandon", "alpha");
  revisions.push(await check());
  assert.deepEqual(
    revisions,
    revisions.toSorted((a, b) => a - b),
  );
  assert.equal(new Set(revisions).size, revisions.length);

  // A rejected command (alpha is no longer active) must not move either.
  const expectedRevision = revisions.at(-1);
  const rejected = await call(
    "POST",
    `/sessions/${sessionId}/quests/commands`,
    {
      requestId: "r-abandon-alpha-again",
      expectedRevision,
      command: { type: "abandon", questId: "alpha" },
    },
  );
  if (rejected?.status) {
    const run = await waitForRun(call, sessionId, "r-abandon-alpha-again");
    assert.notEqual(run.status, "succeeded");
  }
  assert.equal(await check(), expectedRevision);

  // Restoring an older backup rewinds the recap revision together with the
  // session revision.
  const backup = await call("POST", "/backups", {}, 201);
  await questCommand(call, sessionId, "r-accept-charlie", "accept", "charlie");
  assert.equal(await check(), expectedRevision + 1);
  await call("POST", `/backups/${backup.id}/restore`, {}, 204);
  assert.equal(await check(), expectedRevision);
});
