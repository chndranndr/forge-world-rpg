import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

let server;
let world;

test.before(async () => {
  server = await createServer({
    server: { port: 0, open: false, hmr: false, ws: false },
  });
  await server.listen();
  world = await server.ssrLoadModule("/shared/world.ts");
});

test.after(async () => {
  await server.close();
});

test("scene presence excludes dead NPCs independently of their presence", () => {
  const participants = world.sceneParticipants(
    undefined,
    undefined,
    { "npc-dead": "present", "npc-alive": "present" },
    ["npc-dead", "npc-alive", "npc-new"],
    { "npc-dead": "dead" },
  );

  assert.deepEqual(participants, ["player", "npc-alive", "npc-new"]);
});

test("mapless scene excludes explicit absence but retains unspecified NPCs", () => {
  assert.deepEqual(
    world.sceneParticipants(
      undefined,
      undefined,
      {
        "npc-string-absent": "absent",
        "npc-object-absent": { present: false },
        "npc-present": "present",
      },
      [
        "npc-string-absent",
        "npc-object-absent",
        "npc-unspecified",
        "npc-present",
      ],
    ),
    ["player", "npc-present", "npc-unspecified"],
  );
});

test("dead mapped NPCs do not consume the six-person scene limit", () => {
  const npcIds = [
    "npc-dead",
    ...Array.from({ length: 7 }, (_, index) => `npc-${index}`),
  ];
  const map = {
    locations: [{ id: "loc-town", name: "Town", aliases: [], npcIds }],
    connections: [],
  };

  assert.deepEqual(
    world.sceneParticipants(
      map,
      "loc-town",
      { "npc-dead": "present" },
      npcIds,
      { "npc-dead": "dead" },
    ),
    ["player", ...Array.from({ length: 6 }, (_, i) => `npc-${i}`)],
  );
});
