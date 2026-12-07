import { sceneParticipants } from "./world.js";
import {
  MAX_PROPOSAL_GROUNDS,
  MAX_PROPOSAL_GROUND_LENGTH,
  type QuestGround,
} from "./quest-grounds.js";
import type {
  GameDefinition,
  NpcLifecycleStatus,
  SessionState,
} from "./types.js";

export const QUEST_DOMAIN_VERSION = 2 as const;
export const QUEST_CATALOG_VERSION = 1 as const;
export const QUEST_DEFINITION_VERSION = 1 as const;
export const MAX_QUESTS_PER_CATALOG = 64;
export const MAX_PROPOSALS_PER_SESSION = 32;
export const MAX_QUESTS_PER_SESSION =
  MAX_QUESTS_PER_CATALOG + MAX_PROPOSALS_PER_SESSION;
export const MAX_STAGES_PER_QUEST = 32;
export const MAX_OBJECTIVES_PER_STAGE = 12;
export const MAX_OBJECTIVES_PER_QUEST = 128;
export const MAX_QUEST_EFFECTS = 16;
export const MAX_QUEST_TEXT = 2_000;
export const MAX_QUEST_DEADLINE_TURNS = 100_000;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PLAYER_ID = "player";
const MAX_NUMBER = 1_000_000_000;

type NumericOperator = "eq" | "gte" | "lte";
type EffectOperation = "add" | "subtract" | "set";

export type QuestStatus =
  "locked" | "available" | "active" | "completed" | "failed" | "abandoned";
export type QuestStageStatus = "locked" | "active" | "completed" | "skipped";

export type QuestCondition =
  | { kind: "flag"; flagId: string; equals: boolean }
  | { kind: "location"; locationId: string }
  | { kind: "npc_presence"; npcId: string; present: boolean }
  | { kind: "npc_lifecycle"; npcId: string; status: NpcLifecycleStatus }
  | {
      kind: "npc_lifecycle_changed";
      npcId: string;
      from: NpcLifecycleStatus;
      to: NpcLifecycleStatus;
    }
  | {
      kind: "attribute" | "resource";
      id: string;
      operator: NumericOperator;
      value: number;
    }
  | {
      kind: "relationship";
      npcId: string;
      relationshipId: string;
      operator: NumericOperator;
      value: number;
    }
  | {
      kind: "item_quantity";
      itemId: string;
      operator: NumericOperator;
      quantity: number;
    }
  | { kind: "fact"; factId: string; present: boolean }
  | { kind: "dialogue_with_npc"; npcId: string }
  | { kind: "signal"; signalId: string };

export type QuestEffect =
  | {
      type: "attribute" | "resource";
      targetId: string;
      operation: EffectOperation;
      value: number;
    }
  | {
      type: "relationship";
      npcId: string;
      relationshipId: string;
      operation: EffectOperation;
      value: number;
    }
  | { type: "flag"; flagId: string; value: boolean }
  | {
      type: "item";
      itemId: string;
      operation: "add" | "remove";
      quantity: number;
    };

export type QuestProvenance =
  | { kind: "authored"; sourceId: string }
  | {
      kind: "proposal";
      sourceEventId: string;
      sequence: number;
      actionEventId?: string;
      proposerNpcId?: string;
      /** Verbatim evidence from the committed turn; absent on legacy proposals. */
      grounds?: QuestGround[];
    };

export interface QuestObjectiveDefinition {
  id: string;
  description: string;
  condition: QuestCondition;
}

export interface QuestStageDefinition {
  id: string;
  title: string;
  requires?: { mode: "all" | "any"; stageIds: string[] };
  excludesStageIds?: string[];
  objectives: QuestObjectiveDefinition[];
}

export interface QuestDefinition {
  version: typeof QUEST_DEFINITION_VERSION;
  revision: number;
  id: string;
  title: string;
  description?: string;
  issuerNpcId?: string;
  sideId?: string;
  exclusiveGroupId?: string;
  prerequisites: string[];
  excludesQuestIds: string[];
  deadline?: { turns: number };
  stages: QuestStageDefinition[];
  completion: { mode: "all" | "any"; stageIds: string[] };
  rewards: QuestEffect[];
  consequences: { failure: QuestEffect[]; abandon: QuestEffect[] };
  provenance: QuestProvenance;
}

export interface QuestCatalog {
  version: typeof QUEST_CATALOG_VERSION;
  revision: number;
  quests: QuestDefinition[];
}

export interface QuestReferenceIndex {
  npcIds: string[];
  itemIds: string[];
  attributeIds: string[];
  resourceIds: string[];
  relationshipIds: string[];
  locationIds: string[];
  factIds: string[];
  flagIds: string[];
  questIds: string[];
}

export interface QuestCanonicalState {
  attributes: Record<string, number>;
  resources: Record<string, number>;
  inventory: Array<{ itemId: string; quantity: number }>;
  relationships: Array<{ npcId: string; values: Record<string, number> }>;
  facts: Array<{ id: string }>;
  world: {
    locationId?: string;
    activeCharacters: string[];
    availableNpcIds: string[];
    npcLifecycle: Record<string, NpcLifecycleStatus>;
    flags: Record<string, boolean>;
  };
}

export interface QuestRuntimeContext {
  sessionId: string;
  sequence: number;
  turnCount: number;
  references: QuestReferenceIndex;
  canonical: QuestCanonicalState;
}

export type QuestCommand =
  | { type: "accept"; questId: string; utterance?: string }
  | { type: "abandon"; questId: string; reason?: string; utterance?: string }
  | {
      type: "switch_side";
      fromQuestId: string;
      toQuestId: string;
      reason?: string;
      utterance?: string;
    };

/** Callers must derive these tagged values from committed data, never raw model claims. */
export type QuestVerifiedEvent =
  | {
      type: "state_committed";
      source: "canonical-state";
      eventId: string;
      sequence: number;
      turnCount: number;
      playerMessageId?: string;
      npcLifecycleCoverage?: "complete";
    }
  | {
      type: "npc_lifecycle_changed";
      source: "canonical-state";
      eventId: string;
      sequence: number;
      turnCount: number;
      parentEventId: string;
      effectIndex: number;
      npcId: string;
      from: NpcLifecycleStatus;
      to: NpcLifecycleStatus;
    }
  | {
      type: "command";
      source: "player";
      eventId: string;
      sequence: number;
      turnCount: number;
      command: QuestCommand;
    }
  | {
      type: "proposal";
      source: "validated-proposal";
      eventId: string;
      sequence: number;
      turnCount: number;
      definition: unknown;
      actionEventId?: string;
      proposerNpcId?: string;
    }
  | {
      type: "dialogue_committed";
      source: "canonical-dialogue";
      eventId: string;
      sequence: number;
      turnCount: number;
      npcId: string;
    }
  | {
      type: "signal_committed";
      source: "trusted-signal";
      eventId: string;
      sequence: number;
      turnCount: number;
      signalId: string;
    };

export interface QuestObjectiveProgress {
  objectiveId: string;
  complete: boolean;
  completedAtSequence?: number;
}

export interface QuestStageProgress {
  stageId: string;
  status: QuestStageStatus;
  objectives: QuestObjectiveProgress[];
  completedAtSequence?: number;
}

export interface QuestProgress {
  questId: string;
  status: QuestStatus;
  stages: QuestStageProgress[];
  acceptedAtSequence?: number;
  acceptedAtTurn?: number;
  acceptedEventId?: string;
  completedAtSequence?: number;
  completedEventId?: string;
  failedAtSequence?: number;
  failedEventId?: string;
  abandonedAtSequence?: number;
  abandonedEventId?: string;
}

export type QuestEventRecord =
  | {
      type: "state_committed";
      source: "canonical-state";
      eventId: string;
      sequence: number;
      turnCount: number;
      playerMessageId?: string;
      npcLifecycleCoverage?: "complete";
    }
  | {
      type: "npc_lifecycle_changed";
      source: "canonical-state";
      eventId: string;
      sequence: number;
      turnCount: number;
      parentEventId: string;
      effectIndex: number;
      npcId: string;
      from: NpcLifecycleStatus;
      to: NpcLifecycleStatus;
    }
  | {
      type: "command";
      source: "player";
      eventId: string;
      sequence: number;
      turnCount: number;
      command: QuestCommand;
    }
  | {
      type: "proposal";
      source: "validated-proposal";
      eventId: string;
      sequence: number;
      turnCount: number;
      definition: QuestDefinition;
    }
  | {
      type: "dialogue_committed";
      source: "canonical-dialogue";
      eventId: string;
      sequence: number;
      turnCount: number;
      npcId: string;
    }
  | {
      type: "signal_committed";
      source: "trusted-signal";
      eventId: string;
      sequence: number;
      turnCount: number;
      signalId: string;
    };

export type QuestOutboxKind = "reward" | "failure" | "abandon";

export interface QuestOutboxEntry {
  id: string;
  eventId: string;
  questId: string;
  kind: QuestOutboxKind;
  sequence: number;
  effects: QuestEffect[];
}
export interface QuestPortableEvent {
  eventRecord: QuestEventRecord;
  runId: string;
  revision: number;
  actor: string;
  visibility: "public" | "private";
  knownBy: string[];
  occurredAt: string;
}

export interface QuestPortableRecords {
  version: 1;
  events: QuestPortableEvent[];
  outboxRecords: QuestOutboxEntry[];
}

export interface QuestSessionState {
  version: typeof QUEST_DOMAIN_VERSION;
  sessionId: string;
  catalogRevision: number;
  definitions: QuestDefinition[];
  progress: QuestProgress[];
  lastSequence: number;
  turnCount: number;
}

export interface QuestReduction {
  session: QuestSessionState;
  eventRecord: QuestEventRecord;
  outboxRecords: QuestOutboxEntry[];
}

export interface QuestProposalSource {
  eventId: string;
  sequence: number;
  actionEventId?: string;
  proposerNpcId?: string;
}

export class QuestDomainError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "QuestDomainError";
    this.code = code;
  }
}

function fail(code: string, message: string): never {
  throw new QuestDomainError(code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) fail("INVALID_SHAPE", `${label} must be an object.`);
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) {
      fail("INVALID_SHAPE", `${label} contains a forbidden key.`);
    }
  }
  return value;
}

function exactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const keys = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!keys.has(key))
      fail("INVALID_SHAPE", `${label}.${key} is unsupported.`);
  }
}

function id(value: unknown, label: string): string {
  if (typeof value !== "string" || !SAFE_ID.test(value)) {
    fail("INVALID_REFERENCE", `${label} is not a safe reference id.`);
  }
  return value;
}
function contextReferenceId(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    fail("INVALID_REFERENCE", `${label} is not a valid session reference id.`);
  }
  return value;
}

function factReferenceId(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    fail("INVALID_REFERENCE", `${label} is not a valid fact reference id.`);
  }
  return value;
}

function transportId(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value !== value.trim() ||
    value.length > 256 ||
    value.includes("\0")
  ) {
    fail("INVALID_REFERENCE", `${label} is invalid.`);
  }
  return value;
}

function text(value: unknown, label: string, max = MAX_QUEST_TEXT): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > max
  ) {
    fail(
      "INVALID_SHAPE",
      `${label} must be non-empty text of at most ${max} characters.`,
    );
  }
  return value;
}

function optionalText(
  value: Record<string, unknown>,
  field: string,
  max = MAX_QUEST_TEXT,
): string | undefined {
  return value[field] === undefined
    ? undefined
    : text(value[field], field, max);
}

