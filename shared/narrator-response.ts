import { z } from "zod";

import type { EffectOperation, FactVisibility } from "./types.js";

/**
 * Canonical narrator response contract. The SDK structured-output path and the
 * local parser share this schema; the provider-visible object carries no type,
 * and the parser adds the narrative discriminant after validation.
 */

const OPERATIONS: readonly EffectOperation[] = ["ADD", "SUBTRACT", "SET"];
const VISIBILITIES: readonly FactVisibility[] = ["public", "private"];

const ENTITY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const OperationSchema = z.enum(OPERATIONS);
const VisibilitySchema = z.enum(VISIBILITIES);
const RequiredTextSchema = z.string().trim().min(1);

// The providers used for structured output require every object property in a
// strict schema. Nullable wire fields preserve the narrator's optional domain
// fields while keeping the provider-facing JSON Schema strict-compatible.
const EntityIdSchema = z
  .string()
  .trim()
  .regex(
    ENTITY_ID_PATTERN,
    "Must be 1-128 characters of letters, digits, or . _ : -",
  );
const QuantitySchema = z.number().int().min(1);
const OptionalTextSchema = RequiredTextSchema.nullable();

const AddFactSchema = z.strictObject({
  type: z.literal("ADD_FACT"),
  text: RequiredTextSchema,
  visibility: VisibilitySchema.nullable(),
  knownBy: z.array(RequiredTextSchema).nullable(),
  revealableTo: z.array(RequiredTextSchema).nullable(),
});

const ItemEffectOptions = [
  z.strictObject({
    type: z.literal("ATTRIBUTE_CHANGE"),
    target: RequiredTextSchema,
    operation: OperationSchema,
    value: z.number(),
  }),
  z.strictObject({
    type: z.literal("RESOURCE_CHANGE"),
    target: RequiredTextSchema,
    operation: OperationSchema,
    value: z.number(),
  }),
  z.strictObject({
    type: z.literal("RELATIONSHIP_CHANGE"),
    target: RequiredTextSchema,
    npcId: OptionalTextSchema,
    operation: OperationSchema,
    value: z.number(),
  }),
  z.strictObject({
    type: z.literal("ADD_ITEM"),
    target: RequiredTextSchema,
    quantity: QuantitySchema,
  }),
  z.strictObject({
    type: z.literal("REMOVE_ITEM"),
    target: RequiredTextSchema,
    quantity: QuantitySchema,
  }),
  AddFactSchema,
  z.strictObject({
    type: z.literal("REMOVE_FACT"),
    target: RequiredTextSchema,
  }),
  z.strictObject({
    type: z.literal("DISCOVER_LORE"),
    loreId: RequiredTextSchema,
  }),
  z.strictObject({
    type: z.literal("REVEAL_FACT"),
    factId: RequiredTextSchema,
    npcId: RequiredTextSchema,
  }),
  z.strictObject({
    type: z.literal("SET_FLAG"),
    target: RequiredTextSchema,
    value: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("NPC_PRESENCE"),
    npcId: RequiredTextSchema,
    present: z.boolean(),
  }),
] as const;

const ItemEffectInputSchema = z.discriminatedUnion("type", ItemEffectOptions);

const RegisterNpcSchema = z.strictObject({
  type: z.literal("REGISTER_NPC"),
  id: EntityIdSchema,
  name: RequiredTextSchema.max(100),
  description: RequiredTextSchema.max(500).nullable(),
  personality: z.array(RequiredTextSchema.max(160)).max(6),
  role: RequiredTextSchema.max(120).nullable(),
  goals: z.array(RequiredTextSchema.max(160)).max(6),
});

const RegisterItemSchema = z.strictObject({
  type: z.literal("REGISTER_ITEM"),
  id: EntityIdSchema,
  name: RequiredTextSchema.max(100),
  description: RequiredTextSchema.max(500).nullable(),
  stackable: z.boolean(),
  maxStack: QuantitySchema.nullable(),
  consumable: z.boolean(),
  effects: z.array(ItemEffectInputSchema).max(16),
  tags: z.array(RequiredTextSchema.max(100)).max(8),
  quantity: QuantitySchema,
});

const NpcLifecycleEffectSchema = z.strictObject({
  type: z.literal("NPC_LIFECYCLE_CHANGE"),
  npcId: RequiredTextSchema,
  transition: z.enum(["ALIVE_TO_DEAD", "DEAD_TO_ALIVE"]),
});

