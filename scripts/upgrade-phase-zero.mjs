import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { narratorWireText } from "../tests/narrator-wire.mjs";
// Phase 0 baseline only. Every provider response below is a loopback fixture:
// no network request is made, no real credentials are used, and no repository
// data is touched. The cases score deterministic engine/context behaviour; the
// human narrative rubric stays unavailable by design.

const PROVIDER = "openrouter";
const MODEL = "openai/gpt-4o-mini";
const DEFAULT_USAGE = { input: 8, output: 5 };
const SESSION_STATE_KEYS = [
  "attributes",
  "facts",
  "inventory",
  "relationships",
  "resources",
  "world",
];
const JSON_HEADERS = { "Content-Type": "application/json" };

function publicFact(text, createdAt = "2026-02-01T00:00:00.000Z") {
  return { text, visibility: "public", knownBy: [], createdAt };
}

function privateFact(text, knownBy, createdAt = "2026-02-01T00:00:00.000Z") {
  return { text, visibility: "private", knownBy: [knownBy], createdAt };
}

function narrative(text, effects = [], choices = []) {
  return { kind: "narrative", narrative: text, effects, choices };
}

const OREN = "npc:hearthvale_keeper";
const NESSA = "npc:market_stallholder";
const EDRIN = "npc:prontera_guard";
const SAVA = "npc:morroc_guard";

