// Offline benchmark: node scripts/bench-context-calibration.mjs [observations]
// Synthetic database only. The two paths use the same prompt builder and budgets.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "vite";
const n = Number(process.argv[2] ?? 1000);
if (!Number.isSafeInteger(n) || n < 0 || n > 10000)
  throw Error("observations must be an integer in [0, 10000]");
const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: "custom",
});
const { GameDatabase } = await vite.ssrLoadModule("/server/db.ts"),
  { buildNarratorContext } = await vite.ssrLoadModule(
    "/server/agent/context.ts",
  );
const dir = mkdtempSync(join(tmpdir(), "theo-forge-")),
  path = join(dir, "data.sqlite"),
  db = new GameDatabase(path);
const ai = { provider: "gemini", model: "fixture" },
  npc = (i) => ({
    id: "npc" + i,
    name: "Scout " + i,
    personality: ["patient"],
    goals: ["explore"],
    privateKnowledge: [],
    initialRelationships: { trust: 0 },
  });
const definition = {
  id: "world",
  title: "Quiet market",
  scenario: {
    setting: "morning",
    startingSituation: "The village gate is open.",
  },
  attributes: [{ id: "wit", name: "Wit", min: 0, max: 10, defaultValue: 4 }],
  resources: [{ id: "coin", name: "Coin", min: 0, initialValue: 30 }],
  relationships: [
    { id: "trust", name: "Trust", min: -10, max: 10, defaultValue: 0 },
  ],
  items: [],
  player: { name: "Ren", attributes: {}, resources: {} },
  npcs: Array.from({ length: 8 }, (_, i) => npc(i)),
  startingInventory: [],
  updatedAt: "2026-01-01T00:00:00Z",
};
const session = db.startSessionForDefinition({
    definition,
    ai,
    sessionId: "session",
  }).session.value,
  history = Array.from({ length: 24 }, (_, i) => ({
    id: "m" + i,
    sessionId: session.id,
    turnId: "t" + i,
    sequence: i,
    role: i % 2 ? "NARRATOR" : "PLAYER",
    visibility: "public",
    content: "Scouts report the village road is open.",
    knownBy: [],
    createdAt: "2026-03-01T00:00:00Z",
  }));
session.state.world.activeCharacters = [
  "player",
  ...definition.npcs.map((n) => n.id),
];
const raw = new DatabaseSync(path);
raw.exec("BEGIN");
const turn = raw.prepare(
  "insert into turns(session_id,request_id,input_hash,expected_revision,kind,status,created_at,updated_at)values('session',?,'hash',1,'turn','committed','2026-03-01','2026-03-01')",
);
const tele = raw.prepare(
  "insert into context_telemetry(session_id,request_id,context_chars,approximate_tokens,token_estimate_method,sections_json,selected_lore_ids_json,omissions_json,tool_calls,repairs,updated_at) values('session',?,16000,4000,'chars-per-4','{}','[]','[]',0,0,'2026-03-01')",
);
const usage = raw.prepare(
  "insert into ai_requests(id,session_id,request_id,kind,attempt,provider,model,input_tokens,status,created_at,updated_at) values(?,'session',?,'turn',1,'gemini','fixture',4000,'succeeded','2026-03-01','2026-03-01')",
);
for (let i = 0; i < n; i++) {
  let id = "r" + i;
  turn.run(id);
  tele.run(id);
  usage.run(id, id);
}
raw.exec("COMMIT");
raw.close();
let reads = 0;
const prep = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql, ...args) {
  if (sql.includes("SUM(usage.input_tokens)")) reads++;
  return prep.call(this, sql, ...args);
};
const samples = { perEstimate: [], perPass: [] };
const aggregates = {};
let expectedDigest;
try {
  for (let i = -3; i < 20; i++) {
    for (const variant of i % 2 === 0
      ? ["perEstimate", "perPass"]
      : ["perPass", "perEstimate"]) {
      reads = 0;
      const calibration =
        variant === "perPass"
          ? { createTokenEstimator: db.createTokenEstimator.bind(db) }
          : { estimateTokens: db.estimateTokens.bind(db) };
      const start = performance.now();
      const result = buildNarratorContext({
        session,
        history,
        kind: "turn",
        playerAction: "I ask about the scouts.",
        ...calibration,
      });
      const elapsed = performance.now() - start;
      const digest = createHash("sha256")
        .update(JSON.stringify(result))
        .digest("hex");
      expectedDigest ??= digest;
      if (expectedDigest !== digest)
        throw Error("prompt or telemetry mismatch");
      aggregates[variant] = reads;
      if (i >= 0) samples[variant].push(elapsed);
    }
  }
  for (const [variant, times] of Object.entries(samples)) {
    times.sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        variant,
        observations: n,
        samples: times.length,
        medianMs: (times[9] + times[10]) / 2,
        p95Ms: times[18],
        calibrationReads: aggregates[variant],
        digest: expectedDigest,
      }),
    );
  }
} finally {
  DatabaseSync.prototype.prepare = prep;
  db.close();
  await vite.close();
  rmSync(dir, { recursive: true, force: true });
}
