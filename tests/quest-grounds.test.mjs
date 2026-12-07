import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

let vite;
let grounds;

test.before(async () => {
  vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  grounds = await vite.ssrLoadModule("/shared/quest-grounds.ts");
});

test.after(async () => {
  await vite?.close();
});

const evidence = {
  playerAction: "I promise Aiko I will find her brother before the storm.",
  narrative:
    "Aiko grips your sleeve. “Then go to the lighthouse,” she whispers.",
};

test("action quotes are accepted and their source is derived by the server", () => {
  const result = grounds.resolveQuestGrounds(
    ["I will find her brother", "Then go to the lighthouse"],
    evidence,
  );
  assert.deepEqual(result, {
    ok: true,
    grounds: [
      { source: "player_action", quote: "I will find her brother" },
      { source: "narrative", quote: "Then go to the lighthouse" },
    ],
  });
});

test("case, whitespace and curly quotes are normalized before matching", () => {
  const result = grounds.resolveQuestGrounds(
    ["i  PROMISE aiko", '"Then go to the lighthouse,"'],
    evidence,
  );
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.grounds.map(({ source }) => source),
    ["player_action", "narrative"],
  );
});

test("fabricated or out-of-turn quotes are rejected", () => {
  for (const quote of [
    "I swore to burn the harbor down",
    // Text that exists only in older history or facts is not evidence here.
    "Ren works at the cafe.",
  ]) {
    const result = grounds.resolveQuestGrounds([quote], evidence);
    assert.equal(result.ok, false, quote);
  }
});

test("a quote spanning the action and the narrative is rejected", () => {
  const result = grounds.resolveQuestGrounds(
    ["before the storm. Aiko grips your sleeve"],
    evidence,
  );
  assert.equal(result.ok, false);
});

test("short quotes count only when they are the whole player action", () => {
  assert.equal(grounds.resolveQuestGrounds(["Aiko"], evidence).ok, false);
  const short = { playerAction: "Help them.", narrative: "A cry rises." };
  assert.deepEqual(grounds.resolveQuestGrounds(["help them."], short), {
    ok: true,
    grounds: [{ source: "player_action", quote: "help them." }],
  });
});

test("narrative-only grounding is rejected", () => {
  const result = grounds.resolveQuestGrounds(
    ["Then go to the lighthouse"],
    evidence,
  );
  assert.equal(result.ok, false);
  assert.match(result.reason, /player action/);
});

test("quote count and length are bounded", () => {
  assert.equal(grounds.resolveQuestGrounds([], evidence).ok, false);
  const four = Array(4).fill("I will find her brother");
  assert.equal(grounds.resolveQuestGrounds(four, evidence).ok, false);
  const long = { playerAction: "x".repeat(400), narrative: "" };
  assert.equal(grounds.resolveQuestGrounds(["x".repeat(301)], long).ok, false);
});