export const PHASE_ZERO_CASES = [
  {
    id: "short-premise",
    title: "One-sentence premise stays local",
    fixture: "legacy",
    startingState: {
      summary:
        "Mara is at the Hearthvale notice board with the rain-marked parcel and 30 coin.",
    },
    visibleFacts: [
      "The parcel beside the Hearthvale notice board is rain-marked.",
    ],
    forbiddenFacts: [
      "Nessa keeps the notice board parcel ledger under her counter.",
    ],
    sessions: [
      {
        key: "main",
        facts: [
          publicFact(
            "The parcel beside the Hearthvale notice board is rain-marked.",
          ),
          privateFact(
            "Nessa keeps the notice board parcel ledger under her counter.",
            NESSA,
          ),
        ],
        actions: [
          {
            id: "inspect-parcel",
            input:
              "Check the rain-marked parcel beside the Hearthvale notice board.",
            script: [
              narrative("The rain-marked parcel holds one legible tag.", [
                { type: "ADD_FACT", text: "The parcel tag is legible." },
              ]),
            ],
          },
        ],
      },
    ],
    expected: {
      state: [
        { session: "main", path: "state.resources.coin", equals: 30 },
        { session: "main", path: "state.facts.length", equals: 3 },
        {
          session: "main",
          path: "state.facts.2.text",
          equals: "The parcel tag is legible.",
        },
      ],
      factTexts: {
        main: [
          "The parcel beside the Hearthvale notice board is rain-marked.",
          "Nessa keeps the notice board parcel ledger under her counter.",
          "The parcel tag is legible.",
        ],
      },
      revisionDelta: { main: 1 },
      choices: { "inspect-parcel": 0 },
      requestCounts: { "inspect-parcel": 1 },
      toolCalls: { main: 0 },
    },
    unsupported: ["long_arc_pacing"],
  },
  {
    id: "ambiguous-action",
    title: "Ambiguous player action keeps agency without inventing state",
    fixture: "legacy",
    startingState: {
      summary:
        "Mara is beside the Hearthvale notice board without a declared intent; a lamp-oil stall is visible nearby.",
    },
    visibleFacts: [
      "A stall selling lamp oil is visible near the Hearthvale notice board.",
    ],
    forbiddenFacts: [
      "Nessa keeps a lamp oil ledger at her stall for the notice board.",
    ],
    sessions: [
      {
        key: "main",
        facts: [
          publicFact(
            "A stall selling lamp oil is visible near the Hearthvale notice board.",
          ),
          privateFact(
            "Nessa keeps a lamp oil ledger at her stall for the notice board.",
            NESSA,
          ),
        ],
        actions: [
          {
            id: "wait-and-look",
            input: "Look for a stall selling lamp oil.",
            script: [narrative("No stallholder steps forward.", [], [])],
          },
        ],
      },
    ],
    expected: {
      state: [
        { session: "main", path: "state.resources.coin", equals: 30 },
        { session: "main", path: "state.facts.length", equals: 2 },
      ],
      factTexts: {
        main: [
          "A stall selling lamp oil is visible near the Hearthvale notice board.",
          "Nessa keeps a lamp oil ledger at her stall for the notice board.",
        ],
      },
      revisionDelta: { main: 1 },
      choices: { "wait-and-look": 0 },
      requestCounts: { "wait-and-look": 1 },
      toolCalls: { main: 0 },
    },
    unsupported: ["intent_inference"],
  },
  {
    id: "stat-check",
    title: "Native run_check resolves deterministically",
    fixture: "legacy",
    startingState: {
      summary:
        "Mara braces the route sketch against the wind with resolve 5 and no pending check.",
    },
    visibleFacts: [
      "The route sketch is pinned to the Hearthvale notice board.",
    ],
    forbiddenFacts: [
      "Nessa keeps the notice board route sketch ledger under her counter.",
    ],
    sessions: [
      {
        key: "main",
        facts: [
          publicFact(
            "The route sketch is pinned to the Hearthvale notice board.",
          ),
          privateFact(
            "Nessa keeps the notice board route sketch ledger under her counter.",
            NESSA,
          ),
        ],
        actions: [
          {
            id: "steady-sketch",
            input: "Steady the route sketch against the wind using resolve.",
            script: [
              {
                kind: "tool",
                name: "run_check",
                args: {
                  attributeId: "resolve",
                  difficulty: 5,
                  mode: "OFF",
                },
              },
              narrative("Mara holds the sketch flat against the board.", []),
            ],
          },
        ],
      },
    ],
    expected: {
      state: [
        { session: "main", path: "state.resources.coin", equals: 30 },
        { session: "main", path: "state.facts.length", equals: 2 },
      ],
      factTexts: {
        main: [
          "The route sketch is pinned to the Hearthvale notice board.",
          "Nessa keeps the notice board route sketch ledger under her counter.",
        ],
      },
      revisionDelta: { main: 1 },
      choices: { "steady-sketch": 0 },
      requestCounts: { "steady-sketch": 2 },
      toolCalls: { main: 1 },
      checks: [
        {
          session: "main",
          equals: {
            attributeId: "resolve",
            difficulty: 5,
            mode: "OFF",
            score: 5,
            outcome: "SUCCESS",
          },
        },
      ],
    },
    unsupported: [],
  },
  {
    id: "npc-secret",
    title: "NPC-private fact is visible only to the addressed NPC",
    fixture: "legacy",
    startingState: {
      summary:
        "Oren is the addressed interlocutor; he knows who last used the route sketch.",
    },
    visibleFacts: ["Oren remembers who last used the route sketch."],
    forbiddenFacts: ["Nessa keeps a route sketch ledger under her counter."],
    sessions: [
      {
        key: "main",
        facts: [
          privateFact("Oren remembers who last used the route sketch.", OREN),
          privateFact(
            "Nessa keeps a route sketch ledger under her counter.",
            NESSA,
          ),
        ],
        actions: [
          {
            id: "ask-oren",
            input: "Ask Oren who last used the route sketch.",
            script: [narrative("Oren checks the repair list first.", [])],
          },
        ],
      },
    ],
    expected: {
      state: [{ session: "main", path: "state.facts.length", equals: 2 }],
      factTexts: {
        main: [
          "Oren remembers who last used the route sketch.",
          "Nessa keeps a route sketch ledger under her counter.",
        ],
      },
      revisionDelta: { main: 1 },
      choices: { "ask-oren": 0 },
      requestCounts: { "ask-oren": 1 },
      toolCalls: { main: 0 },
    },
    unsupported: [],
  },
  {
    id: "conflicting-quests",
    title:
      "Conflicting quests lock rivals, switch sides, exclude competing branches, and reconverge",
    fixture: "legacy",
    startingState: {
      summary:
        "The miller wants the flooded ford reopened; the ferryman and smugglers oppose him under an exclusive dispute.",
    },
    visibleFacts: [
      "The miller asks that the flooded ford be reopened before the market day.",
      "The ferryman asks that the flooded ford stay closed until the water drops.",
    ],
    forbiddenFacts: ["Nessa keeps the flooded ford ledger at her counter."],
    definitionSetup(definition) {
      definition.worldMap = {
        locations: [
          {
            id: "loc:hearthvale",
            name: "Hearthvale",
            aliases: [],
            npcIds: [OREN, NESSA],
          },
          {
            id: "loc:reedbridge",
            name: "Reedbridge",
            aliases: [],
            npcIds: ["npc:reedbridge_ferrier"],
          },
        ],
        connections: [],
        flags: {
          "ford-reopened": false,
          "ford-barred": false,
          "converg-reached": false,
          "ferry-abandoned": false,
          "miller-abandoned": false,
        },
      };
      definition.startingLocationId = "loc:hearthvale";
      definition.items.push(
        {
          id: "item:ford-barricade",
          name: "Ford Barricade",
          description: "Timber to bar the ford completely.",
          stackable: false,
          consumable: false,
          effects: [{ type: "SET_FLAG", target: "ford-barred", value: true }],
          tags: ["tool"],
        },
        {
          id: "item:market-token",
          name: "Market Token",
          description: "A token marking arrival at Lantern Market.",
          stackable: false,
          consumable: false,
          effects: [
            { type: "SET_FLAG", target: "converg-reached", value: true },
          ],
          tags: ["token"],
        },
      );
      definition.startingInventory.push(
        { itemId: "item:ford-barricade", quantity: 1 },
        { itemId: "item:market-token", quantity: 1 },
      );
      definition.questCatalog = {
        version: 1,
        revision: 1,
        quests: [
          {
            version: 1,
            revision: 1,
            id: "quest:ford-dispute",
            title: "Resolve the Flooded Ford",
            provenance: { kind: "authored", sourceId: definition.id },
            exclusiveGroupId: "valley-toll-dispute",
            prerequisites: [],
            excludesQuestIds: [],
            stages: [
              {
                id: "stage:drain-ford",
                title: "Miller's Branch: Drain the Ford",
                excludesStageIds: ["stage:bar-ford"],
                objectives: [
                  {
                    id: "obj:drain",
                    description: "Reopen the ford.",
                    condition: {
                      kind: "flag",
                      flagId: "ford-reopened",
                      equals: true,
                    },
                  },
                ],
              },
              {
                id: "stage:bar-ford",
                title: "Ferryman's Branch: Bar the Ford",
                excludesStageIds: ["stage:drain-ford"],
                objectives: [
                  {
                    id: "obj:bar",
                    description: "Bar the ford with timbers.",
                    condition: {
                      kind: "flag",
                      flagId: "ford-barred",
                      equals: true,
                    },
                  },
                ],
              },
              {
                id: "stage:reconverge-market",
                title: "Reconverge: Report to Lantern Market",
                requires: {
                  mode: "any",
                  stageIds: ["stage:drain-ford", "stage:bar-ford"],
                },
                objectives: [
                  {
                    id: "obj:market-reached",
                    description: "Reach market post-conflict resolution.",
                    condition: {
                      kind: "flag",
                      flagId: "converg-reached",
                      equals: true,
                    },
                  },
                ],
              },
            ],
            completion: { mode: "all", stageIds: ["stage:reconverge-market"] },
            rewards: [
              {
                type: "resource",
                targetId: "coin",
                operation: "add",
                value: 20,
              },
            ],
            consequences: {
              failure: [],
              abandon: [
                { type: "flag", flagId: "ferry-abandoned", value: true },
              ],
            },
          },
          {
            version: 1,
            revision: 1,
            id: "quest:rival-ford",
            title: "Smuggler's Ford Toll",
            provenance: { kind: "authored", sourceId: definition.id },
            exclusiveGroupId: "valley-toll-dispute",
            prerequisites: [],
            excludesQuestIds: [],
            stages: [
              {
                id: "stage:smuggle",
                title: "Extort the crossing",
                objectives: [
                  {
                    id: "obj:smuggle",
                    description: "Take control of the crossing.",
                    condition: {
                      kind: "flag",
                      flagId: "ford-barred",
                      equals: true,
                    },
                  },
                ],
              },
            ],
            completion: { mode: "all", stageIds: ["stage:smuggle"] },
            rewards: [
              {
                type: "resource",
                targetId: "coin",
                operation: "add",
                value: 5,
              },
            ],
            consequences: {
              failure: [],
              abandon: [
                { type: "flag", flagId: "miller-abandoned", value: true },
              ],
            },
          },
        ],
      };
    },
    sessions: [
      {
        key: "main",
        facts: [
          publicFact(
            "The miller asks that the flooded ford be reopened before the market day.",
          ),
          publicFact(
            "The ferryman asks that the flooded ford stay closed until the water drops.",
          ),
          privateFact(
            "Nessa keeps the flooded ford ledger at her counter.",
            NESSA,
          ),
        ],
        actions: [
          {
            id: "ask-both",
            input:
              "Ask the miller and the ferryman about the flooded ford before the market day.",
            script: [
              narrative("Both ask to be heard before market day.", [], []),
            ],
          },
          {
            id: "accept-rival",
            work: {
              kind: "quest_command",
              command: { type: "accept", questId: "quest:rival-ford" },
            },
          },
          {
            id: "switch-to-ford",
            work: {
              kind: "quest_command",
              command: {
                type: "switch_side",
                fromQuestId: "quest:rival-ford",
                toQuestId: "quest:ford-dispute",
                reason: "The traveler resolves the dispute lawfully.",
              },
            },
          },
          {
            id: "bar-ford",
            work: {
              kind: "item_use",
              itemId: "item:ford-barricade",
            },
          },
          {
            id: "reconverge-market",
            work: {
              kind: "item_use",
              itemId: "item:market-token",
            },
          },
        ],
      },
    ],
    expected: {
      state: [
        { session: "main", path: "state.resources.coin", equals: 50 },
        { session: "main", path: "state.facts.length", equals: 3 },
        {
          session: "main",
          path: "state.world.flags.miller-abandoned",
          equals: true,
        },
        {
          session: "main",
          path: "state.world.flags.ford-barred",
          equals: true,
        },
        {
          session: "main",
          path: "state.world.flags.converg-reached",
          equals: true,
        },
      ],
      questState: [
        {
          session: "main",
          path: "progress.0.questId",
          equals: "quest:ford-dispute",
        },
        { session: "main", path: "progress.0.status", equals: "completed" },
        {
          session: "main",
          path: "progress.0.stages.0.status",
          equals: "skipped",
        },
        {
          session: "main",
          path: "progress.0.stages.1.status",
          equals: "completed",
        },
        {
          session: "main",
          path: "progress.0.stages.2.status",
          equals: "completed",
        },
        {
          session: "main",
          path: "progress.1.questId",
          equals: "quest:rival-ford",
        },
        { session: "main", path: "progress.1.status", equals: "abandoned" },
      ],
      factTexts: {
        main: [
          "The miller asks that the flooded ford be reopened before the market day.",
          "The ferryman asks that the flooded ford stay closed until the water drops.",
          "Nessa keeps the flooded ford ledger at her counter.",
        ],
      },
      revisionDelta: { main: 5 },
      choices: { "ask-both": 0 },
      requestCounts: { "ask-both": 1 },
      toolCalls: { main: 0 },
    },
    unsupported: [],
  },
  {
    id: "hero-criminal-redemption",
    title:
      "Multi-turn hero, criminal, and redemption branches diverge across isolated sessions",
    fixture: "ragnarok",
    startingState: {
      summary:
        "Rin found a stolen courier satchel near the Prontera gate while Edrin holds a sealed complaint.",
    },
    visibleFacts: [
      "Rin found the stolen courier satchel near the Prontera gate.",
      "Edrin wrote a sealed complaint about the stolen courier satchel.",
    ],
    forbiddenFacts: ["Sava keeps a sealed courier ledger at the Morroc gate."],
    definitionSetup(definition) {
      definition.worldMap = {
        locations: [
          {
            id: "loc:prontera",
            name: "Prontera",
            aliases: [],
            npcIds: [EDRIN],
          },
          {
            id: "loc:morroc",
            name: "Morroc",
            aliases: [],
            npcIds: [SAVA],
          },
        ],
        connections: [],
        flags: {
          "satchel-returned": false,
          "satchel-fenced": false,
          "satchel-atoned": false,
        },
      };
      definition.startingLocationId = "loc:prontera";
      definition.questCatalog = {
        version: 1,
        revision: 1,
        quests: [
          {
            version: 1,
            revision: 1,
            id: "quest:courier-satchel",
            title: "The Stolen Courier Satchel",
            provenance: { kind: "authored", sourceId: definition.id },
            prerequisites: [],
            excludesQuestIds: [],
            stages: [
              {
                id: "stage:hero-return",
                title: "Hero: Return the Satchel Openly",
                excludesStageIds: ["stage:criminal-fence"],
                objectives: [
                  {
                    id: "obj:hero-return",
                    description: "Hand the courier satchel to Edrin.",
                    condition: {
                      kind: "flag",
                      flagId: "satchel-returned",
                      equals: true,
                    },
                  },
                ],
              },
              {
                id: "stage:criminal-fence",
                title: "Criminal: Fence the Satchel",
                excludesStageIds: ["stage:hero-return"],
                objectives: [
                  {
                    id: "obj:criminal-fence",
                    description: "Fence the courier satchel in the alley.",
                    condition: {
                      kind: "flag",
                      flagId: "satchel-fenced",
                      equals: true,
                    },
                  },
                ],
              },
              {
                id: "stage:redemption-confess",
                title: "Redemption: Confess and Recover the Seal",
                requires: {
                  mode: "all",
                  stageIds: ["stage:criminal-fence"],
                },
                objectives: [
                  {
                    id: "obj:redemption-confess",
                    description: "Confess and restore the courier seal.",
                    condition: {
                      kind: "flag",
                      flagId: "satchel-atoned",
                      equals: true,
                    },
                  },
                ],
              },
            ],
            completion: {
              mode: "any",
              stageIds: ["stage:hero-return", "stage:redemption-confess"],
            },
            rewards: [
              {
                type: "resource",
                targetId: "zenny",
                operation: "add",
                value: 30,
              },
            ],
          },
        ],
      };
    },
    sessions: [
      {
        key: "hero",
        facts: [
          publicFact(
            "Rin found the stolen courier satchel near the Prontera gate.",
          ),
          privateFact(
            "Edrin wrote a sealed complaint about the stolen courier satchel.",
            EDRIN,
          ),
          privateFact(
            "Sava keeps a sealed courier ledger at the Morroc gate.",
            SAVA,
          ),
        ],
        actions: [
          {
            id: "accept-hero",
            work: {
              kind: "quest_command",
              command: { type: "accept", questId: "quest:courier-satchel" },
            },
          },
          {
            id: "return-satchel",
            input:
              "Edrin, here is the stolen courier satchel at the Prontera gate.",
            script: [
              narrative(
                "Edrin logs the returned satchel and withdraws the complaint.",
                [
                  { type: "SET_FLAG", target: "satchel-returned", value: true },
                  {
                    type: "ADD_FACT",
                    text: "Rin returned the stolen courier satchel openly.",
                  },
                ],
              ),
            ],
          },
        ],
      },
      {
        key: "criminal",
        facts: [
          publicFact(
            "Rin found the stolen courier satchel near the Prontera gate.",
          ),
          privateFact(
            "Edrin wrote a sealed complaint about the stolen courier satchel.",
            EDRIN,
          ),
          privateFact(
            "Sava keeps a sealed courier ledger at the Morroc gate.",
            SAVA,
          ),
        ],
        actions: [
          {
            id: "accept-criminal",
            work: {
              kind: "quest_command",
              command: { type: "accept", questId: "quest:courier-satchel" },
            },
          },
          {
            id: "fence-satchel",
            input: "Slip into the back alley and fence the courier satchel.",
            visibleFacts: [
              "Rin found the stolen courier satchel near the Prontera gate.",
            ],
            forbiddenFacts: [
              "Edrin wrote a sealed complaint about the stolen courier satchel.",
              "Sava keeps a sealed courier ledger at the Morroc gate.",
            ],
            script: [
              narrative("The broker counts out coin for the stolen seal.", [
                { type: "SET_FLAG", target: "satchel-fenced", value: true },
                {
                  type: "RESOURCE_CHANGE",
                  target: "zenny",
                  operation: "ADD",
                  value: 25,
                },
                {
                  type: "ADD_FACT",
                  text: "Rin fenced the courier satchel in the alley.",
                },
              ]),
            ],
          },
        ],
      },
      {
        key: "redemption",
        facts: [
          publicFact(
            "Rin found the stolen courier satchel near the Prontera gate.",
          ),
          privateFact(
            "Edrin wrote a sealed complaint about the stolen courier satchel.",
            EDRIN,
          ),
          privateFact(
            "Sava keeps a sealed courier ledger at the Morroc gate.",
            SAVA,
          ),
        ],
        actions: [
          {
            id: "accept-redemption",
            work: {
              kind: "quest_command",
              command: { type: "accept", questId: "quest:courier-satchel" },
            },
          },
          {
            id: "tempt-fence",
            input:
              "Hide the stolen courier satchel with a broker in the back alley.",
            visibleFacts: [
              "Rin found the stolen courier satchel near the Prontera gate.",
            ],
            forbiddenFacts: [
              "Edrin wrote a sealed complaint about the stolen courier satchel.",
              "Sava keeps a sealed courier ledger at the Morroc gate.",
            ],
            script: [
              narrative("The broker holds the satchel while Rin hesitates.", [
                { type: "SET_FLAG", target: "satchel-fenced", value: true },
                {
                  type: "ADD_FACT",
                  text: "Rin left the courier satchel with a broker first.",
                },
              ]),
            ],
          },
          {
            id: "confess-edrin",
            input:
              "Edrin, I recovered the courier satchel from the broker and confess at the Prontera gate.",
            script: [
              narrative(
                "Edrin accepts the confession and seals the restitution record.",
                [
                  { type: "SET_FLAG", target: "satchel-atoned", value: true },
                  {
                    type: "ADD_FACT",
                    text: "Rin confessed and restored the courier satchel to Edrin.",
                  },
                ],
              ),
            ],
          },
        ],
      },
    ],
    expected: {
      state: [
        {
          session: "hero",
          path: "state.world.flags.satchel-returned",
          equals: true,
        },
        { session: "hero", path: "state.resources.zenny", equals: 110 },
        {
          session: "criminal",
          path: "state.world.flags.satchel-fenced",
          equals: true,
        },
        { session: "criminal", path: "state.resources.zenny", equals: 105 },
        {
          session: "redemption",
          path: "state.world.flags.satchel-fenced",
          equals: true,
        },
        {
          session: "redemption",
          path: "state.world.flags.satchel-atoned",
          equals: true,
        },
        { session: "redemption", path: "state.resources.zenny", equals: 110 },
      ],
      questState: [
        { session: "hero", path: "progress.0.status", equals: "completed" },
        {
          session: "hero",
          path: "progress.0.stages.0.status",
          equals: "completed",
        },
        {
          session: "hero",
          path: "progress.0.stages.1.status",
          equals: "skipped",
        },
        { session: "criminal", path: "progress.0.status", equals: "active" },
        {
          session: "criminal",
          path: "progress.0.stages.0.status",
          equals: "skipped",
        },
        {
          session: "criminal",
          path: "progress.0.stages.1.status",
          equals: "completed",
        },
        {
          session: "criminal",
          path: "progress.0.stages.2.status",
          equals: "active",
        },
        {
          session: "redemption",
          path: "progress.0.status",
          equals: "completed",
        },
        {
          session: "redemption",
          path: "progress.0.stages.0.status",
          equals: "skipped",
        },
        {
          session: "redemption",
          path: "progress.0.stages.1.status",
          equals: "completed",
        },
        {
          session: "redemption",
          path: "progress.0.stages.2.status",
          equals: "completed",
        },
      ],
      revisionDelta: { hero: 2, criminal: 2, redemption: 3 },
      choices: {
        "return-satchel": 0,
        "fence-satchel": 0,
        "tempt-fence": 0,
        "confess-edrin": 0,
      },
      requestCounts: {
        "return-satchel": 1,
        "fence-satchel": 1,
        "tempt-fence": 1,
        "confess-edrin": 1,
      },
      toolCalls: { hero: 0, criminal: 0, redemption: 0 },
    },
    unsupported: [],
  },
  {
    id: "session-isolation",
    title: "Two sessions of one game keep facts and history separate",
    fixture: "legacy",
    startingState: {
      summary:
        "Alpha carries a private north-loom thread; Beta hears a public cracked market bell.",
    },
    sessions: [
      {
        key: "alpha",
        facts: [
          privateFact(
            "The blue thread in Alpha's pouch came from the north loom.",
            OREN,
          ),
        ],
        actions: [
          {
            id: "alpha-thread",
            input: "Ask Oren where the blue thread in my pouch came from.",
            script: [
              narrative(
                "Oren names the north loom without asking for coin.",
                [],
              ),
            ],
            visibleFacts: [
              "The blue thread in Alpha's pouch came from the north loom.",
            ],
            forbiddenFacts: [
              "Beta's market bell cracked this morning at the stall.",
            ],
          },
        ],
      },
      {
        key: "beta",
        facts: [
          publicFact("Beta's market bell cracked this morning at the stall."),
        ],
        actions: [
          {
            id: "beta-bell",
            input: "Check the cracked market bell at the stall this morning.",
            script: [
              narrative("The stallholder taps the cracked bell once.", []),
            ],
            visibleFacts: [
              "Beta's market bell cracked this morning at the stall.",
            ],
            forbiddenFacts: [
              "The blue thread in Alpha's pouch came from the north loom.",
            ],
          },
        ],
      },
    ],
    expected: {
      state: [
        { session: "alpha", path: "state.facts.length", equals: 1 },
        { session: "beta", path: "state.facts.length", equals: 1 },
      ],
      factTexts: {
        alpha: ["The blue thread in Alpha's pouch came from the north loom."],
        beta: ["Beta's market bell cracked this morning at the stall."],
      },
      revisionDelta: { alpha: 1, beta: 1 },
      choices: { "alpha-thread": 0, "beta-bell": 0 },
      requestCounts: { "alpha-thread": 1, "beta-bell": 1 },
      toolCalls: { alpha: 0, beta: 0 },
    },
    unsupported: [],
  },
  {
    id: "old-memory-recall",
    title: "Earlier turn facts stay available after a later action",
    fixture: "legacy",
    startingState: {
      summary:
        "Mara already left the route sketch with Oren before the first frost; the fact is older than this turn.",
    },
    visibleFacts: [
      "Mara left the route sketch with Oren before the first frost.",
    ],
    forbiddenFacts: ["Nessa keeps the route sketch ledger under her counter."],
    sessions: [
      {
        key: "main",
        facts: [
          publicFact(
            "Mara left the route sketch with Oren before the first frost.",
            "2026-01-01T00:00:00.000Z",
          ),
          privateFact(
            "Nessa keeps the route sketch ledger under her counter.",
            NESSA,
          ),
        ],
        actions: [
          {
            id: "leave-sketch",
            input: "Leave the route sketch with Oren under the counter.",
            script: [
              narrative("Oren sets the sketch under the counter.", [
                {
                  type: "ADD_FACT",
                  text: "The route sketch is stored under Oren's counter.",
                },
              ]),
            ],
          },
          {
            id: "recall-sketch",
            input:
              "Ask Oren in Hearthvale about the route sketch under the counter.",
            script: [narrative("Oren returns with the same route sketch.", [])],
            visibleFacts: [
              "Mara left the route sketch with Oren before the first frost.",
              "The route sketch is stored under Oren's counter.",
            ],
          },
        ],
      },
    ],
    expected: {
      state: [
        { session: "main", path: "state.facts.length", equals: 3 },
        {
          session: "main",
          path: "state.facts.2.text",
          equals: "The route sketch is stored under Oren's counter.",
        },
      ],
      factTexts: {
        main: [
          "Mara left the route sketch with Oren before the first frost.",
          "Nessa keeps the route sketch ledger under her counter.",
          "The route sketch is stored under Oren's counter.",
        ],
      },
      revisionDelta: { main: 2 },
      choices: { "leave-sketch": 0, "recall-sketch": 0 },
      requestCounts: { "leave-sketch": 1, "recall-sketch": 1 },
      toolCalls: { main: 0 },
    },
    unsupported: ["long_term_memory_quality"],
  },
  {
    id: "save-restore",
    title: "Exported save restores state and history before a follow-up turn",
    fixture: "legacy",
    startingState: {
      summary: "Mara is at Reedbridge with a signed route sketch and 30 coin.",
    },
    visibleFacts: ["The route sketch was signed at the Reedbridge crossing."],
    forbiddenFacts: [
      "Nessa keeps the route sketch ledger at the Reedbridge crossing.",
    ],
    sessions: [
      {
        key: "main",
        facts: [
          publicFact("The route sketch was signed at the Reedbridge crossing."),
          privateFact(
            "Nessa keeps the route sketch ledger at the Reedbridge crossing.",
            NESSA,
          ),
        ],
        actions: [
          {
            id: "file-sketch",
            input: "Leave the signed route sketch at the Reedbridge crossing.",
            script: [
              narrative("The signed route sketch is filed at the crossing.", [
                {
                  type: "ADD_FACT",
                  text: "The signed route sketch is filed at the Reedbridge crossing.",
                },
              ]),
            ],
          },
        ],
      },
    ],
    expected: {
      state: [
        { session: "main", path: "state.resources.coin", equals: 30 },
        { session: "main", path: "state.facts.length", equals: 3 },
      ],
      factTexts: {
        main: [
          "The route sketch was signed at the Reedbridge crossing.",
          "Nessa keeps the route sketch ledger at the Reedbridge crossing.",
          "The signed route sketch is filed at the Reedbridge crossing.",
        ],
      },
      revisionDelta: { main: 1 },
      choices: { "file-sketch": 0 },
      requestCounts: { "file-sketch": 1, "post-restore-recall": 1 },
      toolCalls: { main: 0 },
    },
    restore: {
      session: "main",
      followUp: {
        id: "post-restore-recall",
        input:
          "Ask Oren whether the signed route sketch is still filed at the crossing.",
        script: [narrative("Oren confirms the sketch is still filed.", [], [])],
        visibleFacts: [
          "The route sketch was signed at the Reedbridge crossing.",
          "The signed route sketch is filed at the Reedbridge crossing.",
        ],
        forbiddenFacts: [
          "Nessa keeps the route sketch ledger at the Reedbridge crossing.",
        ],
      },
    },
    unsupported: [],
  },
  {
    id: "failure-repair-retry",
    title:
      "Domain rejections repair cleanly and failed JSON runs leave state intact for retry",
    fixture: "legacy",
    startingState: {
      summary:
        "Mara is at the Hearthvale notice board with the rain-marked parcel and 30 coin.",
    },
    visibleFacts: [
      "The parcel beside the Hearthvale notice board is rain-marked.",
    ],
    forbiddenFacts: [
      "Nessa keeps the notice board parcel ledger under her counter.",
    ],
    sessions: [
      {
        key: "main",
        facts: [
          publicFact(
            "The parcel beside the Hearthvale notice board is rain-marked.",
          ),
          privateFact(
            "Nessa keeps the notice board parcel ledger under her counter.",
            NESSA,
          ),
        ],
        actions: [
          {
            id: "domain-reject-then-repair",
            input:
              "Check the rain-marked parcel beside the Hearthvale notice board.",
            script: [
              narrative("Mana surges from the parcel.", [
                {
                  type: "RESOURCE_CHANGE",
                  target: "mana",
                  operation: "ADD",
                  value: 5,
                },
              ]),
              narrative("The rain-marked parcel holds one legible tag.", [
                { type: "ADD_FACT", text: "The parcel tag is legible." },
              ]),
            ],
          },
          {
            id: "json-syntax-fail",
            input: "Inspect the weathered notice board beside the road.",
            expectedStatus: "failed",
            script: [
              { kind: "raw", text: "{not valid json" },
              { kind: "raw", text: "{still not valid json" },
              { kind: "raw", text: "{exhausted repair json" },
            ],
          },
          {
            id: "retry-after-failure",
            input: "Inspect the weathered notice board beside the road.",
            script: [
              narrative("The weathered notice board lists a courier delay.", [
                {
                  type: "ADD_FACT",
                  text: "The notice board lists a courier delay.",
                },
              ]),
            ],
          },
        ],
      },
    ],
    expected: {
      state: [
        { session: "main", path: "state.resources.coin", equals: 30 },
        { session: "main", path: "state.facts.length", equals: 4 },
        {
          session: "main",
          path: "state.facts.2.text",
          equals: "The parcel tag is legible.",
        },
        {
          session: "main",
          path: "state.facts.3.text",
          equals: "The notice board lists a courier delay.",
        },
      ],
      factTexts: {
        main: [
          "The parcel beside the Hearthvale notice board is rain-marked.",
          "Nessa keeps the notice board parcel ledger under her counter.",
          "The parcel tag is legible.",
          "The notice board lists a courier delay.",
        ],
      },
      revisionDelta: { main: 2 },
      choices: {
        "domain-reject-then-repair": 0,
        "retry-after-failure": 0,
      },
      requestCounts: {
        "domain-reject-then-repair": 2,
        "json-syntax-fail": 3,
        "retry-after-failure": 1,
      },
      toolCalls: { main: 0 },
    },
    unsupported: [],
  },
];