const TurnEffectInputSchema = z.discriminatedUnion("type", [
  ...ItemEffectOptions,
  RegisterNpcSchema,
  RegisterItemSchema,
  NpcLifecycleEffectSchema,
]);

function normalizeItemEffect(effect: z.infer<typeof ItemEffectInputSchema>) {
  switch (effect.type) {
    case "ADD_FACT":
      return {
        type: effect.type,
        text: effect.text,
        ...(effect.visibility === null
          ? {}
          : { visibility: effect.visibility }),
        ...(effect.knownBy === null ? {} : { knownBy: effect.knownBy }),
        ...(effect.revealableTo === null
          ? {}
          : { revealableTo: effect.revealableTo }),
      };
    case "RELATIONSHIP_CHANGE":
      return {
        type: effect.type,
        target: effect.target,
        ...(effect.npcId === null ? {} : { npcId: effect.npcId }),
        operation: effect.operation,
        value: effect.value,
      };
    default:
      return effect;
  }
}

function normalizeTurnEffect(effect: z.infer<typeof TurnEffectInputSchema>) {
  switch (effect.type) {
    case "NPC_LIFECYCLE_CHANGE":
      return effect;
    case "REGISTER_NPC":
      return {
        type: effect.type,
        id: effect.id,
        name: effect.name,
        ...(effect.description === null
          ? {}
          : { description: effect.description }),
        personality: effect.personality,
        ...(effect.role === null ? {} : { role: effect.role }),
        goals: effect.goals,
      };
    case "REGISTER_ITEM":
      return {
        type: effect.type,
        id: effect.id,
        name: effect.name,
        ...(effect.description === null
          ? {}
          : { description: effect.description }),
        stackable: effect.stackable,
        ...(effect.maxStack === null ? {} : { maxStack: effect.maxStack }),
        consumable: effect.consumable,
        effects: effect.effects.map(normalizeItemEffect),
        tags: effect.tags,
        quantity: effect.quantity,
      };
    default:
      return normalizeItemEffect(effect);
  }
}

const WorldInputSchema = z.strictObject({
  location: z.string().nullable(),
  locationId: RequiredTextSchema.nullable(),
  time: z.string().nullable(),
  scene: z.string().nullable(),
});

function normalizeWorld(world: z.infer<typeof WorldInputSchema> | null) {
  if (world === null) return undefined;
  const location = world.location?.trim() || undefined;
  const locationId = world.locationId ?? undefined;
  const time = world.time?.trim() || undefined;
  const scene = world.scene?.trim() || undefined;
  if (!location && !locationId && !time && !scene) return undefined;
  return {
    ...(location === undefined ? {} : { location }),
    ...(locationId === undefined ? {} : { locationId }),
    ...(time === undefined ? {} : { time }),
    ...(scene === undefined ? {} : { scene }),
  };
}

const ChoiceSchema = z.strictObject({
  id: RequiredTextSchema,
  label: RequiredTextSchema,
});

const ChoicesSchema = z
  .array(ChoiceSchema)
  .max(3)
  .refine(
    (choices) =>
      new Set(choices.map((choice) => choice.id)).size === choices.length,
    { message: "choice.id must be unique" },
  );
const QuestReferenceNameSchema = RequiredTextSchema.max(200);
const QuestProposalConditionSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("flag"),
    flagName: QuestReferenceNameSchema,
    equals: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("location"),
    locationName: QuestReferenceNameSchema,
  }),
  z.strictObject({
    kind: z.literal("npc_presence"),
    npcName: QuestReferenceNameSchema,
    present: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("npc_lifecycle"),
    npcName: QuestReferenceNameSchema,
    status: z.enum(["alive", "dead"]),
  }),
  z
    .strictObject({
      kind: z.literal("npc_lifecycle_changed"),
      npcName: QuestReferenceNameSchema,
      from: z.enum(["alive", "dead"]),
      to: z.enum(["alive", "dead"]),
    })
    .refine((condition) => condition.from !== condition.to),
  z.strictObject({
    kind: z.literal("attribute"),
    targetName: QuestReferenceNameSchema,
    operator: z.enum(["eq", "gte", "lte"]),
    value: z.number().finite().min(-1_000_000_000).max(1_000_000_000),
  }),
  z.strictObject({
    kind: z.literal("resource"),
    targetName: QuestReferenceNameSchema,
    operator: z.enum(["eq", "gte", "lte"]),
    value: z.number().finite().min(-1_000_000_000).max(1_000_000_000),
  }),
  z.strictObject({
    kind: z.literal("relationship"),
    npcName: QuestReferenceNameSchema,
    relationshipName: QuestReferenceNameSchema,
    operator: z.enum(["eq", "gte", "lte"]),
    value: z.number().finite().min(-1_000_000_000).max(1_000_000_000),
  }),
  z.strictObject({
    kind: z.literal("item_quantity"),
    itemName: QuestReferenceNameSchema,
    operator: z.enum(["eq", "gte", "lte"]),
    quantity: z.number().int().min(0).max(1_000_000),
  }),
  z.strictObject({
    kind: z.literal("fact"),
    factText: RequiredTextSchema.max(2_000),
    present: z.boolean(),
  }),
]);

