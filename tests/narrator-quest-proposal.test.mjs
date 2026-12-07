import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

let server;
let narratorResponse;

test.before(async () => {
  server = await createServer({
    server: { port: 0, open: false, hmr: false, ws: false },
  });
  await server.listen();
  narratorResponse = await server.ssrLoadModule("/shared/narrator-response.ts");
});

test.after(async () => {
  await server?.close();
});

const candidate = {
  title: "The missing lantern",
  description: "Find the lantern before the tide turns.",
  grounds: ["I search the harbor for the missing lantern."],
  stages: [
    {
      title: "Search the harbor",
      objectives: [
        {
          description: "Meet Aiko at the harbor.",
          condition: { kind: "npc_presence", npcName: "Aiko", present: true },
        },
        {
          description: "Return to the harbor.",
          condition: { kind: "location", locationName: "Harbor" },
        },
      ],
    },
  ],
};

test("the narrator signals a quest request but never authors quest text", () => {
  const base = {
    narrative: "Aiko offers to help find the lantern.",
    effects: [],
    world: null,
    choices: [],
  };
  const requested = narratorResponse.parseNarratorResponseContract({
    ...base,
    questProposal: "requested",
  });
  assert.equal(requested.questProposal, "requested");
  assert.throws(() =>
    narratorResponse.parseNarratorResponseContract({
      ...base,
      questProposal: candidate,
    }),
  );
  assert.deepEqual(
    narratorResponse.QuestProposalCandidateSchema.parse(candidate),
    candidate,
  );
});

test("proposal conditions are structured and exclude signal and dialogue events", () => {
  const conditions = [
    { kind: "flag", flagName: "lantern-found", equals: true },
    { kind: "location", locationName: "Harbor" },
    { kind: "npc_presence", npcName: "Aiko", present: true },
    { kind: "attribute", targetName: "Charm", operator: "gte", value: 5 },
    { kind: "resource", targetName: "Yen", operator: "gte", value: 10 },
    {
      kind: "relationship",
      npcName: "Aiko",
      relationshipName: "Trust",
      operator: "gte",
      value: 1,
    },
    {
      kind: "item_quantity",
      itemName: "Lantern",
      operator: "gte",
      quantity: 1,
    },
    { kind: "fact", factText: "Aiko saw the lantern.", present: true },
  ];

  for (const condition of conditions) {
    const proposal = narratorResponse.QuestProposalCandidateSchema.parse({
      ...candidate,
      stages: [
        {
          title: "Verify the lead",
          objectives: [{ description: "Complete the condition.", condition }],
        },
      ],
    });
    assert.deepEqual(proposal.stages[0].objectives[0].condition, condition);
  }
  for (const condition of [
    { kind: "signal", signalId: "model-signal-id" },
    { kind: "dialogue_with_npc", npcName: "Aiko" },
  ]) {
    assert.throws(() =>
      narratorResponse.QuestProposalCandidateSchema.parse({
        ...candidate,
        stages: [
          {
            title: "Verify the lead",
            objectives: [{ description: "Complete the condition.", condition }],
          },
        ],
      }),
    );
  }
});

test("proposal candidates reject model-controlled IDs, provenance, progress, and evidence", () => {
  const forbiddenFields = [
    "id",
    "questId",
    "issuerNpcId",
    "provenance",
    "progress",
    "evidence",
    "eventId",
    "sequence",
    "sourceEventId",
    "type",
  ];

  for (const field of forbiddenFields) {
    assert.throws(() =>
      narratorResponse.QuestProposalCandidateSchema.parse({
        ...candidate,
        [field]: "model-controlled",
      }),
    );
  }
  assert.throws(() =>
    narratorResponse.QuestProposalCandidateSchema.parse({
      ...candidate,
      stages: [
        {
          ...candidate.stages[0],
          id: "model-stage-id",
        },
      ],
    }),
  );
  assert.throws(() =>
    narratorResponse.QuestProposalCandidateSchema.parse({
      ...candidate,
      stages: [
        {
          ...candidate.stages[0],
          objectives: [
            {
              ...candidate.stages[0].objectives[0],
              id: "model-objective-id",
            },
          ],
        },
      ],
    }),
  );
  assert.throws(() =>
    narratorResponse.QuestProposalCandidateSchema.parse({
      ...candidate,
      stages: [
        {
          ...candidate.stages[0],
          objectives: [
            {
              ...candidate.stages[0].objectives[0],
              completed: true,
            },
          ],
        },
      ],
    }),
  );
});

test("proposal stage and objective limits keep candidates bounded", () => {
  assert.throws(() =>
    narratorResponse.QuestProposalCandidateSchema.parse({
      ...candidate,
      stages: Array.from({ length: 5 }, () => candidate.stages[0]),
    }),
  );
  assert.throws(() =>
    narratorResponse.QuestProposalCandidateSchema.parse({
      ...candidate,
      stages: [
        {
          ...candidate.stages[0],
          objectives: Array.from(
            { length: 4 },
            () => candidate.stages[0].objectives[0],
          ),
        },
      ],
    }),
  );
});

test("legacy narrator fixtures without questProposal still parse", () => {
  const parsed = narratorResponse.parseNarratorResponseContract({
    narrative: "The harbor is quiet.",
  });

  assert.deepEqual(parsed.effects, []);
  assert.deepEqual(parsed.choices, []);
  assert.equal(Object.hasOwn(parsed, "questProposal"), false);
});

test("provider schema requires strict nullable quest proposal objects", async () => {
  const { toJSONSchema } = await import("zod/v4/core");
  const schema = toJSONSchema(narratorResponse.NarratorResponseSchema, {
    target: "draft-7",
    io: "input",
  });

  assert.equal(schema.additionalProperties, false);
  assert.ok(schema.required.includes("questProposal"));
  const assertStrictObjects = (value) => {
    if (!value || typeof value !== "object") return;
    if (value.type === "object" && value.properties) {
      assert.equal(value.additionalProperties, false);
      assert.deepEqual(
        [...value.required].sort(),
        Object.keys(value.properties).sort(),
      );
    }
    for (const child of Object.values(value)) {
      if (Array.isArray(child)) child.forEach(assertStrictObjects);
      else assertStrictObjects(child);
    }
  };
  assertStrictObjects(schema);
});

test("QuestProposalEnvelopeSchema requires strict nullable questProposal and rejects extra keys", async () => {
  const { toJSONSchema } = await import("zod/v4/core");
  const schema = toJSONSchema(narratorResponse.QuestProposalEnvelopeSchema, {
    target: "draft-7",
    io: "input",
  });

  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["questProposal"]);

  assert.deepEqual(
    narratorResponse.QuestProposalEnvelopeSchema.parse({ questProposal: null }),
    { questProposal: null },
  );
  assert.equal(
    narratorResponse.QuestProposalEnvelopeSchema.parse({
      questProposal: candidate,
    }).questProposal?.id,
    candidate.id,
  );
  assert.throws(() => narratorResponse.QuestProposalEnvelopeSchema.parse({}));
  assert.throws(() =>
    narratorResponse.QuestProposalEnvelopeSchema.parse({
      questProposal: null,
      extra: true,
    }),
  );
});