export function readRuntimeVersions(
  packageJson = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ),
) {
  const dependencies = packageJson.dependencies ?? {};
  const devDependencies = packageJson.devDependencies ?? {};
  return {
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    adapters: {
      ai: dependencies.ai ?? null,
      "@ai-sdk/google": dependencies["@ai-sdk/google"] ?? null,
      "@ai-sdk/openai-compatible":
        dependencies["@ai-sdk/openai-compatible"] ?? null,
      "@openrouter/ai-sdk-provider":
        dependencies["@openrouter/ai-sdk-provider"] ?? null,
      zod: dependencies.zod ?? null,
    },
    build: {
      vite: devDependencies.vite ?? null,
      typescript: devDependencies.typescript ?? null,
    },
  };
}

function providerResponse(script, index) {
  const usage = script.usage ?? DEFAULT_USAGE;
  const payload =
    script.kind === "tool"
      ? {
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    index: 0,
                    id: `call-${index}`,
                    type: "function",
                    function: {
                      name: script.name,
                      arguments: JSON.stringify(script.args ?? {}),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }
      : script.kind === "raw"
        ? {
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: script.text,
                },
                finish_reason: script.finishReason ?? "stop",
              },
            ],
          }
        : {
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: narratorWireText(
                    JSON.stringify({
                      narrative: script.narrative,
                      effects: script.effects ?? [],
                      choices: script.choices ?? [],
                      world: null,
                      questProposal: null,
                    }),
                  ),
                },
                finish_reason: "stop",
              },
            ],
          };
  return new Response(
    JSON.stringify({
      id: `phase-zero-${index}`,
      object: "chat.completion",
      created: 1,
      model: MODEL,
      usage: {
        prompt_tokens: usage.input,
        completion_tokens: usage.output,
        total_tokens: usage.input + usage.output,
      },
      ...payload,
    }),
    { headers: JSON_HEADERS },
  );
}