const QuestProposalObjectiveSchema = z.strictObject({
  description: RequiredTextSchema.max(500),
  condition: QuestProposalConditionSchema,
});

const QuestProposalStageSchema = z.strictObject({
  title: RequiredTextSchema.max(200),
  objectives: z.array(QuestProposalObjectiveSchema).min(1).max(3),
});

export const QuestProposalCandidateSchema = z.strictObject({
  title: RequiredTextSchema.max(200),
  // Verbatim quotes from this turn's player action (required at least once)
  // and narrative. The server checks them; see shared/quest-grounds.ts.
  grounds: z.array(RequiredTextSchema.max(300)).min(1).max(3),
  description: RequiredTextSchema.max(2_000).nullable(),
  stages: z.array(QuestProposalStageSchema).min(1).max(4),
});

export const QuestProposalEnvelopeSchema = z.strictObject({
  questProposal: QuestProposalCandidateSchema.nullable(),
});

export type QuestProposalCandidate = z.infer<
  typeof QuestProposalCandidateSchema
>;

// The player's own words take or drop a quest listed in context.quests. The
// server checks the quote, the id and the quest status before applying it.
export const QuestIntentSchema = z.strictObject({
  type: z.enum(["accept", "abandon"]),
  questId: RequiredTextSchema.max(200),
  quote: RequiredTextSchema.max(300),
});

export type QuestIntent = z.infer<typeof QuestIntentSchema>;

const NarratorResponseInputSchema = z.strictObject({
  narrative: RequiredTextSchema,
  effects: z.array(TurnEffectInputSchema),
  world: WorldInputSchema.nullable(),
  choices: ChoicesSchema,
  // The narrator never authors quest text. "requested" is a one-bit signal that a
  // separate player-visible call should write the proposal; null means no offer.
  questProposal: z.literal("requested").nullable(),
  questIntent: QuestIntentSchema.nullable(),
});