function integer(
  value: unknown,
  label: string,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    fail("INVALID_SHAPE", `${label} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function numeric(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    Math.abs(value) > MAX_NUMBER
  ) {
    fail("INVALID_SHAPE", `${label} must be a finite bounded number.`);
  }
  return value;
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean")
    fail("INVALID_SHAPE", `${label} must be boolean.`);
  return value;
}
function lifecycleStatus(value: unknown, label: string): NpcLifecycleStatus {
  if (value !== "alive" && value !== "dead")
    fail("INVALID_SHAPE", `${label} must be alive or dead.`);
  return value;
}

function stringArray(
  value: unknown,
  label: string,
  max: number,
  min = 0,
  parseId: (value: unknown, label: string) => string = id,
): string[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    fail("INVALID_SHAPE", `${label} must contain ${min} to ${max} ids.`);
  }
  const values = value.map((entry, index) =>
    parseId(entry, `${label}[${index}]`),
  );
  if (new Set(values).size !== values.length) {
    fail("INVALID_SHAPE", `${label} contains duplicate ids.`);
  }
  return values;
}

function array(value: unknown, label: string, max: number, min = 0): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    fail("INVALID_SHAPE", `${label} must contain ${min} to ${max} entries.`);
  }
  return value;
}

function numberRecord(value: unknown, label: string): Record<string, number> {
  const source = object(value, label);
  const result: Record<string, number> = {};
  for (const [key, entry] of Object.entries(source)) {
    const safeKey = contextReferenceId(key, `${label} key`);
    result[safeKey] = numeric(entry, `${label}.${safeKey}`);
  }
  return result;
}

function booleanRecord(value: unknown, label: string): Record<string, boolean> {
  const source = object(value, label);
  const result: Record<string, boolean> = {};
  for (const [key, entry] of Object.entries(source)) {
    const safeKey = id(key, `${label} key`);
    result[safeKey] = boolean(entry, `${label}.${safeKey}`);
  }
  return result;
}

function isAllowedReference(
  references: QuestReferenceIndex,
  field: keyof QuestReferenceIndex,
  value: string,
): boolean {
  return references[field].includes(value);
}

function requireReference(
  references: QuestReferenceIndex,
  field: keyof QuestReferenceIndex,
  value: string,
  label: string,
): void {
  if (!isAllowedReference(references, field, value)) {
    fail("INVALID_REFERENCE", `${label} references unknown id "${value}".`);
  }
}

function parseReferenceIndex(raw: unknown): QuestReferenceIndex {
  const value = object(raw, "references");
  const fields = [
    "npcIds",
    "itemIds",
    "attributeIds",
    "resourceIds",
    "relationshipIds",
    "locationIds",
    "factIds",
    "flagIds",
    "questIds",
  ] as const;
  exactKeys(value, fields, "references");
  const result: QuestReferenceIndex = {
    npcIds: stringArray(
      value.npcIds,
      "references.npcIds",
      10_000,
      0,
      contextReferenceId,
    ),
    itemIds: stringArray(
      value.itemIds,
      "references.itemIds",
      10_000,
      0,
      contextReferenceId,
    ),
    attributeIds: stringArray(
      value.attributeIds,
      "references.attributeIds",
      10_000,
      0,
      contextReferenceId,
    ),
    resourceIds: stringArray(
      value.resourceIds,
      "references.resourceIds",
      10_000,
      0,
      contextReferenceId,
    ),
    relationshipIds: stringArray(
      value.relationshipIds,
      "references.relationshipIds",
      10_000,
      0,
      contextReferenceId,
    ),
    locationIds: stringArray(
      value.locationIds,
      "references.locationIds",
      10_000,
    ),
    factIds: stringArray(
      value.factIds,
      "references.factIds",
      100_000,
      0,
      factReferenceId,
    ),
    flagIds: stringArray(value.flagIds, "references.flagIds", 10_000),
    questIds: stringArray(
      value.questIds,
      "references.questIds",
      MAX_QUESTS_PER_SESSION,
    ),
  };
  return result;
}

function mergeIds(...groups: ReadonlyArray<readonly string[]>): string[] {
  return [...new Set(groups.flat())];
}

function parseCanonicalState(
  raw: unknown,
  references: QuestReferenceIndex,
): QuestCanonicalState {
  const value = object(raw, "canonical");
  exactKeys(
    value,
    ["attributes", "resources", "inventory", "relationships", "facts", "world"],
    "canonical",
  );
  const attributes = numberRecord(value.attributes, "canonical.attributes");
  const resources = numberRecord(value.resources, "canonical.resources");
  for (const key of Object.keys(attributes)) {
    requireReference(references, "attributeIds", key, "canonical.attributes");
  }
  for (const key of Object.keys(resources)) {
    requireReference(references, "resourceIds", key, "canonical.resources");
  }
  const inventory = array(value.inventory, "canonical.inventory", 100_000).map(
    (entry, index) => {
      const row = object(entry, `canonical.inventory[${index}]`);
      exactKeys(row, ["itemId", "quantity"], `canonical.inventory[${index}]`);
      const itemId = contextReferenceId(
        row.itemId,
        `canonical.inventory[${index}].itemId`,
      );
      requireReference(references, "itemIds", itemId, "canonical.inventory");
      return {
        itemId,
        quantity: integer(
          row.quantity,
          `canonical.inventory[${index}].quantity`,
          0,
          1_000_000,
        ),
      };
    },
  );
  const relationshipRows = array(
    value.relationships,
    "canonical.relationships",
    100_000,
  ).map((entry, index) => {
    const row = object(entry, `canonical.relationships[${index}]`);
    exactKeys(row, ["npcId", "values"], `canonical.relationships[${index}]`);
    const npcId = contextReferenceId(
      row.npcId,
      `canonical.relationships[${index}].npcId`,
    );
    requireReference(references, "npcIds", npcId, "canonical.relationships");
    const values = numberRecord(
      row.values,
      `canonical.relationships[${index}].values`,
    );
    for (const relationshipId of Object.keys(values)) {
      requireReference(
        references,
        "relationshipIds",
        relationshipId,
        "canonical.relationships",
      );
    }
    return { npcId, values };
  });
  if (
    new Set(relationshipRows.map((entry) => entry.npcId)).size !==
    relationshipRows.length
  ) {
    fail(
      "INVALID_SHAPE",
      "canonical.relationships contains duplicate NPC ids.",
    );
  }
  const facts = array(value.facts, "canonical.facts", 100_000).map(
    (entry, index) => {
      const row = object(entry, `canonical.facts[${index}]`);
      exactKeys(row, ["id"], `canonical.facts[${index}]`);
      const factId = factReferenceId(row.id, `canonical.facts[${index}].id`);
      requireReference(references, "factIds", factId, "canonical.facts");
      return { id: factId };
    },
  );
  if (new Set(facts.map((entry) => entry.id)).size !== facts.length) {
    fail("INVALID_SHAPE", "canonical.facts contains duplicate ids.");
  }
  const world = object(value.world, "canonical.world");
  exactKeys(
    world,
    [
      "locationId",
      "activeCharacters",
      "availableNpcIds",
      "npcLifecycle",
      "flags",
    ],
    "canonical.world",
  );
  const locationId =
    world.locationId === undefined
      ? undefined
      : id(world.locationId, "canonical.world.locationId");
  if (locationId !== undefined)
    requireReference(references, "locationIds", locationId, "canonical.world");
  const activeCharacters = stringArray(
    world.activeCharacters,
    "canonical.world.activeCharacters",
    10_000,
    0,
    contextReferenceId,
  );
  for (const actorId of activeCharacters) {
    if (actorId !== PLAYER_ID)
      requireReference(
        references,
        "npcIds",
        actorId,
        "canonical.world.activeCharacters",
      );
  }
  const availableNpcIds = stringArray(
    world.availableNpcIds,
    "canonical.world.availableNpcIds",
    10_000,
    0,
    contextReferenceId,
  );
  for (const npcId of availableNpcIds) {
    requireReference(
      references,
      "npcIds",
      npcId,
      "canonical.world.availableNpcIds",
    );
  }
  const npcLifecycleRaw =
    world.npcLifecycle === undefined
      ? {}
      : object(world.npcLifecycle, "canonical.world.npcLifecycle");
  const npcLifecycle: Record<string, NpcLifecycleStatus> = {};
  for (const [rawNpcId, status] of Object.entries(npcLifecycleRaw)) {
    const npcId = contextReferenceId(
      rawNpcId,
      "canonical.world.npcLifecycle key",
    );
    requireReference(
      references,
      "npcIds",
      npcId,
      "canonical.world.npcLifecycle",
    );
    npcLifecycle[npcId] = lifecycleStatus(
      status,
      `canonical.world.npcLifecycle.${npcId}`,
    );
  }
  const flags = booleanRecord(world.flags, "canonical.world.flags");
  for (const flagId of Object.keys(flags))
    requireReference(references, "flagIds", flagId, "canonical.world.flags");
  return {
    attributes,
    resources,
    inventory,
    relationships: relationshipRows,
    facts,
    world: {
      ...(locationId === undefined ? {} : { locationId }),
      activeCharacters,
      availableNpcIds,
      npcLifecycle,
      flags,
    },
  };
}

export function parseQuestRuntimeContext(raw: unknown): QuestRuntimeContext {
  const value = object(raw, "quest context");
  exactKeys(
    value,
    ["sessionId", "sequence", "turnCount", "references", "canonical"],
    "quest context",
  );
  const sessionId = transportId(value.sessionId, "quest context.sessionId");
  const sequence = integer(value.sequence, "quest context.sequence");
  const turnCount = integer(value.turnCount, "quest context.turnCount");
  const references = parseReferenceIndex(value.references);
  const canonical = parseCanonicalState(value.canonical, references);
  return { sessionId, sequence, turnCount, references, canonical };
}

export interface QuestRuntimeContextInput {
  sessionId: string;
  sequence: number;
  turnCount?: number;
  game: Pick<
    GameDefinition,
    "attributes" | "resources" | "relationships" | "items" | "npcs" | "worldMap"
  >;
  state: Pick<
    SessionState,
    | "attributes"
    | "resources"
    | "inventory"
    | "relationships"
    | "facts"
    | "world"
  >;
  questIds?: readonly string[];
  knownFactIds?: readonly string[];
}

export function createQuestReferenceIndex(
  game: QuestRuntimeContextInput["game"],
  state?: QuestRuntimeContextInput["state"],
  questIds: readonly string[] = [],
): QuestReferenceIndex {
  return {
    npcIds: game.npcs.map((entry) => entry.id),
    itemIds: mergeIds(
      game.items.map((entry) => entry.id),
      state?.inventory.map((entry) => entry.itemId) ?? [],
    ),
    attributeIds: mergeIds(
      game.attributes.map((entry) => entry.id),
      Object.keys(state?.attributes ?? {}),
    ),
    resourceIds: mergeIds(
      game.resources.map((entry) => entry.id),
      Object.keys(state?.resources ?? {}),
    ),
    relationshipIds: mergeIds(
      game.relationships.map((entry) => entry.id),
      state?.relationships.flatMap((entry) => Object.keys(entry.values)) ?? [],
    ),
    locationIds: mergeIds(
      game.worldMap?.locations.map((entry) => entry.id) ?? [],
      state?.world.locationId === undefined ? [] : [state.world.locationId],
    ),
    factIds: mergeIds(state?.facts.map((entry) => entry.id) ?? []),
    flagIds: mergeIds(
      Object.keys(game.worldMap?.flags ?? {}),
      Object.keys(state?.world.flags ?? {}),
    ),
    questIds: [...questIds],
  };
}

export function createQuestRuntimeContext(
  input: QuestRuntimeContextInput,
): QuestRuntimeContext {
  const state = input.state;
  const worldFlags = state.world.flags ?? {};
  const availableNpcIds = sceneParticipants(
    input.game.worldMap,
    state.world.locationId,
    state.world.npcPresence,
    input.game.npcs.map(({ id }) => id),
    state.world.npcLifecycle,
  ).filter((npcId) => npcId !== PLAYER_ID);
  const references = createQuestReferenceIndex(
    input.game,
    state,
    input.questIds,
  );
  references.factIds = mergeIds(references.factIds, input.knownFactIds ?? []);
  const canonical: QuestCanonicalState = {
    attributes: state.attributes,
    resources: state.resources,
    inventory: state.inventory.map(({ itemId, quantity }) => ({
      itemId,
      quantity,
    })),
    relationships: state.relationships.map(({ npcId, values }) => ({
      npcId,
      values,
    })),
    facts: mergeIds(state.facts.map(({ id: factId }) => factId)).map((id) => ({
      id,
    })),
    world: {
      ...(state.world.locationId === undefined
        ? {}
        : { locationId: state.world.locationId }),
      activeCharacters: state.world.activeCharacters,
      availableNpcIds,
      flags: worldFlags,
      npcLifecycle: state.world.npcLifecycle ?? {},
    },
  };
  return parseQuestRuntimeContext({
    sessionId: input.sessionId,
    sequence: input.sequence,
    turnCount: input.turnCount ?? input.sequence,
    references,
    canonical,
  });
}

function referenceSet(
  references: QuestReferenceIndex,
  key: keyof QuestReferenceIndex,
): Set<string> {
  return new Set(references[key]);
}

function parseCondition(
  raw: unknown,
  references: QuestReferenceIndex,
): QuestCondition {
  const value = object(raw, "objective.condition");
  if (typeof value.kind !== "string")
    fail("INVALID_SHAPE", "objective.condition.kind is required.");
  const operator = (rawOperator: unknown): NumericOperator => {
    if (
      rawOperator !== "eq" &&
      rawOperator !== "gte" &&
      rawOperator !== "lte"
    ) {
      fail("INVALID_SHAPE", "Objective numeric operator is invalid.");
    }
    return rawOperator;
  };
  switch (value.kind) {
    case "flag": {
      exactKeys(value, ["kind", "flagId", "equals"], "objective.condition");
      const flagId = id(value.flagId, "objective.condition.flagId");
      requireReference(references, "flagIds", flagId, "objective.condition");
      return {
        kind: "flag",
        flagId,
        equals: boolean(value.equals, "objective.condition.equals"),
      };
    }
    case "location": {
      exactKeys(value, ["kind", "locationId"], "objective.condition");
      const locationId = id(value.locationId, "objective.condition.locationId");
      requireReference(
        references,
        "locationIds",
        locationId,
        "objective.condition",
      );
      return { kind: "location", locationId };
    }
    case "npc_presence": {
      exactKeys(value, ["kind", "npcId", "present"], "objective.condition");
      const npcId = contextReferenceId(
        value.npcId,
        "objective.condition.npcId",
      );
      requireReference(references, "npcIds", npcId, "objective.condition");
      return {
        kind: "npc_presence",
        npcId,
        present: boolean(value.present, "objective.condition.present"),
      };
    }
    case "npc_lifecycle": {
      exactKeys(value, ["kind", "npcId", "status"], "objective.condition");
      const npcId = contextReferenceId(
        value.npcId,
        "objective.condition.npcId",
      );
      requireReference(references, "npcIds", npcId, "objective.condition");
      return {
        kind: "npc_lifecycle",
        npcId,
        status: lifecycleStatus(value.status, "objective.condition.status"),
      };
    }
    case "npc_lifecycle_changed": {
      exactKeys(value, ["kind", "npcId", "from", "to"], "objective.condition");
      const npcId = contextReferenceId(
        value.npcId,
        "objective.condition.npcId",
      );
      requireReference(references, "npcIds", npcId, "objective.condition");
      const from = lifecycleStatus(value.from, "objective.condition.from");
      const to = lifecycleStatus(value.to, "objective.condition.to");
      if (from === to)
        fail("INVALID_SHAPE", "NPC lifecycle condition must change status.");
      return { kind: "npc_lifecycle_changed", npcId, from, to };
    }
    case "attribute":
    case "resource": {
      exactKeys(
        value,
        ["kind", "id", "operator", "value"],
        "objective.condition",
      );
      const refId = contextReferenceId(value.id, "objective.condition.id");
      const key = value.kind === "attribute" ? "attributeIds" : "resourceIds";
      requireReference(references, key, refId, "objective.condition");
      return {
        kind: value.kind,
        id: refId,
        operator: operator(value.operator),
        value: numeric(value.value, "objective.condition.value"),
      };
    }
    case "relationship": {
      exactKeys(
        value,
        ["kind", "npcId", "relationshipId", "operator", "value"],
        "objective.condition",
      );
      const npcId = contextReferenceId(
        value.npcId,
        "objective.condition.npcId",
      );
      const relationshipId = contextReferenceId(
        value.relationshipId,
        "objective.condition.relationshipId",
      );
      requireReference(references, "npcIds", npcId, "objective.condition");
      requireReference(
        references,
        "relationshipIds",
        relationshipId,
        "objective.condition",
      );
      return {
        kind: "relationship",
        npcId,
        relationshipId,
        operator: operator(value.operator),
        value: numeric(value.value, "objective.condition.value"),
      };
    }
    case "item_quantity": {
      exactKeys(
        value,
        ["kind", "itemId", "operator", "quantity"],
        "objective.condition",
      );
      const itemId = contextReferenceId(
        value.itemId,
        "objective.condition.itemId",
      );
      requireReference(references, "itemIds", itemId, "objective.condition");
      return {
        kind: "item_quantity",
        itemId,
        operator: operator(value.operator),
        quantity: integer(
          value.quantity,
          "objective.condition.quantity",
          0,
          1_000_000,
        ),
      };
    }
    case "fact": {
      exactKeys(value, ["kind", "factId", "present"], "objective.condition");
      const factId = factReferenceId(
        value.factId,
        "objective.condition.factId",
      );
      requireReference(references, "factIds", factId, "objective.condition");
      return {
        kind: "fact",
        factId,
        present: boolean(value.present, "objective.condition.present"),
      };
    }
    case "dialogue_with_npc": {
      exactKeys(value, ["kind", "npcId"], "objective.condition");
      const npcId = contextReferenceId(
        value.npcId,
        "objective.condition.npcId",
      );
      requireReference(references, "npcIds", npcId, "objective.condition");
      return { kind: "dialogue_with_npc", npcId };
    }
    case "signal": {
      exactKeys(value, ["kind", "signalId"], "objective.condition");
      return {
        kind: "signal",
        signalId: id(value.signalId, "objective.condition.signalId"),
      };
    }
    default:
      fail("INVALID_SHAPE", `Unknown objective condition "${value.kind}".`);
  }
}

function parseEffect(
  raw: unknown,
  references: QuestReferenceIndex,
): QuestEffect {
  const value = object(raw, "quest effect");
  if (typeof value.type !== "string")
    fail("INVALID_SHAPE", "quest effect.type is required.");
  const operation = (rawOperation: unknown): EffectOperation => {
    if (
      rawOperation !== "add" &&
      rawOperation !== "subtract" &&
      rawOperation !== "set"
    ) {
      fail("INVALID_SHAPE", "quest effect.operation is invalid.");
    }
    return rawOperation;
  };
  switch (value.type) {
    case "attribute":
    case "resource": {
      exactKeys(
        value,
        ["type", "targetId", "operation", "value"],
        "quest effect",
      );
      const targetId = contextReferenceId(
        value.targetId,
        "quest effect.targetId",
      );
      requireReference(
        references,
        value.type === "attribute" ? "attributeIds" : "resourceIds",
        targetId,
        "quest effect",
      );
      return {
        type: value.type,
        targetId,
        operation: operation(value.operation),
        value: numeric(value.value, "quest effect.value"),
      };
    }
    case "relationship": {
      exactKeys(
        value,
        ["type", "npcId", "relationshipId", "operation", "value"],
        "quest effect",
      );
      const npcId = contextReferenceId(value.npcId, "quest effect.npcId");
      const relationshipId = contextReferenceId(
        value.relationshipId,
        "quest effect.relationshipId",
      );
      requireReference(references, "npcIds", npcId, "quest effect");
      requireReference(
        references,
        "relationshipIds",
        relationshipId,
        "quest effect",
      );
      return {
        type: "relationship",
        npcId,
        relationshipId,
        operation: operation(value.operation),
        value: numeric(value.value, "quest effect.value"),
      };
    }
    case "flag": {
      exactKeys(value, ["type", "flagId", "value"], "quest effect");
      const flagId = id(value.flagId, "quest effect.flagId");
      requireReference(references, "flagIds", flagId, "quest effect");
      return {
        type: "flag",
        flagId,
        value: boolean(value.value, "quest effect.value"),
      };
    }
    case "item": {
      exactKeys(
        value,
        ["type", "itemId", "operation", "quantity"],
        "quest effect",
      );
      const itemId = contextReferenceId(value.itemId, "quest effect.itemId");
      requireReference(references, "itemIds", itemId, "quest effect");
      if (value.operation !== "add" && value.operation !== "remove") {
        fail(
          "INVALID_SHAPE",
          "quest item effect.operation must be add or remove.",
        );
      }
      return {
        type: "item",
        itemId,
        operation: value.operation,
        quantity: integer(
          value.quantity,
          "quest effect.quantity",
          1,
          1_000_000,
        ),
      };
    }
    default:
      fail("INVALID_SHAPE", `Unknown quest effect "${value.type}".`);
  }
}

function parseEffectList(
  raw: unknown,
  label: string,
  references: QuestReferenceIndex,
): QuestEffect[] {
  return array(raw, label, MAX_QUEST_EFFECTS).map((entry) =>
    parseEffect(entry, references),
  );
}

function parseGrounds(raw: unknown, label: string): QuestGround[] {
  return array(raw, label, MAX_PROPOSAL_GROUNDS, 1).map((entry, index) => {
    const value = object(entry, `${label}[${index}]`);
    exactKeys(value, ["source", "quote"], `${label}[${index}]`);
    if (value.source !== "player_action" && value.source !== "narrative") {
      fail(
        "INVALID_SHAPE",
        `${label}[${index}].source must be player_action or narrative.`,
      );
    }
    return {
      source: value.source,
      quote: text(
        value.quote,
        `${label}[${index}].quote`,
        MAX_PROPOSAL_GROUND_LENGTH,
      ),
    };
  });
}

function parseProvenance(
  raw: unknown,
  references: QuestReferenceIndex,
): QuestProvenance {
  const value = object(raw, "quest.provenance");
  if (value.kind === "authored") {
    exactKeys(value, ["kind", "sourceId"], "quest.provenance");
    return {
      kind: "authored",
      sourceId: id(value.sourceId, "quest.provenance.sourceId"),
    };
  }
  if (value.kind === "proposal") {
    exactKeys(
      value,
      [
        "kind",
        "sourceEventId",
        "sequence",
        "actionEventId",
        "proposerNpcId",
        "grounds",
      ],
      "quest.provenance",
    );
    const grounds =
      value.grounds === undefined
        ? undefined
        : parseGrounds(value.grounds, "quest.provenance.grounds");
    const actionEventId =
      value.actionEventId === undefined
        ? undefined
        : id(value.actionEventId, "quest.provenance.actionEventId");
    const proposerNpcId =
      value.proposerNpcId === undefined
        ? undefined
        : contextReferenceId(
            value.proposerNpcId,
            "quest.provenance.proposerNpcId",
          );
    if (proposerNpcId !== undefined)
      requireReference(references, "npcIds", proposerNpcId, "quest.provenance");
    return {
      kind: "proposal",
      sourceEventId: id(value.sourceEventId, "quest.provenance.sourceEventId"),
      sequence: integer(value.sequence, "quest.provenance.sequence"),
      ...(actionEventId === undefined ? {} : { actionEventId }),
      ...(proposerNpcId === undefined ? {} : { proposerNpcId }),
      ...(grounds === undefined ? {} : { grounds }),
    };
  }
  fail("INVALID_SHAPE", "quest.provenance.kind must be authored or proposal.");
}

const DEFINITION_KEYS = [
  "version",
  "revision",
  "id",
  "title",
  "description",
  "issuerNpcId",
  "sideId",
  "exclusiveGroupId",
  "prerequisites",
  "excludesQuestIds",
  "deadline",
  "stages",
  "completion",
  "rewards",
  "consequences",
  "provenance",
] as const;
const PROPOSAL_KEYS = [
  ...DEFINITION_KEYS.filter((key) => key !== "provenance"),
  "grounds",
];

function parseDefinition(
  raw: unknown,
  references: QuestReferenceIndex,
): QuestDefinition {
  const value = object(raw, "quest definition");
  exactKeys(value, DEFINITION_KEYS, "quest definition");
  if (value.version !== QUEST_DEFINITION_VERSION)
    fail("INVALID_VERSION", "Unsupported quest definition version.");
  const revision = integer(value.revision, "quest.revision", 1);
  const questId = id(value.id, "quest.id");
  const title = text(value.title, "quest.title", 200);
  const description = optionalText(value, "description", MAX_QUEST_TEXT);
  const issuerNpcId =
    value.issuerNpcId === undefined
      ? undefined
      : contextReferenceId(value.issuerNpcId, "quest.issuerNpcId");
  if (issuerNpcId !== undefined)
    requireReference(references, "npcIds", issuerNpcId, "quest");
  const sideId =
    value.sideId === undefined ? undefined : id(value.sideId, "quest.sideId");
  const exclusiveGroupId =
    value.exclusiveGroupId === undefined
      ? undefined
      : id(value.exclusiveGroupId, "quest.exclusiveGroupId");
  const prerequisites = stringArray(
    value.prerequisites ?? [],
    "quest.prerequisites",
    MAX_QUESTS_PER_SESSION,
  );
  const excludesQuestIds = stringArray(
    value.excludesQuestIds ?? [],
    "quest.excludesQuestIds",
    MAX_QUESTS_PER_SESSION,
  );
  const knownQuests = referenceSet(references, "questIds");
  for (const prerequisite of prerequisites) {
    if (prerequisite === questId || !knownQuests.has(prerequisite))
      fail(
        "INVALID_REFERENCE",
        `quest.prerequisites references unknown quest "${prerequisite}".`,
      );
  }
  for (const excluded of excludesQuestIds) {
    if (excluded === questId || !knownQuests.has(excluded))
      fail(
        "INVALID_REFERENCE",
        `quest.excludesQuestIds references unknown quest "${excluded}".`,
      );
  }
  let deadline: QuestDefinition["deadline"];
  if (value.deadline !== undefined) {
    const deadlineValue = object(value.deadline, "quest.deadline");
    exactKeys(deadlineValue, ["turns"], "quest.deadline");
    deadline = {
      turns: integer(
        deadlineValue.turns,
        "quest.deadline.turns",
        1,
        MAX_QUEST_DEADLINE_TURNS,
      ),
    };
  }
  const stages = array(
    value.stages,
    "quest.stages",
    MAX_STAGES_PER_QUEST,
    1,
  ).map((entry, index): QuestStageDefinition => {
    const stage = object(entry, `quest.stages[${index}]`);
    exactKeys(
      stage,
      ["id", "title", "requires", "excludesStageIds", "objectives"],
      `quest.stages[${index}]`,
    );
    const stageId = id(stage.id, `quest.stages[${index}].id`);
    const stageTitle = text(stage.title, `quest.stages[${index}].title`, 200);
    let requires: QuestStageDefinition["requires"];
    if (stage.requires !== undefined) {
      const gate = object(stage.requires, `quest.stages[${index}].requires`);
      exactKeys(gate, ["mode", "stageIds"], `quest.stages[${index}].requires`);
      if (gate.mode !== "all" && gate.mode !== "any")
        fail(
          "INVALID_SHAPE",
          `quest.stages[${index}].requires.mode must be all or any.`,
        );
      requires = {
        mode: gate.mode,
        stageIds: stringArray(
          gate.stageIds,
          `quest.stages[${index}].requires.stageIds`,
          MAX_STAGES_PER_QUEST,
          1,
        ),
      };
    }
    const excludesStageIds =
      stage.excludesStageIds === undefined
        ? undefined
        : stringArray(
            stage.excludesStageIds,
            `quest.stages[${index}].excludesStageIds`,
            MAX_STAGES_PER_QUEST,
          );
    const objectives = array(
      stage.objectives,
      `quest.stages[${index}].objectives`,
      MAX_OBJECTIVES_PER_STAGE,
      1,
    ).map((objectiveRaw, objectiveIndex): QuestObjectiveDefinition => {
      const objective = object(
        objectiveRaw,
        `quest.stages[${index}].objectives[${objectiveIndex}]`,
      );
      exactKeys(
        objective,
        ["id", "description", "condition"],
        `quest.stages[${index}].objectives[${objectiveIndex}]`,
      );
      return {
        id: id(
          objective.id,
          `quest.stages[${index}].objectives[${objectiveIndex}].id`,
        ),
        description: text(
          objective.description,
          `quest.stages[${index}].objectives[${objectiveIndex}].description`,
          500,
        ),
        condition: parseCondition(objective.condition, references),
      };
    });
    if (
      new Set(objectives.map((objective) => objective.id)).size !==
      objectives.length
    ) {
      fail(
        "INVALID_SHAPE",
        `quest stage "${stageId}" contains duplicate objective ids.`,
      );
    }
    return {
      id: stageId,
      title: stageTitle,
      ...(requires === undefined ? {} : { requires }),
      ...(excludesStageIds === undefined ? {} : { excludesStageIds }),
      objectives,
    };
  });
  const stageIds = new Set(stages.map((stage) => stage.id));
  if (stageIds.size !== stages.length)
    fail("INVALID_SHAPE", "Quest contains duplicate stage ids.");
  if (
    stages.reduce((sum, stage) => sum + stage.objectives.length, 0) >
    MAX_OBJECTIVES_PER_QUEST
  ) {
    fail(
      "INVALID_SHAPE",
      `Quest exceeds ${MAX_OBJECTIVES_PER_QUEST} objectives.`,
    );
  }
  for (const stage of stages) {
    for (const requiredId of stage.requires?.stageIds ?? []) {
      if (requiredId === stage.id || !stageIds.has(requiredId))
        fail(
          "INVALID_REFERENCE",
          `Stage "${stage.id}" requires unknown or self stage "${requiredId}".`,
        );
    }
    for (const excludedId of stage.excludesStageIds ?? []) {
      if (excludedId === stage.id || !stageIds.has(excludedId))
        fail(
          "INVALID_REFERENCE",
          `Stage "${stage.id}" excludes unknown or self stage "${excludedId}".`,
        );
    }
  }
  assertAcyclicStages(stages);
  const completionValue = object(value.completion, "quest.completion");
  exactKeys(completionValue, ["mode", "stageIds"], "quest.completion");
  if (completionValue.mode !== "all" && completionValue.mode !== "any")
    fail("INVALID_SHAPE", "quest.completion.mode must be all or any.");
  const completionIds = stringArray(
    completionValue.stageIds,
    "quest.completion.stageIds",
    MAX_STAGES_PER_QUEST,
    1,
  );
  for (const stageId of completionIds)
    if (!stageIds.has(stageId))
      fail(
        "INVALID_REFERENCE",
        `quest.completion references unknown stage "${stageId}".`,
      );
  if (stages.some((stage) => (stage.excludesStageIds?.length ?? 0) > 0)) {
    assertReachableStageChoices(stages, completionValue.mode, completionIds);
  }
  const rewards = parseEffectList(
    value.rewards ?? [],
    "quest.rewards",
    references,
  );
  const consequencesValue =
    value.consequences === undefined
      ? {}
      : object(value.consequences, "quest.consequences");
  exactKeys(consequencesValue, ["failure", "abandon"], "quest.consequences");
  const consequences = {
    failure: parseEffectList(
      consequencesValue.failure ?? [],
      "quest.consequences.failure",
      references,
    ),
    abandon: parseEffectList(
      consequencesValue.abandon ?? [],
      "quest.consequences.abandon",
      references,
    ),
  };
  const provenance = parseProvenance(value.provenance, references);
  return {
    version: QUEST_DEFINITION_VERSION,
    revision,
    id: questId,
    title,
    ...(description === undefined ? {} : { description }),
    ...(issuerNpcId === undefined ? {} : { issuerNpcId }),
    ...(sideId === undefined ? {} : { sideId }),
    ...(exclusiveGroupId === undefined ? {} : { exclusiveGroupId }),
    prerequisites,
    excludesQuestIds,
    ...(deadline === undefined ? {} : { deadline }),
    stages,
    completion: { mode: completionValue.mode, stageIds: completionIds },
    rewards,
    consequences,
    provenance,
  };
}

function assertAcyclicStages(stages: readonly QuestStageDefinition[]): void {
  const byId = new Map(stages.map((stage) => [stage.id, stage]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (stageId: string): void => {
    if (visiting.has(stageId))
      fail("INVALID_SHAPE", "Quest stage dependencies contain a cycle.");
    if (visited.has(stageId)) return;
    visiting.add(stageId);
    for (const next of byId.get(stageId)?.requires?.stageIds ?? []) visit(next);
    visiting.delete(stageId);
    visited.add(stageId);
  };
  for (const stage of stages) visit(stage.id);
}

function assertReachableStageChoices(
  stages: readonly QuestStageDefinition[],
  completionMode: "all" | "any",
  completionIds: readonly string[],
): void {
  const byId = new Map(stages.map((stage) => [stage.id, stage]));
  const conflicts = (
    left: QuestStageDefinition,
    right: QuestStageDefinition,
  ): boolean =>
    (left.excludesStageIds?.includes(right.id) ?? false) ||
    (right.excludesStageIds?.includes(left.id) ?? false);
  const dominated = new Set<string>();
  for (let index = 0; index < stages.length; index += 1) {
    const later = stages[index];
    if (later.requires) continue;
    for (const earlier of stages.slice(0, index)) {
      if (earlier.requires || !conflicts(earlier, later)) continue;
      const earlierConditions = earlier.objectives
        .map((objective) => JSON.stringify(objective.condition))
        .sort();
      const laterConditions = later.objectives
        .map((objective) => JSON.stringify(objective.condition))
        .sort();
      if (
        JSON.stringify(earlierConditions) === JSON.stringify(laterConditions) &&
        stages.every(
          (other) =>
            other.id === later.id ||
            !conflicts(earlier, other) ||
            conflicts(later, other),
        )
      ) {
        dominated.add(later.id);
        break;
      }
    }
  }
  let explored = 0;
  const reachable = (mode: "all" | "any", ids: readonly string[]): boolean => {
    const failed = new Set<string>();
    const visit = (selected: Set<string>): boolean => {
      explored += 1;
      if (explored > 100_000)
        fail(
          "INVALID_SHAPE",
          "Quest stage exclusion validation exceeds the complexity limit.",
        );
      const key = [...selected].sort().join("\0");
      if (failed.has(key)) return false;
      const gates = [
        { mode, stageIds: ids },
        ...[...selected].flatMap((stageId) => {
          const gate = byId.get(stageId)?.requires;
          return gate ? [gate] : [];
        }),
      ];
      let choices: string[] | undefined;
      for (const gate of gates) {
        const missing = gate.stageIds.filter(
          (stageId) => !selected.has(stageId),
        );
        if (gate.mode === "any" && missing.length !== gate.stageIds.length)
          continue;
        if (missing.length === 0) continue;
        const candidates = gate.mode === "all" ? [missing[0]] : missing;
        const viable = candidates.filter((candidate) => {
          const stage = byId.get(candidate)!;
          return (
            !dominated.has(candidate) &&
            [...selected].every((other) => !conflicts(stage, byId.get(other)!))
          );
        });
        if (viable.length === 0) {
          failed.add(key);
          return false;
        }
        if (!choices || viable.length < choices.length) choices = viable;
      }
      if (!choices) return true;
      for (const candidate of choices) {
        const next = new Set(selected);
        next.add(candidate);
        if (visit(next)) return true;
      }
      failed.add(key);
      return false;
    };
    return visit(new Set());
  };
  for (const stage of stages) {
    if (dominated.has(stage.id)) continue;
    if (!reachable("all", [stage.id]))
      fail(
        "INVALID_SHAPE",
        `Stage "${stage.id}" has incompatible exclusions and requirements.`,
      );
  }
  if (!reachable(completionMode, completionIds))
    fail(
      "INVALID_SHAPE",
      "Quest completion has incompatible stage exclusions and requirements.",
    );
}

export function parseQuestDefinition(
  raw: unknown,
  references: QuestReferenceIndex,
): QuestDefinition {
  const parsedReferences = parseReferenceIndex(references);
  const refsWithId = {
    ...parsedReferences,
    questIds: mergeIds(parsedReferences.questIds, [
      id(object(raw, "quest definition").id, "quest.id"),
    ]),
  };
  return parseDefinition(raw, refsWithId);
}

export function parseQuestCatalog(
  raw: unknown,
  references: QuestReferenceIndex,
): QuestCatalog {
  const value = object(raw, "quest catalog");
  exactKeys(value, ["version", "revision", "quests"], "quest catalog");
  if (value.version !== QUEST_CATALOG_VERSION)
    fail("INVALID_VERSION", "Unsupported quest catalog version.");
  const revision = integer(value.revision, "quest catalog.revision", 1);
  const rawQuests = array(
    value.quests,
    "quest catalog.quests",
    MAX_QUESTS_PER_CATALOG,
  );
  const ids = rawQuests.map((entry, index) =>
    id(
      object(entry, `quest catalog.quests[${index}]`).id,
      `quest catalog.quests[${index}].id`,
    ),
  );
  if (new Set(ids).size !== ids.length)
    fail("INVALID_SHAPE", "Quest catalog contains duplicate ids.");
  const parsedReferences = parseReferenceIndex(references);
  const questReferences = { ...parsedReferences, questIds: ids };
  const quests = rawQuests.map((entry) =>
    parseDefinition(entry, questReferences),
  );
  assertAcyclicQuestPrerequisites(quests);
  return { version: QUEST_CATALOG_VERSION, revision, quests };
}

function assertAcyclicQuestPrerequisites(
  quests: readonly QuestDefinition[],
): void {
  const byId = new Map(quests.map((quest) => [quest.id, quest]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (questId: string): void => {
    if (visiting.has(questId))
      fail("INVALID_SHAPE", "Quest prerequisites contain a cycle.");
    if (visited.has(questId)) return;
    visiting.add(questId);
    for (const prerequisite of byId.get(questId)?.prerequisites ?? [])
      visit(prerequisite);
    visiting.delete(questId);
    visited.add(questId);
  };
  for (const quest of quests) visit(quest.id);
}

export function parseQuestProposal(
  raw: unknown,
  source: QuestProposalSource,
  context: QuestRuntimeContext,
): QuestDefinition {
  const eventId = id(source.eventId, "proposal.source.eventId");
  const sequence = integer(source.sequence, "proposal.source.sequence");
  const actionEventId =
    source.actionEventId === undefined
      ? undefined
      : id(source.actionEventId, "proposal.source.actionEventId");
  const proposerNpcId =
    source.proposerNpcId === undefined
      ? undefined
      : contextReferenceId(
          source.proposerNpcId,
          "proposal.source.proposerNpcId",
        );
  const runtime = parseQuestRuntimeContext(context);
  if (sequence !== runtime.sequence)
    fail(
      "SEQUENCE_MISMATCH",
      "Proposal sequence must match the canonical state sequence.",
    );
  const references = runtime.references;
  if (proposerNpcId !== undefined) {
    requireReference(references, "npcIds", proposerNpcId, "proposal.source");
    if (!runtime.canonical.world.availableNpcIds.includes(proposerNpcId)) {
      fail(
        "NPC_UNAVAILABLE",
        `Proposal NPC "${proposerNpcId}" is not available in this session state.`,
      );
    }
  }
  const value = object(raw, "quest proposal");
  exactKeys(value, PROPOSAL_KEYS, "quest proposal");
  const issuerNpcId =
    value.issuerNpcId === undefined
      ? undefined
      : contextReferenceId(value.issuerNpcId, "quest.issuerNpcId");
  if (issuerNpcId !== proposerNpcId)
    fail(
      "NPC_UNAVAILABLE",
      "Quest issuer must match the selected proposal speaker.",
    );
  if (issuerNpcId !== undefined) {
    requireReference(references, "npcIds", issuerNpcId, "quest proposal");
    if (!runtime.canonical.world.availableNpcIds.includes(issuerNpcId)) {
      fail(
        "NPC_UNAVAILABLE",
        `Quest issuer "${issuerNpcId}" is not available in this session state.`,
      );
    }
  }
  const questId = id(value.id, "quest.id");
  const definitionInput: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value))
    if (key !== "grounds") definitionInput[key] = field;
  definitionInput.provenance = {
    kind: "proposal",
    sourceEventId: eventId,
    sequence,
    ...(actionEventId === undefined ? {} : { actionEventId }),
    ...(proposerNpcId === undefined ? {} : { proposerNpcId }),
    ...(value.grounds === undefined ? {} : { grounds: value.grounds }),
  };
  const refsWithId = {
    ...references,
    questIds: mergeIds(references.questIds, [questId]),
  };
  return parseDefinition(definitionInput, refsWithId);
}

export function parseQuestCommand(raw: unknown): QuestCommand {
  const value = object(raw, "quest command");
  if (value.type === "accept") {
    exactKeys(value, ["type", "questId", "utterance"], "quest command");
    const utterance = optionalText(value, "utterance", 1_000);
    return {
      type: "accept",
      questId: id(value.questId, "quest command.questId"),
      ...(utterance === undefined ? {} : { utterance }),
    };
  }
  if (value.type === "abandon") {
    exactKeys(
      value,
      ["type", "questId", "reason", "utterance"],
      "quest command",
    );
    const reason = optionalText(value, "reason", 1_000);
    const utterance = optionalText(value, "utterance", 1_000);
    return {
      type: "abandon",
      questId: id(value.questId, "quest command.questId"),
      ...(reason === undefined ? {} : { reason }),
      ...(utterance === undefined ? {} : { utterance }),
    };
  }
  if (value.type === "switch_side") {
    exactKeys(
      value,
      ["type", "fromQuestId", "toQuestId", "reason", "utterance"],
      "quest command",
    );
    const reason = optionalText(value, "reason", 1_000);
    const utterance = optionalText(value, "utterance", 1_000);
    return {
      type: "switch_side",
      fromQuestId: id(value.fromQuestId, "quest command.fromQuestId"),
      toQuestId: id(value.toQuestId, "quest command.toQuestId"),
      ...(reason === undefined ? {} : { reason }),
      ...(utterance === undefined ? {} : { utterance }),
    };
  }
  fail("INVALID_COMMAND", "Unknown quest command.");
}

function makeStageProgress(definition: QuestDefinition): QuestStageProgress[] {
  return definition.stages.map((stage) => ({
    stageId: stage.id,
    status: "locked",
    objectives: stage.objectives.map((objective) => ({
      objectiveId: objective.id,
      complete: false,
    })),
  }));
}

function findProgress(
  state: QuestSessionState,
  questId: string,
): QuestProgress | undefined {
  return state.progress.find((entry) => entry.questId === questId);
}

function findDefinition(
  state: QuestSessionState,
  questId: string,
): QuestDefinition | undefined {
  return state.definitions.find((entry) => entry.id === questId);
}

function makeProgress(definition: QuestDefinition): QuestProgress {
  return {
    questId: definition.id,
    status: "locked",
    stages: makeStageProgress(definition),
  };
}

function questPrerequisitesMet(
  state: QuestSessionState,
  definition: QuestDefinition,
): boolean {
  return definition.prerequisites.every(
    (questId) => findProgress(state, questId)?.status === "completed",
  );
}

function questsConflict(
  left: QuestDefinition,
  right: QuestDefinition,
): boolean {
  return (
    (left.exclusiveGroupId !== undefined &&
      left.exclusiveGroupId === right.exclusiveGroupId) ||
    left.excludesQuestIds.includes(right.id) ||
    right.excludesQuestIds.includes(left.id)
  );
}

function hasBlockingQuest(
  state: QuestSessionState,
  definition: QuestDefinition,
  exceptQuestId?: string,
): boolean {
  return state.progress.some((progress) => {
    if (
      progress.questId === definition.id ||
      progress.questId === exceptQuestId
    )
      return false;
    if (progress.status !== "active" && progress.status !== "completed")
      return false;
    const other = findDefinition(state, progress.questId);
    return other !== undefined && questsConflict(definition, other);
  });
}

export function canSwitchQuest(
  state: QuestSessionState,
  fromQuestId: string,
  toQuestId: string,
  activeCharacters: readonly string[],
): boolean {
  const from = findDefinition(state, fromQuestId);
  const to = findDefinition(state, toQuestId);
  const fromProgress = findProgress(state, fromQuestId);
  const toProgress = findProgress(state, toQuestId);
  return !!(
    from &&
    to &&
    fromQuestId !== toQuestId &&
    fromProgress?.status === "active" &&
    (toProgress?.status === "locked" || toProgress?.status === "available") &&
    from.exclusiveGroupId &&
    from.exclusiveGroupId === to.exclusiveGroupId &&
    questPrerequisitesMet(state, to) &&
    !hasBlockingQuest(state, to, fromQuestId) &&
    (!to.issuerNpcId || activeCharacters.includes(to.issuerNpcId))
  );
}

function refreshOfferStatuses(state: QuestSessionState): void {
  for (const progress of state.progress) {
    if (progress.status !== "locked" && progress.status !== "available")
      continue;
    const definition = findDefinition(state, progress.questId);
    if (!definition)
      fail("INVALID_STATE", `Missing quest definition "${progress.questId}".`);
    progress.status =
      questPrerequisitesMet(state, definition) &&
      !hasBlockingQuest(state, definition)
        ? "available"
        : "locked";
  }
}

export interface CreateQuestSessionInput {
  sessionId: string;
  catalog: unknown;
  context: QuestRuntimeContext;
}

export function createQuestSessionState(
  input: CreateQuestSessionInput,
): QuestSessionState {
  const context = parseQuestRuntimeContext(input.context);
  const sessionId = transportId(input.sessionId, "sessionId");
  if (context.sessionId !== sessionId)
    fail("SESSION_MISMATCH", "Quest context belongs to a different session.");
  const catalog = parseQuestCatalog(input.catalog, context.references);
  const state: QuestSessionState = {
    version: QUEST_DOMAIN_VERSION,
    sessionId,
    catalogRevision: catalog.revision,
    definitions: structuredClone(catalog.quests),
    progress: catalog.quests.map(makeProgress),
    lastSequence: context.sequence,
    turnCount: context.turnCount,
  };
  refreshOfferStatuses(state);
  return state;
}

function parseObjectiveProgress(
  raw: unknown,
  label: string,
): QuestObjectiveProgress {
  const value = object(raw, label);
  exactKeys(value, ["objectiveId", "complete", "completedAtSequence"], label);
  const complete = boolean(value.complete, `${label}.complete`);
  const completedAtSequence =
    value.completedAtSequence === undefined
      ? undefined
      : integer(value.completedAtSequence, `${label}.completedAtSequence`);
  if (complete !== (completedAtSequence !== undefined))
    fail("INVALID_STATE", `${label} completion timestamp is inconsistent.`);
  return {
    objectiveId: id(value.objectiveId, `${label}.objectiveId`),
    complete,
    ...(completedAtSequence === undefined ? {} : { completedAtSequence }),
  };
}

function parseStageProgress(
  raw: unknown,
  definition: QuestStageDefinition,
  label: string,
): QuestStageProgress {
  const value = object(raw, label);
  exactKeys(
    value,
    ["stageId", "status", "objectives", "completedAtSequence"],
    label,
  );
  const stageId = id(value.stageId, `${label}.stageId`);
  if (stageId !== definition.id)
    fail("INVALID_STATE", `${label} does not match its definition.`);
  const status = value.status;
  if (
    status !== "locked" &&
    status !== "active" &&
    status !== "completed" &&
    status !== "skipped"
  ) {
    fail("INVALID_STATE", `${label}.status is invalid.`);
  }
  const objectives = array(
    value.objectives,
    `${label}.objectives`,
    MAX_OBJECTIVES_PER_STAGE,
  ).map((entry, index) =>
    parseObjectiveProgress(entry, `${label}.objectives[${index}]`),
  );
  if (
    objectives.length !== definition.objectives.length ||
    objectives.some(
      (entry, index) => entry.objectiveId !== definition.objectives[index].id,
    )
  ) {
    fail("INVALID_STATE", `${label}.objectives do not match the definition.`);
  }
  const completedAtSequence =
    value.completedAtSequence === undefined
      ? undefined
      : integer(value.completedAtSequence, `${label}.completedAtSequence`);
  if ((status === "completed") !== (completedAtSequence !== undefined))
    fail("INVALID_STATE", `${label} completion timestamp is inconsistent.`);
  if (status === "completed" && objectives.some((entry) => !entry.complete))
    fail("INVALID_STATE", `${label} completed with incomplete objectives.`);
  if (status === "locked" && objectives.some((entry) => entry.complete))
    fail("INVALID_STATE", `${label} has progress before activation.`);
  return {
    stageId,
    status,
    objectives,
    ...(completedAtSequence === undefined ? {} : { completedAtSequence }),
  };
}

function parseProgress(
  raw: unknown,
  definition: QuestDefinition,
  legacy = false,
): QuestProgress {
  const value = object(raw, `progress.${definition.id}`);
  exactKeys(
    value,
    [
      "questId",
      "status",
      "stages",
      "acceptedAtSequence",
      "acceptedAtTurn",
      "acceptedEventId",
      "completedAtSequence",
      "completedEventId",
      "failedAtSequence",
      "failedEventId",
      "abandonedAtSequence",
      "abandonedEventId",
    ],
    `progress.${definition.id}`,
  );
  if (id(value.questId, "progress.questId") !== definition.id)
    fail("INVALID_STATE", "Progress quest id does not match its definition.");
  const status = value.status;
  if (
    status !== "locked" &&
    status !== "available" &&
    status !== "active" &&
    status !== "completed" &&
    status !== "failed" &&
    status !== "abandoned"
  ) {
    fail("INVALID_STATE", `Quest "${definition.id}" has invalid status.`);
  }
  const rawStages = array(
    value.stages,
    `progress.${definition.id}.stages`,
    MAX_STAGES_PER_QUEST,
  );
  if (rawStages.length !== definition.stages.length)
    fail(
      "INVALID_STATE",
      `Quest "${definition.id}" has the wrong number of stages.`,
    );
  const stages = rawStages.map((entry, index) =>
    parseStageProgress(
      entry,
      definition.stages[index],
      `progress.${definition.id}.stages[${index}]`,
    ),
  );
  for (const stage of definition.stages) {
    const own = stages.find((entry) => entry.stageId === stage.id);
    for (const excludedId of stage.excludesStageIds ?? []) {
      const other = stages.find((entry) => entry.stageId === excludedId);
      if (
        (own?.status === "completed" && other?.status !== "skipped") ||
        (other?.status === "completed" && own?.status !== "skipped")
      )
        fail(
          "INVALID_STATE",
          `Quest "${definition.id}" has inconsistent excluded stages.`,
        );
    }
  }
  const acceptedAtSequence =
    value.acceptedAtSequence === undefined
      ? undefined
      : integer(value.acceptedAtSequence, "progress.acceptedAtSequence");
  const acceptedAtTurn =
    value.acceptedAtTurn === undefined
      ? legacy
        ? acceptedAtSequence
        : undefined
      : integer(value.acceptedAtTurn, "progress.acceptedAtTurn");
  const acceptedEventId =
    value.acceptedEventId === undefined
      ? undefined
      : id(value.acceptedEventId, "progress.acceptedEventId");
  const completedAtSequence =
    value.completedAtSequence === undefined
      ? undefined
      : integer(value.completedAtSequence, "progress.completedAtSequence");
  const completedEventId =
    value.completedEventId === undefined
      ? undefined
      : id(value.completedEventId, "progress.completedEventId");
  const failedAtSequence =
    value.failedAtSequence === undefined
      ? undefined
      : integer(value.failedAtSequence, "progress.failedAtSequence");
  const failedEventId =
    value.failedEventId === undefined
      ? undefined
      : id(value.failedEventId, "progress.failedEventId");
  const abandonedAtSequence =
    value.abandonedAtSequence === undefined
      ? undefined
      : integer(value.abandonedAtSequence, "progress.abandonedAtSequence");
  const abandonedEventId =
    value.abandonedEventId === undefined
      ? undefined
      : id(value.abandonedEventId, "progress.abandonedEventId");
  const accepted =
    acceptedAtSequence !== undefined &&
    acceptedAtTurn !== undefined &&
    acceptedEventId !== undefined;
  if (
    (acceptedAtSequence !== undefined) !== (acceptedAtTurn !== undefined) ||
    (acceptedAtSequence !== undefined) !== (acceptedEventId !== undefined)
  )
    fail("INVALID_STATE", "Quest acceptance provenance is incomplete.");
  if (
    (status === "active" ||
      status === "completed" ||
      status === "failed" ||
      status === "abandoned") !== accepted
  ) {
    fail(
      "INVALID_STATE",
      `Quest "${definition.id}" acceptance state is inconsistent.`,
    );
  }
  if (
    (completedAtSequence !== undefined) !== (completedEventId !== undefined) ||
    (failedAtSequence !== undefined) !== (failedEventId !== undefined) ||
    (abandonedAtSequence !== undefined) !== (abandonedEventId !== undefined)
  ) {
    fail("INVALID_STATE", "Quest terminal provenance is incomplete.");
  }
  if (
    (status === "completed") !==
    (completedAtSequence !== undefined && completedEventId !== undefined)
  )
    fail("INVALID_STATE", "Quest completion provenance is inconsistent.");
  if (
    (status === "failed") !==
    (failedAtSequence !== undefined && failedEventId !== undefined)
  )
    fail("INVALID_STATE", "Quest failure provenance is inconsistent.");
  if (
    (status === "abandoned") !==
    (abandonedAtSequence !== undefined && abandonedEventId !== undefined)
  )
    fail("INVALID_STATE", "Quest abandonment provenance is inconsistent.");
  if (status === "locked" || status === "available") {
    if (
      stages.some(
        (stage) =>
          stage.status !== "locked" ||
          stage.objectives.some((objective) => objective.complete),
      )
    ) {
      fail(
        "INVALID_STATE",
        `Unaccepted quest "${definition.id}" contains stage progress.`,
      );
    }
  }
  return {
    questId: definition.id,
    status,
    stages,
    ...(acceptedAtSequence === undefined ? {} : { acceptedAtSequence }),
    ...(acceptedAtTurn === undefined ? {} : { acceptedAtTurn }),
    ...(acceptedEventId === undefined ? {} : { acceptedEventId }),
    ...(completedAtSequence === undefined ? {} : { completedAtSequence }),
    ...(completedEventId === undefined ? {} : { completedEventId }),
    ...(failedAtSequence === undefined ? {} : { failedAtSequence }),
    ...(failedEventId === undefined ? {} : { failedEventId }),
    ...(abandonedAtSequence === undefined ? {} : { abandonedAtSequence }),
    ...(abandonedEventId === undefined ? {} : { abandonedEventId }),
  };
}
export function parseQuestEventRecord(
  raw: unknown,
  references: QuestReferenceIndex,
): QuestEventRecord {
  const value = object(raw, "quest event");
  if (typeof value.type !== "string")
    fail("INVALID_STATE", "Quest event.type is missing.");
  const eventId = id(value.eventId, "quest event.eventId");
  const sequence = integer(value.sequence, "quest event.sequence");
  const turnCount = integer(value.turnCount, "quest event.turnCount");
  switch (value.type) {
    case "state_committed": {
      exactKeys(
        value,
        [
          "type",
          "source",
          "eventId",
          "sequence",
          "turnCount",
          "playerMessageId",
          "npcLifecycleCoverage",
        ],
        "quest event",
      );
      if (value.source !== "canonical-state")
        fail("INVALID_STATE", "State event source is invalid.");
      const playerMessageId =
        value.playerMessageId === undefined
          ? undefined
          : id(value.playerMessageId, "quest event.playerMessageId");
      if (
        value.npcLifecycleCoverage !== undefined &&
        value.npcLifecycleCoverage !== "complete"
      ) {
        fail("INVALID_STATE", "State event lifecycle coverage is invalid.");
      }
      return {
        type: "state_committed",
        source: "canonical-state",
        eventId,
        sequence,
        turnCount,
        ...(playerMessageId === undefined ? {} : { playerMessageId }),
        ...(value.npcLifecycleCoverage === undefined
          ? {}
          : { npcLifecycleCoverage: "complete" as const }),
      };
    }
    case "npc_lifecycle_changed": {
      exactKeys(
        value,
        [
          "type",
          "source",
          "eventId",
          "sequence",
          "turnCount",
          "parentEventId",
          "effectIndex",
          "npcId",
          "from",
          "to",
        ],
        "quest event",
      );
      if (value.source !== "canonical-state")
        fail("INVALID_STATE", "Lifecycle event source is invalid.");
      const npcId = contextReferenceId(value.npcId, "quest event.npcId");
      requireReference(references, "npcIds", npcId, "quest event");
      const from = lifecycleStatus(value.from, "quest event.from");
      const to = lifecycleStatus(value.to, "quest event.to");
      if (from === to)
        fail("INVALID_STATE", "NPC lifecycle event must change status.");
      return {
        type: "npc_lifecycle_changed",
        source: "canonical-state",
        eventId,
        sequence,
        turnCount,
        parentEventId: id(value.parentEventId, "quest event.parentEventId"),
        effectIndex: integer(value.effectIndex, "quest event.effectIndex"),
        npcId,
        from,
        to,
      };
    }
    case "command":
      exactKeys(
        value,
        ["type", "source", "eventId", "sequence", "turnCount", "command"],
        "quest event",
      );
      if (value.source !== "player")
        fail("INVALID_STATE", "Command event source is invalid.");
      return {
        type: "command",
        source: "player",
        eventId,
        sequence,
        turnCount,
        command: parseQuestCommand(value.command),
      };
    case "proposal": {
      exactKeys(
        value,
        ["type", "source", "eventId", "sequence", "turnCount", "definition"],
        "quest event",
      );
      if (value.source !== "validated-proposal")
        fail("INVALID_STATE", "Proposal event source is invalid.");
      const definition = parseQuestDefinition(value.definition, references);
      if (
        definition.provenance.kind !== "proposal" ||
        definition.provenance.sourceEventId !== eventId ||
        definition.provenance.sequence !== sequence
      ) {
        fail(
          "INVALID_STATE",
          "Proposal event provenance does not match its event.",
        );
      }
      return {
        type: "proposal",
        source: "validated-proposal",
        eventId,
        sequence,
        turnCount,
        definition,
      };
    }
    case "dialogue_committed": {
      exactKeys(
        value,
        ["type", "source", "eventId", "sequence", "turnCount", "npcId"],
        "quest event",
      );
      if (value.source !== "canonical-dialogue")
        fail("INVALID_STATE", "Dialogue event source is invalid.");
      const npcId = contextReferenceId(value.npcId, "quest event.npcId");
      requireReference(references, "npcIds", npcId, "quest event");
      return {
        type: "dialogue_committed",
        source: "canonical-dialogue",
        eventId,
        sequence,
        turnCount,
        npcId,
      };
    }
    case "signal_committed": {
      exactKeys(
        value,
        ["type", "source", "eventId", "sequence", "turnCount", "signalId"],
        "quest event",
      );
      if (value.source !== "trusted-signal")
        fail("INVALID_STATE", "Signal event source is invalid.");
      return {
        type: "signal_committed",
        source: "trusted-signal",
        eventId,
        sequence,
        turnCount,
        signalId: id(value.signalId, "quest event.signalId"),
      };
    }
    default:
      fail("INVALID_STATE", `Unknown quest event "${value.type}".`);
  }
}

export function parseQuestOutboxEntry(
  raw: unknown,
  references: QuestReferenceIndex,
): QuestOutboxEntry {
  const value = object(raw, "quest outbox entry");
  exactKeys(
    value,
    ["id", "eventId", "questId", "kind", "sequence", "effects"],
    "quest outbox entry",
  );
  if (
    value.kind !== "reward" &&
    value.kind !== "failure" &&
    value.kind !== "abandon"
  )
    fail("INVALID_STATE", "Quest outbox kind is invalid.");
  const rawId = text(value.id, "quest outbox id", 600);
  if (!/^[A-Za-z0-9._:/-]+$/.test(rawId))
    fail("INVALID_STATE", "Quest outbox id contains invalid characters.");
  const questId = id(value.questId, "quest outbox.questId");
  requireReference(references, "questIds", questId, "quest outbox");
  return {
    id: rawId,
    eventId: id(value.eventId, "quest outbox.eventId"),
    questId,
    kind: value.kind,
    sequence: integer(value.sequence, "quest outbox.sequence"),
    effects: parseEffectList(value.effects, "quest outbox.effects", references),
  };
}

export function parseQuestPortableRecords(
  raw: unknown,
  references: QuestReferenceIndex,
): QuestPortableRecords {
  const value = object(raw, "quest records");
  exactKeys(value, ["version", "events", "outboxRecords"], "quest records");
  if (value.version !== 1)
    fail("INVALID_VERSION", "Unsupported quest record version.");
  const events = array(value.events, "quest records.events", 100_000).map(
    (rawEvent, index): QuestPortableEvent => {
      const stored = object(rawEvent, `quest records.events[${index}]`);
      exactKeys(
        stored,
        [
          "eventRecord",
          "runId",
          "revision",
          "actor",
          "visibility",
          "knownBy",
          "occurredAt",
        ],
        `quest records.events[${index}]`,
      );
      const eventRecord = parseQuestEventRecord(stored.eventRecord, references);
      if (stored.visibility !== "public" && stored.visibility !== "private") {
        fail("INVALID_STATE", "Quest record visibility is invalid.");
      }
      if (
        typeof stored.occurredAt !== "string" ||
        stored.occurredAt.length > 40 ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(
          stored.occurredAt,
        ) ||
        !Number.isFinite(Date.parse(stored.occurredAt))
      ) {
        fail("INVALID_STATE", "Quest record timestamp is invalid.");
      }
      if (!Array.isArray(stored.knownBy) || stored.knownBy.length > 10_000) {
        fail("INVALID_STATE", "Quest record knownBy list is invalid.");
      }
      const knownBy = stored.knownBy.map((entry) =>
        transportId(entry, "quest record knownBy"),
      );
      if (new Set(knownBy).size !== knownBy.length)
        fail("INVALID_STATE", "Quest record knownBy contains duplicates.");
      return {
        eventRecord,
        runId: transportId(stored.runId, "quest record.runId"),
        revision: integer(stored.revision, "quest record.revision"),
        actor: transportId(stored.actor, "quest record.actor"),
        visibility: stored.visibility,
        knownBy: knownBy.sort(),
        occurredAt: stored.occurredAt,
      };
    },
  );
  const eventIds = new Set<string>();
  let lastTurnCount = 0;
  for (let index = 0; index < events.length; index += 1) {
    const record = events[index].eventRecord;
    if (eventIds.has(record.eventId))
      fail("INVALID_STATE", "Quest event records contain duplicate IDs.");
    eventIds.add(record.eventId);
    if (record.sequence !== index + 1) {
      fail("INVALID_STATE", "Quest event records are not densely ordered.");
    }
    if (
      record.turnCount < lastTurnCount ||
      record.turnCount > lastTurnCount + 1
    ) {
      fail("INVALID_STATE", "Quest event deadline turns are not ordered.");
    }
    lastTurnCount = record.turnCount;
  }
  const outboxRecords = array(
    value.outboxRecords,
    "quest records.outboxRecords",
    100_000,
  ).map((entry) => parseQuestOutboxEntry(entry, references));
  const eventSequences = new Map(
    events.map((entry) => [
      entry.eventRecord.eventId,
      entry.eventRecord.sequence,
    ]),
  );
  const outboxIds = new Set<string>();
  for (const entry of outboxRecords) {
    if (outboxIds.has(entry.id))
      fail("INVALID_STATE", "Quest outbox contains duplicate IDs.");
    outboxIds.add(entry.id);
    if (eventSequences.get(entry.eventId) !== entry.sequence) {
      fail(
        "INVALID_STATE",
        "Quest outbox entry does not reference a matching event.",
      );
    }
  }
  return { version: 1, events, outboxRecords };
}

export function parseQuestSessionState(
  raw: unknown,
  baseReferences: QuestReferenceIndex,
): QuestSessionState {
  const value = object(raw, "quest session");
  exactKeys(
    value,
    [
      "version",
      "sessionId",
      "catalogRevision",
      "definitions",
      "progress",
      "lastSequence",
      "turnCount",
    ],
    "quest session",
  );
  if (
    (value.version !== 1 && value.version !== QUEST_DOMAIN_VERSION) ||
    (value.version === QUEST_DOMAIN_VERSION && value.turnCount === undefined)
  ) {
    fail("INVALID_VERSION", "Unsupported quest session version.");
  }
  const sessionId = transportId(value.sessionId, "quest session.sessionId");
  const catalogRevision = integer(
    value.catalogRevision,
    "quest session.catalogRevision",
    1,
  );
  const rawDefinitions = array(
    value.definitions,
    "quest session.definitions",
    MAX_QUESTS_PER_SESSION,
  );
  const definitionIds = rawDefinitions.map((entry, index) =>
    id(
      object(entry, `quest session.definitions[${index}]`).id,
      `quest session.definitions[${index}].id`,
    ),
  );
  if (new Set(definitionIds).size !== definitionIds.length)
    fail("INVALID_STATE", "Quest session has duplicate definition ids.");
  const references = parseReferenceIndex(baseReferences);
  const questReferences = { ...references, questIds: definitionIds };
  const definitions = rawDefinitions.map((entry) =>
    parseQuestDefinition(entry, questReferences),
  );
  assertAcyclicQuestPrerequisites(definitions);
  const progressRows = array(
    value.progress,
    "quest session.progress",
    MAX_QUESTS_PER_SESSION,
  );
  if (progressRows.length !== definitions.length)
    fail(
      "INVALID_STATE",
      "Quest session progress does not match its definitions.",
    );
  const progress = definitions.map((definition, index) =>
    parseProgress(progressRows[index], definition, value.version === 1),
  );
  const lastSequence = integer(
    value.lastSequence,
    "quest session.lastSequence",
  );
  const turnCount =
    value.turnCount === undefined
      ? lastSequence
      : integer(value.turnCount, "quest session.turnCount");
  const state: QuestSessionState = {
    version: QUEST_DOMAIN_VERSION,
    sessionId,
    catalogRevision,
    definitions,
    progress,
    lastSequence,
    turnCount,
  };
  for (let index = 0; index < progress.length; index += 1) {
    const entry = progress[index];
    const definition = definitions[index];
    if (entry.status === "completed" && !completionMet(definition, entry)) {
      fail(
        "INVALID_STATE",
        `Quest "${entry.questId}" is completed before its completion stages.`,
      );
    }
    if (entry.status === "active" && completionMet(definition, entry)) {
      fail(
        "INVALID_STATE",
        `Quest "${entry.questId}" should already be completed.`,
      );
    }
    if (entry.status === "locked" || entry.status === "available") {
      const expected =
        questPrerequisitesMet(state, definition) &&
        !hasBlockingQuest(state, definition)
          ? "available"
          : "locked";
      if (entry.status !== expected)
        fail(
          "INVALID_STATE",
          `Quest "${entry.questId}" availability is inconsistent.`,
        );
    }
    for (const sequence of [
      entry.acceptedAtSequence,
      entry.completedAtSequence,
      entry.failedAtSequence,
      entry.abandonedAtSequence,
      ...entry.stages.flatMap((stage) => [
        stage.completedAtSequence,
        ...stage.objectives.map((objective) => objective.completedAtSequence),
      ]),
    ]) {
      if (sequence !== undefined && sequence > lastSequence) {
        fail(
          "INVALID_STATE",
          "Quest progress is ahead of its persisted sequence.",
        );
      }
    }
    if (
      entry.acceptedAtTurn !== undefined &&
      entry.acceptedAtTurn > turnCount
    ) {
      fail(
        "INVALID_STATE",
        "Quest progress is ahead of its deadline turn counter.",
      );
    }
  }
  for (let left = 0; left < definitions.length; left += 1) {
    for (let right = left + 1; right < definitions.length; right += 1) {
      const leftStatus = progress[left].status;
      const rightStatus = progress[right].status;
      if (
        (leftStatus === "active" || leftStatus === "completed") &&
        (rightStatus === "active" || rightStatus === "completed") &&
        questsConflict(definitions[left], definitions[right])
      ) {
        fail(
          "INVALID_STATE",
          "Quest session violates an exclusion or exclusive group.",
        );
      }
    }
  }
  return state;
}

function parseInputEvent(
  raw: unknown,
  context: QuestRuntimeContext,
  state: QuestSessionState,
): QuestVerifiedEvent & { definition?: QuestDefinition } {
  const value = object(raw, "quest input event");
  if (typeof value.type !== "string")
    fail("INVALID_EVENT", "Quest event.type is required.");
  const eventId = id(value.eventId, "quest event.eventId");
  const sequence = integer(value.sequence, "quest event.sequence");
  const turnCount = integer(value.turnCount, "quest event.turnCount");
  const questIds = state.definitions.map((entry) => entry.id);
  const references = { ...context.references, questIds };
  switch (value.type) {
    case "state_committed": {
      exactKeys(
        value,
        [
          "type",
          "source",
          "eventId",
          "sequence",
          "turnCount",
          "playerMessageId",
          "npcLifecycleCoverage",
        ],
        "quest input event",
      );
      if (value.source !== "canonical-state")
        fail("INVALID_EVENT", "State event source is invalid.");
      const playerMessageId =
        value.playerMessageId === undefined
          ? undefined
          : id(value.playerMessageId, "quest event.playerMessageId");
      if (
        value.npcLifecycleCoverage !== undefined &&
        value.npcLifecycleCoverage !== "complete"
      ) {
        fail("INVALID_EVENT", "State event lifecycle coverage is invalid.");
      }
      return {
        type: "state_committed",
        source: "canonical-state",
        eventId,
        sequence,
        turnCount,
        ...(playerMessageId === undefined ? {} : { playerMessageId }),
        ...(value.npcLifecycleCoverage === undefined
          ? {}
          : { npcLifecycleCoverage: "complete" as const }),
      };
    }
    case "npc_lifecycle_changed": {
      exactKeys(
        value,
        [
          "type",
          "source",
          "eventId",
          "sequence",
          "turnCount",
          "parentEventId",
          "effectIndex",
          "npcId",
          "from",
          "to",
        ],
        "quest input event",
      );
      if (value.source !== "canonical-state")
        fail("INVALID_EVENT", "Lifecycle event source is invalid.");
      const npcId = contextReferenceId(value.npcId, "quest event.npcId");
      requireReference(references, "npcIds", npcId, "quest event");
      const from = lifecycleStatus(value.from, "quest event.from");
      const to = lifecycleStatus(value.to, "quest event.to");
      if (from === to)
        fail("INVALID_EVENT", "NPC lifecycle event must change status.");
      return {
        type: "npc_lifecycle_changed",
        source: "canonical-state",
        eventId,
        sequence,
        turnCount,
        parentEventId: id(value.parentEventId, "quest event.parentEventId"),
        effectIndex: integer(value.effectIndex, "quest event.effectIndex"),
        npcId,
        from,
        to,
      };
    }
    case "command":
      exactKeys(
        value,
        ["type", "source", "eventId", "sequence", "turnCount", "command"],
        "quest input event",
      );
      if (value.source !== "player")
        fail("INVALID_EVENT", "Command event source is invalid.");
      return {
        type: "command",
        source: "player",
        eventId,
        sequence,
        turnCount,
        command: parseQuestCommand(value.command),
      };
    case "proposal": {
      exactKeys(
        value,
        [
          "type",
          "source",
          "eventId",
          "sequence",
          "turnCount",
          "definition",
          "actionEventId",
          "proposerNpcId",
        ],
        "quest input event",
      );
      if (value.source !== "validated-proposal")
        fail("INVALID_EVENT", "Proposal event source is invalid.");
      const actionEventId =
        value.actionEventId === undefined
          ? undefined
          : id(value.actionEventId, "quest event.actionEventId");
      const proposerNpcId =
        value.proposerNpcId === undefined
          ? undefined
          : contextReferenceId(
              value.proposerNpcId,
              "quest event.proposerNpcId",
            );
      const definition = parseQuestProposal(
        value.definition,
        {
          eventId,
          sequence,
          ...(actionEventId === undefined ? {} : { actionEventId }),
          ...(proposerNpcId === undefined ? {} : { proposerNpcId }),
        },
        { ...context, references },
      );
      return {
        type: "proposal",
        source: "validated-proposal",
        eventId,
        sequence,
        turnCount,
        definition,
        ...(actionEventId === undefined ? {} : { actionEventId }),
        ...(proposerNpcId === undefined ? {} : { proposerNpcId }),
      };
    }
    case "dialogue_committed": {
      exactKeys(
        value,
        ["type", "source", "eventId", "sequence", "turnCount", "npcId"],
        "quest input event",
      );
      if (value.source !== "canonical-dialogue")
        fail("INVALID_EVENT", "Dialogue event source is invalid.");
      const npcId = contextReferenceId(value.npcId, "quest event.npcId");
      requireReference(references, "npcIds", npcId, "quest event");
      return {
        type: "dialogue_committed",
        source: "canonical-dialogue",
        eventId,
        sequence,
        turnCount,
        npcId,
      };
    }
    case "signal_committed":
      exactKeys(
        value,
        ["type", "source", "eventId", "sequence", "turnCount", "signalId"],
        "quest input event",
      );
      if (value.source !== "trusted-signal")
        fail("INVALID_EVENT", "Signal event source is invalid.");
      return {
        type: "signal_committed",
        source: "trusted-signal",
        eventId,
        sequence,
        turnCount,
        signalId: id(value.signalId, "quest event.signalId"),
      };
    default:
      fail("INVALID_EVENT", `Unknown quest input event "${value.type}".`);
  }
}

function toRecordedEvent(
  event: QuestVerifiedEvent & { definition?: QuestDefinition },
): QuestEventRecord {
  switch (event.type) {
    case "state_committed":
      return {
        type: "state_committed",
        source: "canonical-state",
        eventId: event.eventId,
        sequence: event.sequence,
        turnCount: event.turnCount,
        ...(event.playerMessageId === undefined
          ? {}
          : { playerMessageId: event.playerMessageId }),
        ...(event.npcLifecycleCoverage === undefined
          ? {}
          : { npcLifecycleCoverage: event.npcLifecycleCoverage }),
      };
    case "npc_lifecycle_changed":
      return {
        type: "npc_lifecycle_changed",
        source: "canonical-state",
        eventId: event.eventId,
        sequence: event.sequence,
        turnCount: event.turnCount,
        parentEventId: event.parentEventId,
        effectIndex: event.effectIndex,
        npcId: event.npcId,
        from: event.from,
        to: event.to,
      };
    case "command":
      return {
        type: "command",
        source: "player",
        eventId: event.eventId,
        sequence: event.sequence,
        turnCount: event.turnCount,
        command: event.command,
      };
    case "proposal":
      if (!event.definition)
        fail("INVALID_EVENT", "Validated proposal definition is missing.");
      return {
        type: "proposal",
        source: "validated-proposal",
        eventId: event.eventId,
        sequence: event.sequence,
        turnCount: event.turnCount,
        definition: event.definition,
      };
    case "dialogue_committed":
      return {
        type: "dialogue_committed",
        source: "canonical-dialogue",
        eventId: event.eventId,
        sequence: event.sequence,
        turnCount: event.turnCount,
        npcId: event.npcId,
      };
    case "signal_committed":
      return {
        type: "signal_committed",
        source: "trusted-signal",
        eventId: event.eventId,
        sequence: event.sequence,
        turnCount: event.turnCount,
        signalId: event.signalId,
      };
  }
}

function isAvailableNpc(context: QuestRuntimeContext, npcId: string): boolean {
  return (
    context.references.npcIds.includes(npcId) &&
    context.canonical.world.availableNpcIds.includes(npcId)
  );
}

function ensureIssuerAvailable(
  definition: QuestDefinition,
  context: QuestRuntimeContext,
): void {
  if (
    definition.issuerNpcId !== undefined &&
    !isAvailableNpc(context, definition.issuerNpcId)
  ) {
    fail(
      "NPC_UNAVAILABLE",
      `Quest issuer "${definition.issuerNpcId}" is not available in this session state.`,
    );
  }
}

function parseInputCommand(
  event: Extract<QuestVerifiedEvent, { type: "command" }>,
): QuestCommand {
  return parseQuestCommand(event.command);
}

function addOutbox(
  state: QuestSessionState,
  emitted: QuestOutboxEntry[],
  definition: QuestDefinition,
  kind: QuestOutboxKind,
  eventId: string,
  sequence: number,
): void {
  const effects =
    kind === "reward"
      ? definition.rewards
      : kind === "failure"
        ? definition.consequences.failure
        : definition.consequences.abandon;
  if (effects.length === 0) return;
  const entry: QuestOutboxEntry = {
    id: `${state.sessionId}:${definition.id}:${definition.revision}:${kind}:${eventId}`,
    eventId,
    questId: definition.id,
    kind,
    sequence,
    effects: structuredClone(effects),
  };
  if (emitted.some((existing) => existing.id === entry.id)) return;
  emitted.push(entry);
}

function skipUnfinishedStages(progress: QuestProgress): void {
  for (const stage of progress.stages) {
    if (stage.status !== "completed") stage.status = "skipped";
  }
}

function markAbandoned(
  state: QuestSessionState,
  definition: QuestDefinition,
  progress: QuestProgress,
  eventId: string,
  sequence: number,
  emitted: QuestOutboxEntry[],
): void {
  progress.status = "abandoned";
  progress.abandonedAtSequence = sequence;
  progress.abandonedEventId = eventId;
  skipUnfinishedStages(progress);
  addOutbox(state, emitted, definition, "abandon", eventId, sequence);
}

function activateQuest(
  progress: QuestProgress,
  definition: QuestDefinition,
  eventId: string,
  sequence: number,
  turnCount: number,
): void {
  progress.status = "active";
  progress.acceptedAtSequence = sequence;
  progress.acceptedAtTurn = turnCount;
  progress.acceptedEventId = eventId;
  for (const stage of progress.stages) {
    const stageDefinition = definition.stages.find(
      (entry) => entry.id === stage.stageId,
    );
    if (stageDefinition?.requires === undefined) stage.status = "active";
  }
}

function stageProgress(
  progress: QuestProgress,
  stageId: string,
): QuestStageProgress {
  const stage = progress.stages.find((entry) => entry.stageId === stageId);
  if (!stage) fail("INVALID_STATE", `Missing stage progress "${stageId}".`);
  return stage;
}

function compare(
  actual: number,
  operator: NumericOperator,
  expected: number,
): boolean {
  if (operator === "eq") return actual === expected;
  if (operator === "gte") return actual >= expected;
  return actual <= expected;
}

function conditionSatisfied(
  condition: QuestCondition,
  context: QuestRuntimeContext,
  event: QuestVerifiedEvent & { definition?: QuestDefinition },
): boolean {
  const canonical = context.canonical;
  switch (condition.kind) {
    case "flag":
      return canonical.world.flags[condition.flagId] === condition.equals;
    case "location":
      return canonical.world.locationId === condition.locationId;
    case "npc_presence":
      return (
        canonical.world.activeCharacters.includes(condition.npcId) ===
        condition.present
      );
    case "npc_lifecycle":
      return (
        (canonical.world.npcLifecycle[condition.npcId] ?? "alive") ===
        condition.status
      );
    case "npc_lifecycle_changed":
      return (
        event.type === "npc_lifecycle_changed" &&
        event.npcId === condition.npcId &&
        event.from === condition.from &&
        event.to === condition.to
      );
    case "attribute": {
      const actual = canonical.attributes[condition.id];
      return (
        actual !== undefined &&
        compare(actual, condition.operator, condition.value)
      );
    }
    case "resource": {
      const actual = canonical.resources[condition.id];
      return (
        actual !== undefined &&
        compare(actual, condition.operator, condition.value)
      );
    }
    case "relationship": {
      const actual = canonical.relationships.find(
        (entry) => entry.npcId === condition.npcId,
      )?.values[condition.relationshipId];
      return (
        actual !== undefined &&
        compare(actual, condition.operator, condition.value)
      );
    }
    case "item_quantity": {
      const actual = canonical.inventory
        .filter((entry) => entry.itemId === condition.itemId)
        .reduce((sum, entry) => sum + entry.quantity, 0);
      return compare(actual, condition.operator, condition.quantity);
    }
    case "fact":
      return (
        canonical.facts.some((entry) => entry.id === condition.factId) ===
        condition.present
      );
    case "dialogue_with_npc":
      return (
        event.type === "dialogue_committed" && event.npcId === condition.npcId
      );
    case "signal":
      return (
        event.type === "signal_committed" &&
        event.signalId === condition.signalId
      );
  }
}

function stageRequirementsMet(
  definition: QuestStageDefinition,
  progress: QuestProgress,
): boolean {
  if (definition.requires === undefined) return true;
  const completedCount = definition.requires.stageIds.filter(
    (stageId) => stageProgress(progress, stageId).status === "completed",
  ).length;
  return definition.requires.mode === "all"
    ? completedCount === definition.requires.stageIds.length
    : completedCount > 0;
}

function completionMet(
  definition: QuestDefinition,
  progress: QuestProgress,
): boolean {
  const completedCount = definition.completion.stageIds.filter(
    (stageId) => stageProgress(progress, stageId).status === "completed",
  ).length;
  return definition.completion.mode === "all"
    ? completedCount === definition.completion.stageIds.length
    : completedCount > 0;
}

function failQuest(
  state: QuestSessionState,
  definition: QuestDefinition,
  progress: QuestProgress,
  eventId: string,
  sequence: number,
  emitted: QuestOutboxEntry[],
): void {
  progress.status = "failed";
  progress.failedAtSequence = sequence;
  progress.failedEventId = eventId;
  skipUnfinishedStages(progress);
  addOutbox(state, emitted, definition, "failure", eventId, sequence);
}

function completeQuest(
  state: QuestSessionState,
  definition: QuestDefinition,
  progress: QuestProgress,
  eventId: string,
  sequence: number,
  emitted: QuestOutboxEntry[],
): void {
  progress.status = "completed";
  progress.completedAtSequence = sequence;
  progress.completedEventId = eventId;
  skipUnfinishedStages(progress);
  addOutbox(state, emitted, definition, "reward", eventId, sequence);
}

function reevaluateActiveQuests(
  state: QuestSessionState,
  event: QuestVerifiedEvent & { definition?: QuestDefinition },
  context: QuestRuntimeContext,
  emitted: QuestOutboxEntry[],
): void {
  for (const progress of state.progress) {
    if (progress.status !== "active") continue;
    const definition = findDefinition(state, progress.questId);
    if (!definition)
      fail("INVALID_STATE", `Missing quest definition "${progress.questId}".`);
    const acceptedAtTurn = progress.acceptedAtTurn;
    if (acceptedAtTurn === undefined)
      fail("INVALID_STATE", "Active quest lacks acceptance turn.");
    if (
      definition.deadline &&
      context.turnCount - acceptedAtTurn > definition.deadline.turns
    ) {
      failQuest(
        state,
        definition,
        progress,
        event.eventId,
        context.sequence,
        emitted,
      );
      continue;
    }
    let changed = true;
    while (changed && progress.status === "active") {
      changed = false;
      for (const stageDefinition of definition.stages) {
        const stage = stageProgress(progress, stageDefinition.id);
        if (
          stage.status === "locked" &&
          stageRequirementsMet(stageDefinition, progress)
        ) {
          stage.status = "active";
          changed = true;
        }
        if (stage.status !== "active") continue;
        for (
          let index = 0;
          index < stageDefinition.objectives.length;
          index += 1
        ) {
          const objective = stage.objectives[index];
          if (
            !objective.complete &&
            conditionSatisfied(
              stageDefinition.objectives[index].condition,
              context,
              event,
            )
          ) {
            objective.complete = true;
            objective.completedAtSequence = context.sequence;
            changed = true;
          }
        }
        if (stage.objectives.every((objective) => objective.complete)) {
          stage.status = "completed";
          stage.completedAtSequence = context.sequence;
          for (const otherDefinition of definition.stages) {
            if (
              stageDefinition.excludesStageIds?.includes(otherDefinition.id) ||
              otherDefinition.excludesStageIds?.includes(stageDefinition.id)
            ) {
              const other = stageProgress(progress, otherDefinition.id);
              if (other.status !== "completed") other.status = "skipped";
            }
          }
          changed = true;
        }
      }
      if (completionMet(definition, progress)) {
        completeQuest(
          state,
          definition,
          progress,
          event.eventId,
          context.sequence,
          emitted,
        );
        changed = true;
      }
    }
  }
}

function ensureNoConflictsExcept(
  state: QuestSessionState,
  target: QuestDefinition,
  exceptQuestId: string,
): void {
  if (hasBlockingQuest(state, target, exceptQuestId))
    fail(
      "QUEST_EXCLUSIVE",
      `Quest "${target.id}" conflicts with another active or completed quest.`,
    );
}

function applyCommand(
  state: QuestSessionState,
  command: QuestCommand,
  eventId: string,
  sequence: number,
  context: QuestRuntimeContext,
  emitted: QuestOutboxEntry[],
): void {
  if (command.type === "accept") {
    const definition = findDefinition(state, command.questId);
    const progress = findProgress(state, command.questId);
    if (!definition || !progress)
      fail("QUEST_NOT_FOUND", `Unknown quest "${command.questId}".`);
    if (progress.status !== "available")
      fail("QUEST_UNAVAILABLE", `Quest "${command.questId}" is not available.`);
    if (!questPrerequisitesMet(state, definition))
      fail(
        "QUEST_PREREQUISITE",
        `Quest "${command.questId}" has unmet prerequisites.`,
      );
    if (hasBlockingQuest(state, definition))
      fail(
        "QUEST_EXCLUSIVE",
        `Quest "${command.questId}" conflicts with another active or completed quest.`,
      );
    ensureIssuerAvailable(definition, context);
    activateQuest(progress, definition, eventId, sequence, context.turnCount);
    return;
  }
  if (command.type === "abandon") {
    const definition = findDefinition(state, command.questId);
    const progress = findProgress(state, command.questId);
    if (!definition || !progress)
      fail("QUEST_NOT_FOUND", `Unknown quest "${command.questId}".`);
    if (progress.status !== "active")
      fail("QUEST_NOT_ACTIVE", `Quest "${command.questId}" is not active.`);
    markAbandoned(state, definition, progress, eventId, sequence, emitted);
    return;
  }
  if (command.fromQuestId === command.toQuestId)
    fail("QUEST_EXCLUSIVE", "A quest cannot switch sides to itself.");
  const fromDefinition = findDefinition(state, command.fromQuestId);
  const fromProgress = findProgress(state, command.fromQuestId);
  const toDefinition = findDefinition(state, command.toQuestId);
  const toProgress = findProgress(state, command.toQuestId);
  if (!fromDefinition || !fromProgress || !toDefinition || !toProgress)
    fail("QUEST_NOT_FOUND", "Switch-side command references an unknown quest.");
  if (fromProgress.status !== "active")
    fail("QUEST_NOT_ACTIVE", `Quest "${command.fromQuestId}" is not active.`);
  if (
    !fromDefinition.exclusiveGroupId ||
    fromDefinition.exclusiveGroupId !== toDefinition.exclusiveGroupId
  ) {
    fail(
      "QUEST_EXCLUSIVE",
      "Switch-side requires quests in the same exclusive group.",
    );
  }
  if (toProgress.status !== "available" && toProgress.status !== "locked") {
    fail(
      "QUEST_UNAVAILABLE",
      `Quest "${command.toQuestId}" cannot be accepted again.`,
    );
  }
  if (!questPrerequisitesMet(state, toDefinition))
    fail(
      "QUEST_PREREQUISITE",
      `Quest "${command.toQuestId}" has unmet prerequisites.`,
    );
  ensureNoConflictsExcept(state, toDefinition, fromDefinition.id);
  ensureIssuerAvailable(toDefinition, context);
  markAbandoned(
    state,
    fromDefinition,
    fromProgress,
    eventId,
    sequence,
    emitted,
  );
  activateQuest(toProgress, toDefinition, eventId, sequence, context.turnCount);
}

function openQuestConditions(state: QuestSessionState): QuestCondition[] {
  const conditions: QuestCondition[] = [];
  for (const progress of state.progress) {
    if (progress.status !== "available" && progress.status !== "active") {
      continue;
    }
    const definition = state.definitions.find(
      ({ id }) => id === progress.questId,
    );
    if (!definition) continue;
    for (const stage of definition.stages) {
      const status = progress.stages.find(
        ({ stageId }) => stageId === stage.id,
      )?.status;
      if (status === "completed" || status === "skipped") continue;
      for (const { condition } of stage.objectives) conditions.push(condition);
    }
  }
  return conditions;
}

/**
 * World flags that open objectives of available or active quests depend on,
 * in definition order. Completed and skipped stages no longer need them.
 */
export function questCriticalFlagIds(state: QuestSessionState): string[] {
  const flagIds = new Set<string>();
  for (const condition of openQuestConditions(state)) {
    if (condition.kind === "flag") flagIds.add(condition.flagId);
  }
  return [...flagIds];
}

/** Facts that open objectives of available or active quests depend on. */
export function questCriticalFactIds(state: QuestSessionState): string[] {
  const factIds = new Set<string>();
  for (const condition of openQuestConditions(state)) {
    if (condition.kind === "fact") factIds.add(condition.factId);
  }
  return [...factIds];
}

/** Apply one new verified event. Persist eventRecord, session, and outboxRecords atomically. */
export function reduceQuestSession(
  rawSession: unknown,
  verifiedEvent: QuestVerifiedEvent,
  rawContext: QuestRuntimeContext,
): QuestReduction {
  const context = parseQuestRuntimeContext(rawContext);
  const session = parseQuestSessionState(rawSession, context.references);
  if (session.sessionId !== context.sessionId)
    fail("SESSION_MISMATCH", "Quest state belongs to a different session.");
  const event = parseInputEvent(verifiedEvent, context, session);
  if (event.sequence !== context.sequence)
    fail(
      "SEQUENCE_MISMATCH",
      "Quest event sequence must match the canonical quest sequence.",
    );
  if (event.turnCount !== context.turnCount)
    fail(
      "TURN_COUNT_MISMATCH",
      "Quest event deadline turn count must match its canonical context.",
    );
  if (event.sequence !== session.lastSequence + 1)
    fail(
      "SEQUENCE_ORDER",
      "Quest event sequence must immediately follow the persisted quest sequence.",
    );
  if (
    event.turnCount < session.turnCount ||
    event.turnCount > session.turnCount + 1
  )
    fail(
      "TURN_COUNT_ORDER",
      "Quest deadline turn count must stay level or advance by one.",
    );
  if (event.type === "proposal") {
    if (session.definitions.length >= MAX_QUESTS_PER_SESSION)
      fail("PROPOSAL_LIMIT", "Quest session has reached its quest limit.");
    if (session.definitions.some((entry) => entry.id === event.definition?.id))
      fail(
        "QUEST_DUPLICATE",
        `Quest "${event.definition?.id}" already exists in this session.`,
      );
    const proposalCount = session.definitions.filter(
      (entry) => entry.provenance.kind === "proposal",
    ).length;
    if (proposalCount >= MAX_PROPOSALS_PER_SESSION)
      fail("PROPOSAL_LIMIT", "Quest session has reached its proposal limit.");
    if (
      event.definition?.provenance.kind !== "proposal" ||
      event.definition.provenance.sourceEventId !== event.eventId ||
      event.definition.provenance.sequence !== event.sequence
    ) {
      fail(
        "INVALID_EVENT",
        "Quest proposal provenance does not match its event.",
      );
    }
  }
  const next = structuredClone(session);
  const outboxRecords: QuestOutboxEntry[] = [];
  const eventRecord = toRecordedEvent(event);
  next.lastSequence = event.sequence;
  next.turnCount = event.turnCount;
  if (event.type === "proposal") {
    if (!event.definition)
      fail("INVALID_EVENT", "Validated proposal definition is missing.");
    next.definitions.push(structuredClone(event.definition));
    next.progress.push(makeProgress(event.definition));
  } else if (event.type === "command") {
    const command = parseInputCommand(event);
    applyCommand(
      next,
      command,
      event.eventId,
      event.sequence,
      context,
      outboxRecords,
    );
  }
  reevaluateActiveQuests(next, event, context, outboxRecords);
  refreshOfferStatuses(next);
  return { session: next, eventRecord, outboxRecords };
}