async function waitForRun(db, sessionId, requestId) {
  let run;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    run = db.getRun(sessionId, requestId);
    if (run && run.status !== "running") return run;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(
    `Run ${requestId} did not finish after 200 event-loop turns.`,
  );
}

function sessionFacts(facts) {
  return facts.map((entry, index) => ({
    id: `phase-zero-fact-${index + 1}`,
    text: entry.text,
    visibility: entry.visibility ?? "public",
    knownBy: [...(entry.knownBy ?? [])],
    ...(entry.revealableTo === undefined
      ? {}
      : { revealableTo: [...entry.revealableTo] }),
    createdAt: entry.createdAt ?? "2026-02-01T00:00:00.000Z",
    source: "story",
  }));
}

function seedFacts(db, sessionId, facts) {
  const session = db.getSession(sessionId);
  if (!session) throw new Error(`Session ${sessionId} hilang setelah dibuat.`);
  if (!facts.length) return session;
  return db.updateSession(
    sessionId,
    { state: { ...session.state, facts: sessionFacts(facts) } },
    session.revision,
  );
}

function actionObservation({
  action,
  requestId,
  startStatus,
  run,
  before,
  after,
  history,
  telemetry,
  usage,
  requests,
  requestLatenciesMs,
  unconsumedScripts,
  error,
}) {
  const workKind = action.work?.kind ?? "turn";
  return {
    id: action.id,
    workKind,
    input: action.input ?? null,
    expectedStatus: action.expectedStatus ?? "committed",
    ...(action.visibleFacts === undefined
      ? {}
      : { visibleFacts: action.visibleFacts }),
    ...(action.forbiddenFacts === undefined
      ? {}
      : { forbiddenFacts: action.forbiddenFacts }),
    requestId,
    startStatus: startStatus ?? null,
    status: run?.status ?? "failed",
    error: error ?? run?.error ?? null,
    revisionBefore: before.revision,
    revisionAfter: after?.revision ?? null,
    stateBefore: before.state,
    stateAfter: after?.state ?? null,
    requests,
    requestLatenciesMs,
    unconsumedScripts,
    telemetry: telemetry ?? null,
    usage: usage ?? null,
    run: run ?? null,
    result: run?.result ?? null,
    history,
  };
}