function addMissingOptionalFields(
  raw: unknown,
  fields: readonly string[],
): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }
  const value = { ...raw } as Record<string, unknown>;
  for (const field of fields) {
    if (!Object.hasOwn(value, field)) value[field] = null;
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeItemInput(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  switch (raw.type) {
    case "ADD_FACT":
      return addMissingOptionalFields(raw, [
        "visibility",
        "knownBy",
        "revealableTo",
      ]);
    case "RELATIONSHIP_CHANGE":
      return addMissingOptionalFields(raw, ["npcId"]);
    default:
      return raw;
  }
}

function normalizeEffectInput(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  if (raw.type === "REGISTER_NPC") {
    return addMissingOptionalFields(raw, ["description", "role"]);
  }
  if (raw.type === "REGISTER_ITEM") {
    const item = addMissingOptionalFields(raw, ["description", "maxStack"]);
    if (!isRecord(item)) return item;
    return {
      ...item,
      ...(Array.isArray(item.effects)
        ? { effects: item.effects.map(normalizeItemInput) }
        : {}),
    };
  }
  return normalizeItemInput(raw);
}

function normalizeLegacyInput(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const response = { ...raw };
  if (!Object.hasOwn(response, "effects")) response.effects = [];
  if (!Object.hasOwn(response, "choices")) response.choices = [];
  if (
    !Object.hasOwn(response, "questProposal") ||
    response.questProposal === undefined
  ) {
    response.questProposal = null;
  }
  if (
    !Object.hasOwn(response, "questIntent") ||
    response.questIntent === undefined
  ) {
    response.questIntent = null;
  }
  if (!Object.hasOwn(response, "world") || response.world === undefined) {
    response.world = null;
  }
  if (Array.isArray(response.effects)) {
    response.effects = response.effects.map(normalizeEffectInput);
  }
  if (isRecord(response.world)) {
    response.world = addMissingOptionalFields(response.world, [
      "location",
      "locationId",
      "time",
      "scene",
    ]);
  }
  return response;
}

function normalizeOpeningInput(raw: unknown): unknown {
  const response = normalizeLegacyInput(raw);
  if (!isRecord(response)) return response;
  const opening = { ...response };
  if (Array.isArray(opening.effects)) {
    opening.effects = opening.effects.map(normalizeOpeningEffect);
  }
  return opening;
}

const OpeningEffectSchema = z.strictObject({
  type: z.string().min(1),
  target: OptionalTextSchema,
  operation: OperationSchema.nullable(),
  value: z.union([z.number(), z.boolean()]).nullable(),
  quantity: QuantitySchema.nullable(),
  text: OptionalTextSchema,
  visibility: VisibilitySchema.nullable(),
  knownBy: z.array(RequiredTextSchema).nullable(),
  revealableTo: z.array(RequiredTextSchema).nullable(),
  loreId: OptionalTextSchema,
  factId: OptionalTextSchema,
  npcId: OptionalTextSchema,
  present: z.boolean().nullable(),
  transition: z.enum(["ALIVE_TO_DEAD", "DEAD_TO_ALIVE"]).nullable(),
  id: OptionalTextSchema,
  name: OptionalTextSchema,
  description: OptionalTextSchema,
  personality: z.array(RequiredTextSchema).nullable(),
  role: OptionalTextSchema,
  goals: z.array(RequiredTextSchema).nullable(),
  stackable: z.boolean().nullable(),
  maxStack: QuantitySchema.nullable(),
  consumable: z.boolean().nullable(),
  tags: z.array(RequiredTextSchema).nullable(),
});

const OPENING_EFFECT_FIELDS = [
  "target",
  "operation",
  "value",
  "quantity",
  "text",
  "visibility",
  "knownBy",
  "revealableTo",
  "loreId",
  "factId",
  "npcId",
  "present",
  "transition",
  "id",
  "name",
  "description",
  "personality",
  "role",
  "goals",
  "stackable",
  "maxStack",
  "consumable",
  "tags",
] as const;

function normalizeOpeningEffect(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const filtered: Record<string, unknown> = {
    type: typeof raw.type === "string" ? raw.type : "UNKNOWN",
  };
  for (const field of OPENING_EFFECT_FIELDS) {
    filtered[field] = Object.hasOwn(raw, field)
      ? (raw as Record<string, unknown>)[field]
      : null;
  }
  return filtered;
}

export const NarratorResponseSchema = NarratorResponseInputSchema.transform(
  ({ narrative, effects, world, choices, questProposal, questIntent }) => ({
    narrative,
    effects: effects.map(normalizeTurnEffect),
    world: normalizeWorld(world),
    choices,
    ...(questProposal === null ? {} : { questProposal }),
    ...(questIntent === null ? {} : { questIntent }),
  }),
);

export const NarratorOpeningSchema = z
  .preprocess(
    normalizeOpeningInput,
    z.strictObject({
      narrative: RequiredTextSchema,
      effects: z.array(OpeningEffectSchema),
      world: WorldInputSchema.nullable(),
      choices: ChoicesSchema,
      questProposal: z.null(),
      questIntent: z.null(),
    }),
  )
  .transform(({ narrative, choices }) => ({
    narrative,
    effects: [],
    world: undefined,
    choices,
  }));

export type NarratorChoice = z.infer<typeof ChoiceSchema>;
export type NarratorOutput = z.infer<typeof NarratorResponseSchema>;
// The narrator only signals questProposal "requested"; the candidate text comes
// from the separate player-visible call and is attached by runNarrator.
export type NarratorResponse = NarratorOutput & { type: "narrative" };
export type FinalNarratorResponse = Omit<NarratorResponse, "questProposal"> & {
  questProposal?: QuestProposalCandidate;
};

export function parseNarratorResponseContract(raw: unknown): NarratorOutput {
  return NarratorResponseSchema.parse(normalizeLegacyInput(raw));
}