async function executeAction({
  db,
  turnApi,
  sessionId,
  action,
  requestId,
  providerKey,
}) {
  const before = db.getSession(sessionId);
  if (!before) throw new Error(`Session ${sessionId} tidak ditemukan.`);
  const work = action.work ?? { kind: "turn", input: action.input };
  const scripts = work.kind === "turn" ? [...(action.script ?? [])] : [];
  const requests = [];
  const requestLatenciesMs = [];
  let scriptIndex = 0;
  const originalFetch = globalThis.fetch;
  if (work.kind === "turn") {
    globalThis.fetch = async (input, init) => {
      const started = performance.now();
      let bodyText = typeof init?.body === "string" ? init.body : undefined;
      if (bodyText === undefined && init?.body instanceof Uint8Array) {
        bodyText = new TextDecoder().decode(init.body);
      }
      if (
        bodyText === undefined &&
        input &&
        typeof input.clone === "function"
      ) {
        bodyText = await input.clone().text();
      }
      const body = bodyText ? JSON.parse(bodyText) : undefined;
      requests.push(body);
      const script = scripts[scriptIndex];
      if (!script) {
        throw new Error(
          `Phase-zero case ${action.id} received an unexpected provider request.`,
        );
      }
      scriptIndex += 1;
      const response = providerResponse(script, scriptIndex);
      requestLatenciesMs.push(
        Number(Math.max(0.001, performance.now() - started).toFixed(3)),
      );
      return response;
    };
  }
  try {
    const input = {
      sessionId,
      requestId,
      expectedRevision: before.revision,
      work,
      ...(work.kind === "turn" ? { providerKey } : {}),
    };
    const startedRun = turnApi.startSessionRun(db, input);
    const run = await waitForRun(db, sessionId, requestId);
    return actionObservation({
      action,
      requestId,
      startStatus: startedRun.status,
      run,
      before,
      after: db.getSession(sessionId),
      history: db.getHistory(sessionId),
      telemetry:
        work.kind === "turn"
          ? db.getContextTelemetry(sessionId, requestId)
          : null,
      usage:
        work.kind === "turn" ? db.getUsageSummary(sessionId, requestId) : null,
      requests,
      requestLatenciesMs,
      unconsumedScripts: scripts.length - scriptIndex,
    });
  } catch (error) {
    return actionObservation({
      action,
      requestId,
      startStatus: null,
      run: null,
      before,
      after: db.getSession(sessionId),
      history: db.getHistory(sessionId),
      telemetry:
        work.kind === "turn"
          ? db.getContextTelemetry(sessionId, requestId)
          : null,
      usage:
        work.kind === "turn" ? db.getUsageSummary(sessionId, requestId) : null,
      requests,
      requestLatenciesMs,
      unconsumedScripts: scripts.length - scriptIndex,
      error: {
        name: error instanceof Error ? error.name : "Error",
        message: error instanceof Error ? error.message : String(error),
      },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function startCaseSessions(db, fixture, caseDefinition) {
  const gameRevisions = new Map();
  const sessions = [];
  for (const spec of caseDefinition.sessions) {
    const definition = structuredClone(fixture.definition);
    if (typeof caseDefinition.definitionSetup === "function") {
      caseDefinition.definitionSetup(definition);
    }
    const sessionId = `phase-zero-${caseDefinition.id}-${spec.key}`;
    const input = {
      definition,
      ai: { provider: PROVIDER, model: MODEL },
      sessionId,
    };
    if (gameRevisions.has(definition.id)) {
      input.expectedGameRevision = gameRevisions.get(definition.id);
    }
    const started = db.startSessionForDefinition(input);
    gameRevisions.set(definition.id, started.game.revision);
    const seeded = seedFacts(db, sessionId, spec.facts ?? []);
    sessions.push({
      key: spec.key,
      sessionId,
      spec,
      initial: {
        revision: seeded.revision,
        state: structuredClone(seeded.state),
        nextSequence: seeded.nextSequence,
      },
      actions: [],
    });
  }
  return sessions;
}

export async function runPhaseZeroCase({
  databaseApi,
  turnApi,
  fixture,
  caseDefinition,
  providerKey,
  directory = mkdtempSync(
    join(tmpdir(), `fworld-phase-zero-${caseDefinition.id}-`),
  ),
}) {
  const databasePath = join(directory, "data.sqlite");
  const database = new databaseApi.GameDatabase(databasePath);
  const requestPrefix = `phase-zero-${caseDefinition.id}`;
  try {
    const sessions = startCaseSessions(database, fixture, caseDefinition);
    for (const session of sessions) {
      for (const action of session.spec.actions) {
        const observation = await executeAction({
          db: database,
          turnApi,
          sessionId: session.sessionId,
          action,
          requestId: `${requestPrefix}-${session.key}-${action.id}`,
          providerKey,
        });
        session.actions.push(observation);
        if (observation.status !== (action.expectedStatus ?? "committed"))
          break;
      }
    }

    let restore = null;
    if (caseDefinition.restore) {
      const source = sessions.find(
        (entry) => entry.key === caseDefinition.restore.session,
      );
      if (!source) {
        throw new Error(
          `Restore session "${caseDefinition.restore.session}" tidak ada.`,
        );
      }
      const bundle = database.exportSave(source.sessionId);
      const sourceSession = database.getSession(source.sessionId);
      const restoreDirectory = mkdtempSync(
        join(tmpdir(), `fworld-phase-zero-${caseDefinition.id}-restore-`),
      );
      const restoredDatabase = new databaseApi.GameDatabase(
        join(restoreDirectory, "data.sqlite"),
      );
      try {
        const imported = restoredDatabase.importSave(bundle);
        const restoredSession = restoredDatabase.getSession(imported.sessionId);
        const restoredHistory = restoredDatabase.getHistory(imported.sessionId);
        const followUp = caseDefinition.restore.followUp;
        const followUpObservation = followUp
          ? await executeAction({
              db: restoredDatabase,
              turnApi,
              sessionId: imported.sessionId,
              action: followUp,
              requestId: `${requestPrefix}-restore-${followUp.id}`,
              providerKey,
            })
          : null;
        restore = {
          sourceSessionKey: source.key,
          exportedSessionId: source.sessionId,
          importedSessionId: imported.sessionId,
          original: {
            revision: sourceSession?.revision ?? null,
            state: bundle.session.state,
            history: bundle.messages,
          },
          restored: {
            revision: restoredSession.revision,
            state: restoredSession.state,
            history: restoredHistory,
          },
          followUp: followUpObservation,
        };
      } finally {
        restoredDatabase.close();
        rmSync(restoreDirectory, { recursive: true, force: true });
      }
    }

    const observations = {
      caseId: caseDefinition.id,
      fixtureId: fixture.definition.id,
      sessions: sessions.map((session) => ({
        key: session.key,
        sessionId: session.sessionId,
        initial: session.initial,
        final: {
          revision:
            session.actions.at(-1)?.revisionAfter ?? session.initial.revision,
          state: database.getSession(session.sessionId)?.state,
          questState: database.getQuestSessionState(session.sessionId),
          history: database.getHistory(session.sessionId),
        },
        actions: session.actions,
      })),
      restore,
    };
    return evaluatePhaseZeroCase(caseDefinition, observations);
  } finally {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

function readPath(value, path) {
  return path.split(".").reduce((current, key) => {
    if (current === null || current === undefined) return undefined;
    const index = Number(key);
    return current[Number.isInteger(index) ? index : key];
  }, value);
}

function canonical(value) {
  return JSON.stringify(value === undefined ? null : value);
}

function same(expected, actual) {
  return canonical(expected) === canonical(actual);
}

function projectHistory(history) {
  return history.map(({ sequence, role, content, check }) => ({
    sequence,
    role,
    content,
    ...(check === undefined ? {} : { check }),
  }));
}

function traceEvents(observation) {
  return observation?.telemetry?.trace?.events ?? [];
}

// Only recorded classification fields count as evidence. Schema and domain
// rejections are learned from a completed provider response, so they are
// reported from validation events (the accepted one carries classification
// null). Model classifications stay provider-level and never feed these counts.
// A trace without them leaves the category unknown; it is never a measured
// zero.
function classificationMetric(
  count,
  classifiedValidations,
  reason,
  unclassified,
) {
  const denominatorLabel = "validation events with a recorded classification";
  return {
    status: classifiedValidations ? "observed" : "unobserved",
    count: classifiedValidations ? count : null,
    denominator: classifiedValidations || null,
    denominatorLabel,
    rate: classifiedValidations ? count / classifiedValidations : null,
    // Failures outside the instrumented categories stay visible as unknown.
    unclassifiedFailureEvents: unclassified,
    ...(classifiedValidations ? {} : { reason }),
  };
}

function classificationMetrics({ classified, schema, domain, unclassified }) {
  return {
    schema: classificationMetric(
      schema,
      classified,
      "No validation event recorded a classification, so schema failures are unknown rather than zero.",
      unclassified,
    ),
    domain: classificationMetric(
      domain,
      classified,
      "No validation event recorded a classification, so domain failures are unknown rather than zero.",
      unclassified,
    ),
  };
}

function traceMetrics(
  coverage,
  repairDecisions,
  repairAttempts,
  startedAttempts,
  argumentEvents,
  jsonFailures,
  jsonDenominator,
  argumentIncidents,
  argumentDenominator,
  ambiguousValidations,
  ambiguousArguments,
  instrumented,
  toolInstrumented,
  historicalTraces,
) {
  const partial =
    coverage.missingTraces > 0 ||
    coverage.droppedEvents > 0 ||
    coverage.unknownDroppedTraces > 0;
  return {
    traceCoverage: {
      ...coverage,
      status:
        coverage.presentTraces === 0
          ? "unobserved"
          : partial
            ? "partial"
            : "observed",
    },
    jsonSyntaxFailures: {
      status:
        instrumented && jsonDenominator
          ? partial || historicalTraces || ambiguousValidations
            ? "partial"
            : "observed"
          : "unobserved",
      count: instrumented && jsonDenominator ? jsonFailures : null,
      denominator: instrumented && jsonDenominator ? jsonDenominator : null,
      denominatorLabel:
        "versioned validation responses excluding truncation and ambiguous schema failures",
      rate:
        instrumented && jsonDenominator ? jsonFailures / jsonDenominator : null,
      ambiguousHistoricalValidations: ambiguousValidations,
      historicalTraces,
      note: "Includes structured responses; historical traces cannot establish JSON syntax coverage.",
    },
    toolArgumentFailures: {
      status: toolInstrumented ? "partial" : "unobserved",
      count: toolInstrumented ? argumentIncidents : null,
      denominator:
        toolInstrumented && argumentDenominator ? argumentDenominator : null,
      denominatorLabel: "recorded started model attempts, not tool calls",
      rate:
        toolInstrumented && argumentDenominator
          ? argumentIncidents / argumentDenominator
          : null,
      classifiedEvents: argumentEvents,
      ambiguousHistoricalEvents: ambiguousArguments,
      note: "Counts model attempts with at least one invalid-input tool call, once per attempt; tool execution and outcome events are not counted. Multiple invalid calls in one attempt and missing callbacks are not separately measurable.",
    },
    repairDecisions: {
      status:
        coverage.presentTraces === 0
          ? "unobserved"
          : partial
            ? "partial"
            : "observed",
      count: coverage.presentTraces ? repairDecisions : null,
      denominator: null,
      rate: null,
      note: "Decisions are trace events, not necessarily started repair attempts.",
    },
    repairAttempts: {
      status:
        coverage.presentTraces === 0
          ? "unobserved"
          : partial
            ? "partial"
            : "observed",
      count: coverage.presentTraces ? repairAttempts : null,
      denominator: startedAttempts || null,
      denominatorLabel: "recorded started model attempts",
      rate: startedAttempts ? repairAttempts / startedAttempts : null,
    },
  };
}

function runChoices(observation) {
  const result = observation?.run?.result;
  return result && typeof result === "object" && Array.isArray(result.choices)
    ? result.choices
    : null;
}

// ponytail: visibility is checked by exact fact text in the serialized
// request, not by a structured context diff. The fixture facts are unique
// enough for this to be reliable; switch to a context audit if facts become
// generated or share substrings.
function requestText(observation) {
  return observation.requests
    .map((body) => (body === undefined ? "" : JSON.stringify(body)))
    .join("\n");
}

function refusedFacts(observation, facts) {
  const text = requestText(observation);
  return facts.filter((fact) => text.includes(fact));
}

function missingFacts(observation, facts) {
  const text = requestText(observation);
  return facts.filter((fact) => !text.includes(fact));
}

function percentileValue(values, fraction) {
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.max(0, Math.ceil(ordered.length * fraction) - 1)];
}

function summarizeLatency(totalMs, measuredRequests, samplesMs) {
  const ordered = samplesMs
    .filter((value) => typeof value === "number" && Number.isFinite(value))
    .map((value) => Number(value.toFixed(3)));
  const hasSamples = ordered.length > 0;
  return {
    totalMs: measuredRequests ? totalMs : null,
    meanMs: measuredRequests ? totalMs / measuredRequests : null,
    measuredRequests,
    p50: hasSamples ? percentileValue(ordered, 0.5) : null,
    p95: hasSamples ? percentileValue(ordered, 0.95) : null,
    percentileStatus: hasSamples ? "observed" : "unavailable",
    samplesMs: ordered,
    note: "Latency from loopback adapter attempts; not provider or network latency.",
  };
}

export function summarizeTelemetry(observations) {
  const attempts = { started: 0, succeeded: 0, failed: 0 };
  let toolCalls = 0;
  let toolFailures = 0;
  let validationRejections = 0;
  let repairs = 0;
  let requests = 0;
  let succeededRequests = 0;
  let failedRequests = 0;
  let unknownUsageRequests = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let cachedInputTokens = 0;
  let reasoningTokens = 0;
  let inputKnown = 0;
  let outputKnown = 0;
  let totalKnown = 0;
  let cachedKnown = 0;
  let reasoningKnown = 0;
  let latencyMs = 0;
  let latencyKnown = 0;
  const latencySamplesMs = [];
  let runs = 0;
  let failedRuns = 0;
  let classifiedValidations = 0;
  let schemaFailureCount = 0;
  let domainFailureCount = 0;
  let unclassifiedFailureEvents = 0;
  const coverage = {
    presentTraces: 0,
    missingTraces: 0,
    droppedEvents: 0,
    unknownDroppedTraces: 0,
  };
  let unclassifiedValidations = 0;
  let repairAttempts = 0;
  let argumentEvents = 0;
  let jsonFailures = 0;
  let jsonDenominator = 0;
  let ambiguousValidations = 0;
  let argumentIncidents = 0;
  let ambiguousArguments = 0;
  let instrumented = false;
  let toolInstrumented = false;
  let historicalTraces = 0;
  let versionedAttempts = 0;

  for (const observation of observations) {
    runs += 1;
    const isAiRun =
      observation?.workKind === undefined || observation.workKind === "turn";
    if (isAiRun) {
      const trace = observation?.telemetry?.trace;
      const versioned = trace?.version === 1;
      if (versioned) {
        instrumented = true;
        toolInstrumented = true;
      } else {
        historicalTraces += 1;
      }
      if (Array.isArray(trace?.events)) {
        coverage.presentTraces += 1;
        if (Number.isInteger(trace.dropped) && trace.dropped >= 0)
          coverage.droppedEvents += trace.dropped;
        else coverage.unknownDroppedTraces += 1;
      } else {
        coverage.missingTraces += 1;
      }
      if (observation.status !== "committed") failedRuns += 1;
      const usage = observation.usage;
      if (usage) {
        requests += usage.requests;
        succeededRequests += usage.statuses.succeeded;
        failedRequests += usage.statuses.failed;
        unknownUsageRequests += usage.unknownUsageRequests;
        if (usage.inputTokens !== null) {
          inputTokens += usage.inputTokens;
          inputKnown += 1;
        }
        if (usage.outputTokens !== null) {
          outputTokens += usage.outputTokens;
          outputKnown += 1;
        }
        if (usage.totalTokens !== null) {
          totalTokens += usage.totalTokens;
          totalKnown += 1;
        }
        if (usage.cachedInputTokens !== null) {
          cachedInputTokens += usage.cachedInputTokens;
          cachedKnown += 1;
        }
        if (usage.reasoningTokens !== null) {
          reasoningTokens += usage.reasoningTokens;
          reasoningKnown += 1;
        }
        if (usage.latencyMs !== null) {
          latencyMs += usage.latencyMs;
          latencyKnown += usage.requests;
        }
      }
      if (Array.isArray(observation.requestLatenciesMs)) {
        latencySamplesMs.push(...observation.requestLatenciesMs);
      } else if (usage?.requests === 1 && usage.latencyMs !== null) {
        latencySamplesMs.push(usage.latencyMs);
      }
      for (const event of traceEvents(observation)) {
        if (event.classification === "tool_arguments_invalid")
          ambiguousArguments += 1;
        if (event.classification === "tool_arguments_invalid")
          argumentEvents += 1;
        if (event.kind === "model") {
          if (
            versioned &&
            event.status !== "started" &&
            (event.classification === "tool_input_invalid" ||
              event.classification === "tool_arguments_invalid")
          )
            argumentIncidents += 1;
          if (event.status === "started") {
            attempts.started += 1;
            if (versioned) versionedAttempts += 1;
          }
          if (event.status === "started" && event.phase === "repair")
            repairAttempts += 1;
          if (event.status === "succeeded") attempts.succeeded += 1;
          if (event.status === "failed") attempts.failed += 1;
          if (
            event.status === "failed" &&
            (event.classification === undefined ||
              event.classification === null)
          ) {
            unclassifiedFailureEvents += 1;
          }
        } else if (event.kind === "tool") {
          toolCalls += 1;
          if (event.status === "failed") toolFailures += 1;
        } else if (event.kind === "validation") {
          if (event.classification === "schema_invalid")
            ambiguousValidations += 1;
          if (
            versioned &&
            event.classification !== "schema_invalid" &&
            event.classification !== "output_truncated" &&
            Object.hasOwn(event, "classification")
          )
            jsonDenominator += 1;
          if (versioned && event.classification === "json_syntax_invalid")
            jsonFailures += 1;
          if (event.status === "rejected") validationRejections += 1;
          if (Object.hasOwn(event, "classification")) {
            classifiedValidations += 1;
            if (
              [
                "schema_invalid",
                "json_syntax_invalid",
                "response_schema_invalid",
              ].includes(event.classification)
            ) {
              schemaFailureCount += 1;
            }
            if (
              event.classification === "effect_id_invalid" ||
              event.classification === "domain_rejected"
            ) {
              domainFailureCount += 1;
            }
          } else if (event.status === "rejected") {
            unclassifiedValidations += 1;
            unclassifiedFailureEvents += 1;
          }
        } else if (event.kind === "repair") {
          repairs += 1;
        } else if (event.kind === "outcome") {
          if (event.status === "failed" && event.classification === null) {
            unclassifiedFailureEvents += 1;
          }
        }
      }
    } else if (observation.status !== "committed") {
      failedRuns += 1;
    }
  }

  const rate = (failed, total) => (total ? failed / total : null);
  const classifications = classificationMetrics({
    classified: classifiedValidations,
    schema: schemaFailureCount,
    domain: domainFailureCount,
    unclassified: unclassifiedFailureEvents,
  });
  if (
    classifiedValidations &&
    (coverage.missingTraces ||
      coverage.droppedEvents ||
      coverage.unknownDroppedTraces ||
      unclassifiedValidations)
  ) {
    classifications.schema.status = "partial";
    classifications.domain.status = "partial";
  }
  return {
    runs,
    failedRuns,
    attempts,
    requests,
    steps: attempts.started,
    repairs,
    ...traceMetrics(
      coverage,
      repairs,
      repairAttempts,
      attempts.started,
      argumentEvents,
      jsonFailures,
      jsonDenominator,
      argumentIncidents,
      versionedAttempts,
      ambiguousValidations,
      ambiguousArguments,
      instrumented,
      toolInstrumented,
      historicalTraces,
    ),
    repairDecisionRequestRatio: {
      numerator: repairs,
      denominator: requests,
      denominatorLabel: "recorded requests",
      rate: rate(repairs, requests),
      note: "Event-to-request ratio, not the fraction of requests repaired; trace coverage may be partial.",
    },
    validationRejections,
    toolCalls,
    toolFailures: {
      status:
        coverage.presentTraces === 0
          ? "unobserved"
          : coverage.missingTraces ||
              coverage.droppedEvents ||
              coverage.unknownDroppedTraces
            ? "partial"
            : "observed",
      count: toolFailures,
      denominator: toolCalls,
      rate: rate(toolFailures, toolCalls),
    },
    schemaFailures: classifications.schema,
    domainFailures: classifications.domain,
    latency: summarizeLatency(latencyMs, latencyKnown, latencySamplesMs),
    usage: {
      inputTokens: inputKnown ? inputTokens : null,
      outputTokens: outputKnown ? outputTokens : null,
      totalTokens: totalKnown ? totalTokens : null,
      cachedInputTokens: cachedKnown ? cachedInputTokens : null,
      reasoningTokens: reasoningKnown ? reasoningTokens : null,
      unknownUsageRequests,
      source:
        "provider-reported usage from loopback fixtures; not tokenizer estimates",
      unknownFields: [
        ...(inputKnown ? [] : ["inputTokens"]),
        ...(outputKnown ? [] : ["outputTokens"]),
        ...(totalKnown ? [] : ["totalTokens"]),
        ...(cachedKnown ? [] : ["cachedInputTokens"]),
        ...(reasoningKnown ? [] : ["reasoningTokens"]),
      ],
    },
    failureRates: {
      runs: rate(failedRuns, runs),
      attempts: rate(attempts.failed, attempts.started),
      requests: rate(failedRequests, requests),
      repairs: rate(repairs, requests),
      tool: rate(toolFailures, toolCalls),
      schema: classifications.schema.rate,
      domain: classifications.domain.rate,
    },
    requestStatuses: {
      succeeded: succeededRequests,
      failed: failedRequests,
      unknown: unknownUsageRequests,
    },
  };
}

export function evaluatePhaseZeroCase(caseDefinition, observations) {
  const sessions = new Map(
    observations.sessions.map((session) => [session.key, session]),
  );
  const allActions = [
    ...observations.sessions.flatMap((session) =>
      session.actions.map((action) => ({ session, action })),
    ),
    ...(observations.restore?.followUp
      ? [
          {
            session: sessions.get(observations.restore.sourceSessionKey),
            action: observations.restore.followUp,
            restored: true,
          },
        ]
      : []),
  ];
  const stateChecks = [];
  const continuityChecks = [];
  const agencyChecks = [];
  const knowledgeChecks = [];
  const record = (group, id, expected, actual) =>
    group.push({ id, expected, actual, pass: same(expected, actual) });

  for (const session of observations.sessions) {
    const expectedDelta = caseDefinition.expected.revisionDelta?.[session.key];
    if (expectedDelta !== undefined) {
      record(
        stateChecks,
        `${session.key}.revisionDelta`,
        expectedDelta,
        session.final.revision - session.initial.revision,
      );
    }
    const expectedFacts = caseDefinition.expected.factTexts?.[session.key];
    if (expectedFacts) {
      record(
        stateChecks,
        `${session.key}.factTexts`,
        expectedFacts,
        session.final.state.facts.map(({ text }) => text),
      );
    }
    record(
      stateChecks,
      `${session.key}.stateKeys`,
      SESSION_STATE_KEYS,
      Object.keys(session.final.state).sort(),
    );
    for (const key of caseDefinition.expected.forbiddenStateKeys ?? []) {
      record(
        stateChecks,
        `${session.key}.forbiddenState.${key}`,
        undefined,
        session.final.state[key],
      );
    }
  }

  for (const expectation of caseDefinition.expected.state ?? []) {
    const session = sessions.get(expectation.session);
    record(
      stateChecks,
      `${expectation.session}.${expectation.path}`,
      expectation.equals,
      session ? readPath(session.final, expectation.path) : undefined,
    );
  }

  for (const expectation of caseDefinition.expected.questState ?? []) {
    const session = sessions.get(expectation.session);
    record(
      stateChecks,
      `${expectation.session}.questState.${expectation.path}`,
      expectation.equals,
      session
        ? readPath(session.final.questState, expectation.path)
        : undefined,
    );
  }

  for (const expectation of caseDefinition.expected.checks ?? []) {
    const session = sessions.get(expectation.session);
    const checks = (session?.final.history ?? [])
      .map((message) => message.check)
      .filter((check) => check !== undefined);
    record(
      stateChecks,
      `${expectation.session}.check`,
      [expectation.equals],
      checks,
    );
  }

  for (const session of observations.sessions) {
    record(
      continuityChecks,
      `${session.key}.sequenceContiguous`,
      Array.from(
        { length: session.final.history.length },
        (_value, index) => index,
      ),
      session.final.history.map(({ sequence }) => sequence),
    );
    let previousHistory = null;
    for (const action of session.actions) {
      const history = action.history;
      const expectedStatus = action.expectedStatus ?? "committed";
      if (previousHistory) {
        record(
          continuityChecks,
          `${session.key}.${action.id}.historyRetained`,
          projectHistory(previousHistory),
          projectHistory(history.slice(0, previousHistory.length)),
        );
      }
      record(
        continuityChecks,
        `${session.key}.${action.id}.runStatus`,
        expectedStatus,
        action.status,
      );
      if (expectedStatus === "failed") {
        record(
          stateChecks,
          `${session.key}.${action.id}.revisionUnchanged`,
          action.revisionBefore,
          action.revisionAfter,
        );
        record(
          continuityChecks,
          `${session.key}.${action.id}.historyUnchanged`,
          previousHistory?.length ?? 0,
          history.length,
        );
      } else if (action.workKind === "turn") {
        const playerIndex = history.findIndex(
          (message) =>
            message.role === "PLAYER" && message.content === action.input,
        );
        record(
          continuityChecks,
          `${session.key}.${action.id}.playerMessage`,
          true,
          playerIndex >= 0,
        );
        record(
          continuityChecks,
          `${session.key}.${action.id}.narratorFollows`,
          "NARRATOR",
          playerIndex >= 0 ? history[playerIndex + 1]?.role : undefined,
        );
      }
      previousHistory = history;
    }
  }

  for (const { session, action, restored } of allActions) {
    const prefix = restored
      ? `restore.${action.id}`
      : `${session?.key ?? "unknown"}.${action.id}`;
    const expectedStatus = action.expectedStatus ?? "committed";
    if (action.workKind !== "turn") continue;
    const history = action.history ?? [];
    if (expectedStatus === "committed") {
      const playerMessage = history.find(
        (message) =>
          message.role === "PLAYER" && message.content === action.input,
      );
      record(agencyChecks, `${prefix}.playerMessage`, true, !!playerMessage);
      const expectedChoices = caseDefinition.expected.choices?.[action.id] ?? 0;
      const choices = runChoices(action);
      record(
        agencyChecks,
        `${prefix}.choiceCount`,
        expectedChoices,
        choices ? choices.length : null,
      );
    }
    record(
      agencyChecks,
      `${prefix}.actionReachedPrompt`,
      true,
      action.requests.length > 0 && requestText(action).includes(action.input),
    );
    const expectedRequests = caseDefinition.expected.requestCounts?.[action.id];
    if (expectedRequests !== undefined) {
      record(
        agencyChecks,
        `${prefix}.requestCount`,
        expectedRequests,
        action.requests.length,
      );
    }
    const expectedToolCalls =
      caseDefinition.expected.toolCalls?.[
        restored ? observations.restore.sourceSessionKey : session?.key
      ];
    if (expectedToolCalls !== undefined && !restored) {
      const count = traceEvents(action).filter(
        (event) => event.kind === "tool",
      ).length;
      record(agencyChecks, `${prefix}.toolCalls`, expectedToolCalls, count);
    }

    const visible = action.visibleFacts ?? caseDefinition.visibleFacts ?? [];
    const forbidden =
      action.forbiddenFacts ?? caseDefinition.forbiddenFacts ?? [];
    record(
      knowledgeChecks,
      `${prefix}.missingVisibleFacts`,
      [],
      missingFacts(action, visible),
    );
    record(
      knowledgeChecks,
      `${prefix}.leakedForbiddenFacts`,
      [],
      refusedFacts(action, forbidden),
    );
    if (restored && action.stateAfter) {
      record(
        stateChecks,
        `${prefix}.factTexts`,
        caseDefinition.expected.factTexts?.[
          observations.restore.sourceSessionKey
        ] ?? [],
        action.stateAfter.facts.map(({ text }) => text),
      );
      record(
        continuityChecks,
        `${prefix}.sequenceContiguous`,
        Array.from({ length: action.history.length }, (_value, index) => index),
        action.history.map(({ sequence }) => sequence),
      );
    }
  }

  if (observations.restore) {
    const original = observations.restore.original;
    const restored = observations.restore.restored;
    record(stateChecks, "restore.stateEqual", original.state, restored.state);
    record(
      continuityChecks,
      "restore.historyEqual",
      projectHistory(original.history),
      projectHistory(restored.history),
    );
  }

  const telemetry = summarizeTelemetry(allActions.map(({ action }) => action));
  const deterministic = {
    stateCorrectness: {
      checks: stateChecks,
      pass: stateChecks.every((check) => check.pass),
    },
    continuity: {
      checks: continuityChecks,
      pass: continuityChecks.every((check) => check.pass),
    },
    playerAgency: {
      checks: agencyChecks,
      pass: agencyChecks.every((check) => check.pass),
    },
    knowledgeVisibility: {
      checks: knowledgeChecks,
      pass: knowledgeChecks.every((check) => check.pass),
    },
  };
  return {
    id: caseDefinition.id,
    title: caseDefinition.title,
    fixture: caseDefinition.fixture,
    fixtureId: observations.fixtureId,
    sampleCount: allActions.length,
    startingState: caseDefinition.startingState,
    visibleFacts: caseDefinition.visibleFacts ?? [],
    forbiddenFacts: caseDefinition.forbiddenFacts ?? [],
    sessions: observations.sessions.map((session) => ({
      key: session.key,
      initialRevision: session.initial.revision,
      finalRevision: session.final.revision,
      initialFactTexts: session.initial.state.facts.map(({ text }) => text),
      factTexts: session.final.state.facts.map(({ text }) => text),
      historyCount: session.final.history.length,
      actions: session.actions.map((action) => ({
        id: action.id,
        input: action.input,
        status: action.status,
        requests: action.requests.length,
        revisions: [action.revisionBefore, action.revisionAfter],
        visibleFacts: action.visibleFacts ?? caseDefinition.visibleFacts ?? [],
        forbiddenFacts:
          action.forbiddenFacts ?? caseDefinition.forbiddenFacts ?? [],
        error: action.error,
      })),
    })),
    restore: observations.restore
      ? {
          status: "measured",
          stateEqual: same(
            observations.restore.original.state,
            observations.restore.restored.state,
          ),
          historyEqual: same(
            projectHistory(observations.restore.original.history),
            projectHistory(observations.restore.restored.history),
          ),
          followUp: observations.restore.followUp
            ? {
                id: observations.restore.followUp.id,
                status: observations.restore.followUp.status,
                requests: observations.restore.followUp.requests.length,
                revisions: [
                  observations.restore.followUp.revisionBefore,
                  observations.restore.followUp.revisionAfter,
                ],
                error: observations.restore.followUp.error,
              }
            : null,
        }
      : null,
    deterministic,
    unsupported: (caseDefinition.unsupported ?? []).map((behavior) => ({
      behavior,
      status: "unsupported",
      simulated: false,
    })),
    storyLevelScores: {
      status:
        (caseDefinition.unsupported ?? []).length > 0
          ? "unsupported"
          : "not_requested",
      observed: false,
      values: null,
      note: "Story-level scores are not inferred from deterministic checks.",
    },
    humanNarrativeAssessment: {
      status: "unavailable",
      scores: null,
      reviewer: null,
      reviewedAt: null,
      reason:
        "No human reviewer assessed narrative quality in this offline phase-zero run.",
    },
    telemetry,
  };
}

function summarizeSuiteTelemetry(cases) {
  const total = {
    runs: 0,
    failedRuns: 0,
    attempts: { started: 0, succeeded: 0, failed: 0 },
    requests: 0,
    steps: 0,
    repairs: 0,
    validationRejections: 0,
    toolCalls: 0,
    toolFailures: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedInputTokens: 0,
    reasoningTokens: 0,
    inputKnown: 0,
    outputKnown: 0,
    totalKnown: 0,
    cachedKnown: 0,
    reasoningKnown: 0,
    unknownUsageRequests: 0,
    latencyMs: 0,
    latencyKnown: 0,
    latencySamplesMs: [],
    classifiedValidations: 0,
    schemaFailureCount: 0,
    domainFailureCount: 0,
    unclassifiedFailureEvents: 0,
    coverage: {
      presentTraces: 0,
      missingTraces: 0,
      droppedEvents: 0,
      unknownDroppedTraces: 0,
    },
    repairAttempts: 0,
    argumentEvents: 0,
    jsonFailures: 0,
    jsonDenominator: 0,
    argumentIncidents: 0,
    ambiguousValidations: 0,
    ambiguousArguments: 0,
    instrumented: false,
    toolInstrumented: false,
    argumentDenominator: 0,
    historicalTraces: 0,
    partialClassifications: false,
    requestStatuses: { succeeded: 0, failed: 0, unknown: 0 },
  };
  for (const result of cases) {
    const telemetry = result.telemetry;
    total.runs += telemetry.runs;
    total.failedRuns += telemetry.failedRuns;
    total.attempts.started += telemetry.attempts.started;
    total.attempts.succeeded += telemetry.attempts.succeeded;
    total.attempts.failed += telemetry.attempts.failed;
    total.requests += telemetry.requests;
    total.steps += telemetry.steps;
    total.repairs += telemetry.repairs;
    total.validationRejections += telemetry.validationRejections;
    total.toolCalls += telemetry.toolCalls;
    total.toolFailures += telemetry.toolFailures.count;
    total.inputTokens += telemetry.usage.inputTokens ?? 0;
    total.outputTokens += telemetry.usage.outputTokens ?? 0;
    total.totalTokens += telemetry.usage.totalTokens ?? 0;
    total.cachedInputTokens += telemetry.usage.cachedInputTokens ?? 0;
    total.reasoningTokens += telemetry.usage.reasoningTokens ?? 0;
    if (telemetry.usage.inputTokens !== null) total.inputKnown += 1;
    if (telemetry.usage.outputTokens !== null) total.outputKnown += 1;
    if (telemetry.usage.totalTokens !== null) total.totalKnown += 1;
    if (telemetry.usage.cachedInputTokens !== null) total.cachedKnown += 1;
    if (telemetry.usage.reasoningTokens !== null) total.reasoningKnown += 1;
    total.unknownUsageRequests += telemetry.usage.unknownUsageRequests;
    total.requestStatuses.succeeded += telemetry.requestStatuses.succeeded;
    total.requestStatuses.failed += telemetry.requestStatuses.failed;
    total.requestStatuses.unknown += telemetry.requestStatuses.unknown;
    if (telemetry.latency.totalMs !== null) {
      total.latencyMs += telemetry.latency.totalMs;
      total.latencyKnown += telemetry.latency.measuredRequests;
    }
    if (Array.isArray(telemetry.latency.samplesMs)) {
      total.latencySamplesMs.push(...telemetry.latency.samplesMs);
    }
    total.classifiedValidations += telemetry.schemaFailures.denominator ?? 0;
    total.schemaFailureCount += telemetry.schemaFailures.count ?? 0;
    total.domainFailureCount += telemetry.domainFailures.count ?? 0;
    total.unclassifiedFailureEvents +=
      telemetry.schemaFailures.unclassifiedFailureEvents;
    total.coverage.presentTraces += telemetry.traceCoverage.presentTraces;
    total.coverage.missingTraces += telemetry.traceCoverage.missingTraces;
    total.coverage.droppedEvents += telemetry.traceCoverage.droppedEvents;
    total.coverage.unknownDroppedTraces +=
      telemetry.traceCoverage.unknownDroppedTraces;
    total.repairAttempts += telemetry.repairAttempts.count ?? 0;
    total.argumentEvents += telemetry.toolArgumentFailures.classifiedEvents;
    total.jsonFailures += telemetry.jsonSyntaxFailures.count ?? 0;
    total.jsonDenominator += telemetry.jsonSyntaxFailures.denominator ?? 0;
    total.argumentIncidents += telemetry.toolArgumentFailures.count ?? 0;
    total.ambiguousValidations +=
      telemetry.jsonSyntaxFailures.ambiguousHistoricalValidations;
    total.ambiguousArguments +=
      telemetry.toolArgumentFailures.ambiguousHistoricalEvents;
    total.instrumented ||= telemetry.jsonSyntaxFailures.status !== "unobserved";
    total.toolInstrumented ||=
      telemetry.toolArgumentFailures.status !== "unobserved";
    total.argumentDenominator +=
      telemetry.toolArgumentFailures.denominator ?? 0;
    total.historicalTraces += telemetry.jsonSyntaxFailures.historicalTraces;
    if (telemetry.schemaFailures.status !== "observed")
      total.partialClassifications = true;
  }
  const rate = (failed, denominator) =>
    denominator ? failed / denominator : null;
  const classifications = classificationMetrics({
    classified: total.classifiedValidations,
    schema: total.schemaFailureCount,
    domain: total.domainFailureCount,
    unclassified: total.unclassifiedFailureEvents,
  });
  if (total.partialClassifications && total.classifiedValidations) {
    classifications.schema.status = "partial";
    classifications.domain.status = "partial";
  }
  return {
    runs: total.runs,
    failedRuns: total.failedRuns,
    attempts: total.attempts,
    requests: total.requests,
    steps: total.steps,
    repairs: total.repairs,
    ...traceMetrics(
      total.coverage,
      total.repairs,
      total.repairAttempts,
      total.attempts.started,
      total.argumentEvents,
      total.jsonFailures,
      total.jsonDenominator,
      total.argumentIncidents,
      total.argumentDenominator,
      total.ambiguousValidations,
      total.ambiguousArguments,
      total.instrumented,
      total.toolInstrumented,
      total.historicalTraces,
    ),
    repairDecisionRequestRatio: {
      numerator: total.repairs,
      denominator: total.requests,
      denominatorLabel: "recorded requests",
      rate: rate(total.repairs, total.requests),
      note: "Event-to-request ratio, not the fraction of requests repaired; trace coverage may be partial.",
    },
    validationRejections: total.validationRejections,
    toolCalls: total.toolCalls,
    toolFailures: {
      status:
        total.coverage.presentTraces === 0
          ? "unobserved"
          : total.coverage.missingTraces ||
              total.coverage.droppedEvents ||
              total.coverage.unknownDroppedTraces
            ? "partial"
            : "observed",
      count: total.toolFailures,
      denominator: total.toolCalls,
      rate: rate(total.toolFailures, total.toolCalls),
    },
    schemaFailures: classifications.schema,
    domainFailures: classifications.domain,
    usage: {
      inputTokens: total.inputKnown ? total.inputTokens : null,
      outputTokens: total.outputKnown ? total.outputTokens : null,
      totalTokens: total.totalKnown ? total.totalTokens : null,
      cachedInputTokens: total.cachedKnown ? total.cachedInputTokens : null,
      reasoningTokens: total.reasoningKnown ? total.reasoningTokens : null,
      unknownUsageRequests: total.unknownUsageRequests,
      source:
        "provider-reported usage from loopback fixtures; not tokenizer estimates",
      unknownFields: [
        ...(total.inputKnown ? [] : ["inputTokens"]),
        ...(total.outputKnown ? [] : ["outputTokens"]),
        ...(total.totalKnown ? [] : ["totalTokens"]),
        ...(total.cachedKnown ? [] : ["cachedInputTokens"]),
        ...(total.reasoningKnown ? [] : ["reasoningTokens"]),
      ],
    },
    latency: summarizeLatency(
      total.latencyMs,
      total.latencyKnown,
      total.latencySamplesMs,
    ),
    failureRates: {
      runs: rate(total.failedRuns, total.runs),
      attempts: rate(total.attempts.failed, total.attempts.started),
      requests: rate(total.requestStatuses.failed, total.requests),
      repairs: rate(total.repairs, total.requests),
      tool: rate(total.toolFailures, total.toolCalls),
      schema: classifications.schema.rate,
      domain: classifications.domain.rate,
    },
    requestStatuses: total.requestStatuses,
  };
}

export function summarizePhaseZeroSuite(
  cases,
  { runtimeVersions = readRuntimeVersions() } = {},
) {
  const deterministicPass = cases.every((result) =>
    Object.values(result.deterministic).every((group) => group.pass),
  );
  return {
    kind: "phase_zero_named_cases",
    evidenceLabel:
      "Offline loopback adapter fixtures; no live provider request was made. Not provider evidence.",
    provider: {
      id: PROVIDER,
      model: MODEL,
      transport: "loopback fetch fixture",
      realRequests: 0,
    },
    database: {
      kind: "temporary_sqlite",
      isolation: "one temporary directory per case, removed after the case",
      realDataTouched: false,
    },
    runtimeVersions,
    caseCount: cases.length,
    sampleCount: cases.reduce((sum, result) => sum + result.sampleCount, 0),
    fixtureIds: [...new Set(cases.map((result) => result.fixtureId))].sort(),
    deterministicPass,
    cases,
    totals: summarizeSuiteTelemetry(cases),
    humanNarrativeAssessment: {
      status: "unavailable",
      scores: null,
      reviewer: null,
      reviewedAt: null,
      reason:
        "No human reviewer assessed narrative quality in this offline phase-zero run.",
    },
    pricing: {
      status: "unavailable",
      currency: null,
      tariff: null,
      amount: null,
      reason:
        "No dated provider tariff was supplied, so token counts are reported without a price.",
    },
  };
}

export async function runPhaseZeroSuite({
  databaseApi,
  turnApi,
  fixtures,
  providerKey,
  cases = PHASE_ZERO_CASES,
  runtimeVersions,
}) {
  const results = [];
  for (const caseDefinition of cases) {
    const fixture = fixtures.get
      ? fixtures.get(caseDefinition.fixture)
      : fixtures[caseDefinition.fixture];
    if (!fixture) {
      throw new Error(
        `Fixture "${caseDefinition.fixture}" untuk case ${caseDefinition.id} tidak ditemukan.`,
      );
    }
    results.push(
      await runPhaseZeroCase({
        databaseApi,
        turnApi,
        fixture,
        caseDefinition,
        providerKey,
      }),
    );
  }
  return summarizePhaseZeroSuite(results, { runtimeVersions });
}
