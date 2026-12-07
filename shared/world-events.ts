import type { Message, SessionState } from "./types.js";
import type {
  QuestPortableEvent,
  QuestSessionState,
  QuestStatus,
} from "./quest-domain.js";

/**
 * Who may see an outcome: "player" for what the player can observe, "system"
 * for internal state (world flags, NPCs the player has not met, locked quests).
 */
export type WorldOutcomeVisibility = "player" | "system";

/**
 * One committed change made by a run, derived from the state before and after
 * the commit, never from model-written labels.
 */
export type WorldOutcome = { visibility: WorldOutcomeVisibility } & (
  | { type: "location_changed"; from: string | null; to: string | null }
  | {
      type: "npc_lifecycle_changed";
      npcId: string;
      from: "alive" | "dead";
      to: "alive" | "dead";
    }
  | {
      type: "relationship_changed";
      npcId: string;
      relationshipId: string;
      from: number | null;
      to: number | null;
    }
  | {
      type: "attribute_changed";
      attributeId: string;
      from: number | null;
      to: number | null;
    }
  | {
      type: "resource_changed";
      resourceId: string;
      from: number | null;
      to: number | null;
    }
  | { type: "item_changed"; itemId: string; from: number; to: number }
  | {
      type: "flag_changed";
      flagId: string;
      from: boolean | null;
      to: boolean | null;
    }
  | {
      type: "quest_status_changed";
      questId: string;
      from: QuestStatus | null;
      to: QuestStatus;
    }
);

/** Most outcomes recorded for one run; a larger diff is cut at this count. */
export const MAX_WORLD_OUTCOMES = 256;

/** A committed run is evidence of an action, not proof that its narrative is true. */
export interface CommittedWorldEvent {
  /** Version 2 adds `outcomes`; version 1 events come from older saves. */
  version: 1 | 2;
  outcomes?: WorldOutcome[];
  sessionId: string;
  eventId: string;
  runId: string;
  sequence: number;
  revision: number;
  actor: "player";
  source: "committed-run";
  evidence: { messageIds: string[]; questEventIds: string[] };
  visibility: "private";
  knownBy: [] | ["player"];
  occurredAt: string;
  payload:
    | { type: "player_action"; messageId: string }
    | { type: "item_use"; itemId: string }
    | { type: "quest_command"; questEventId: string }
    | { type: "opening" }
    | {
        type: "run_committed";
        kind: "turn" | "opening" | "choices" | "item_use";
      };
}

function changedKeys<T>(
  before: Record<string, T>,
  after: Record<string, T>,
): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((key) => before[key] !== after[key])
    .sort();
}

function itemTotals(state: SessionState): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const entry of state.inventory) {
    totals[entry.itemId] = (totals[entry.itemId] ?? 0) + entry.quantity;
  }
  return totals;
}

/**
 * The committed changes between two session states. NPC changes are visible
 * to the player only for NPCs the player has seen; flags are always internal.
 */
export function deriveWorldOutcomes(input: {
  before: SessionState;
  after: SessionState;
  questBefore: QuestSessionState;
  questAfter: QuestSessionState;
}): WorldOutcome[] {
  const { before, after } = input;
  const seenNpcs = new Set([
    ...before.world.activeCharacters,
    ...after.world.activeCharacters,
    ...Object.keys(before.world.npcPresence ?? {}),
    ...Object.keys(after.world.npcPresence ?? {}),
  ]);
  const npcVisibility = (npcId: string): WorldOutcomeVisibility =>
    seenNpcs.has(npcId) ? "player" : "system";
  const outcomes: WorldOutcome[] = [];

  const fromLocation = before.world.locationId ?? null;
  const toLocation = after.world.locationId ?? null;
  if (fromLocation !== toLocation) {
    outcomes.push({
      type: "location_changed",
      from: fromLocation,
      to: toLocation,
      visibility: "player",
    });
  }
  const lifecycleBefore = before.world.npcLifecycle ?? {};
  const lifecycleAfter = after.world.npcLifecycle ?? {};
  for (const npcId of changedKeys(lifecycleBefore, lifecycleAfter)) {
    outcomes.push({
      type: "npc_lifecycle_changed",
      npcId,
      from: lifecycleBefore[npcId] ?? "alive",
      to: lifecycleAfter[npcId] ?? "alive",
      visibility: npcVisibility(npcId),
    });
  }
  const relationshipValues = (state: SessionState, npcId: string) =>
    state.relationships.find((entry) => entry.npcId === npcId)?.values ?? {};
  const relationshipNpcs = [
    ...new Set(
      [...before.relationships, ...after.relationships].map(
        ({ npcId }) => npcId,
      ),
    ),
  ].sort();
  for (const npcId of relationshipNpcs) {
    const from = relationshipValues(before, npcId);
    const to = relationshipValues(after, npcId);
    for (const relationshipId of changedKeys(from, to)) {
      outcomes.push({
        type: "relationship_changed",
        npcId,
        relationshipId,
        from: from[relationshipId] ?? null,
        to: to[relationshipId] ?? null,
        visibility: npcVisibility(npcId),
      });
    }
  }
  for (const attributeId of changedKeys(before.attributes, after.attributes)) {
    outcomes.push({
      type: "attribute_changed",
      attributeId,
      from: before.attributes[attributeId] ?? null,
      to: after.attributes[attributeId] ?? null,
      visibility: "player",
    });
  }
  for (const resourceId of changedKeys(before.resources, after.resources)) {
    outcomes.push({
      type: "resource_changed",
      resourceId,
      from: before.resources[resourceId] ?? null,
      to: after.resources[resourceId] ?? null,
      visibility: "player",
    });
  }
  const itemsBefore = itemTotals(before);
  const itemsAfter = itemTotals(after);
  for (const itemId of changedKeys(itemsBefore, itemsAfter)) {
    outcomes.push({
      type: "item_changed",
      itemId,
      from: itemsBefore[itemId] ?? 0,
      to: itemsAfter[itemId] ?? 0,
      visibility: "player",
    });
  }
  const flagsBefore = before.world.flags ?? {};
  const flagsAfter = after.world.flags ?? {};
  for (const flagId of changedKeys(flagsBefore, flagsAfter)) {
    outcomes.push({
      type: "flag_changed",
      flagId,
      from: flagsBefore[flagId] ?? null,
      to: flagsAfter[flagId] ?? null,
      visibility: "system",
    });
  }
  const statusBefore = new Map(
    input.questBefore.progress.map(({ questId, status }) => [questId, status]),
  );
  for (const { questId, status } of input.questAfter.progress) {
    const from = statusBefore.get(questId) ?? null;
    if (from === status) continue;
    outcomes.push({
      type: "quest_status_changed",
      questId,
      from,
      to: status,
      visibility: status === "locked" ? "system" : "player",
    });
  }
  return outcomes.slice(0, MAX_WORLD_OUTCOMES);
}

const OUTCOME_KEYS: Record<WorldOutcome["type"], string[]> = {
  location_changed: ["from", "to"],
  npc_lifecycle_changed: ["npcId", "from", "to"],
  relationship_changed: ["npcId", "relationshipId", "from", "to"],
  attribute_changed: ["attributeId", "from", "to"],
  resource_changed: ["resourceId", "from", "to"],
  item_changed: ["itemId", "from", "to"],
  flag_changed: ["flagId", "from", "to"],
  quest_status_changed: ["questId", "from", "to"],
};

const QUEST_STATUSES: readonly string[] = [
  "locked",
  "available",
  "active",
  "completed",
  "failed",
  "abandoned",
];

function nullableNumber(value: unknown): boolean {
  return (
    value === null || (typeof value === "number" && Number.isFinite(value))
  );
}

/** Shape check for imported outcomes; editable saves are not authenticated. */
function parseWorldOutcome(raw: unknown): WorldOutcome {
  if (
    !object(raw) ||
    typeof raw.type !== "string" ||
    !Object.hasOwn(OUTCOME_KEYS, raw.type)
  ) {
    throw new Error("Invalid world event outcome.");
  }
  const type = raw.type as WorldOutcome["type"];
  const valid =
    exact(raw, ["type", "visibility", ...OUTCOME_KEYS[type]]) &&
    (raw.visibility === "player" || raw.visibility === "system") &&
    (() => {
      switch (type) {
        case "location_changed":
          return (
            (raw.from === null || id(raw.from)) &&
            (raw.to === null || id(raw.to))
          );
        case "npc_lifecycle_changed":
          return (
            id(raw.npcId) &&
            (raw.from === "alive" || raw.from === "dead") &&
            (raw.to === "alive" || raw.to === "dead")
          );
        case "relationship_changed":
          return (
            id(raw.npcId) &&
            id(raw.relationshipId) &&
            nullableNumber(raw.from) &&
            nullableNumber(raw.to)
          );
        case "attribute_changed":
          return (
            id(raw.attributeId) &&
            nullableNumber(raw.from) &&
            nullableNumber(raw.to)
          );
        case "resource_changed":
          return (
            id(raw.resourceId) &&
            nullableNumber(raw.from) &&
            nullableNumber(raw.to)
          );
        case "item_changed":
          return (
            id(raw.itemId) &&
            typeof raw.from === "number" &&
            Number.isFinite(raw.from) &&
            typeof raw.to === "number" &&
            Number.isFinite(raw.to)
          );
        case "flag_changed":
          return (
            id(raw.flagId) &&
            (raw.from === null || typeof raw.from === "boolean") &&
            (raw.to === null || typeof raw.to === "boolean")
          );
        case "quest_status_changed":
          return (
            id(raw.questId) &&
            (raw.from === null ||
              (typeof raw.from === "string" &&
                QUEST_STATUSES.includes(raw.from))) &&
            typeof raw.to === "string" &&
            QUEST_STATUSES.includes(raw.to)
          );
      }
    })();
  if (!valid) throw new Error("Invalid world event outcome.");
  return structuredClone(raw) as WorldOutcome;
}

export interface PortableWorldEvents {
  version: 1;
  coverage: "legacy-incomplete";
  events: CommittedWorldEvent[];
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function exact(value: Record<string, unknown>, keys: string[]): boolean {
  return (
    Object.keys(value).length === keys.length &&
    keys.every((key) => key in value)
  );
}
function id(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value === value.trim() &&
    value.length <= 256 &&
    !value.includes("\0")
  );
}

/** Validates cross-references and ordering; editable saves are not authenticated. */
export function parsePortableWorldEvents(
  raw: unknown,
  sessionId: string,
  messages: readonly Message[],
  questEvents: readonly QuestPortableEvent[],
  itemIds: readonly string[],
): PortableWorldEvents {
  if (
    !object(raw) ||
    !exact(raw, ["version", "coverage", "events"]) ||
    raw.version !== 1 ||
    raw.coverage !== "legacy-incomplete" ||
    !Array.isArray(raw.events)
  ) {
    throw new Error("Invalid world event history.");
  }
  const messagesById = new Map(
    messages.map((message) => [message.id, message]),
  );
  const questById = new Map(
    questEvents.map((event) => [event.eventRecord.eventId, event]),
  );
  const eventIds = new Set<string>();
  const runIds = new Set<string>();
  const usedMessages = new Set<string>();
  const usedQuestEvents = new Set<string>();
  const events: CommittedWorldEvent[] = raw.events.map((entry, index) => {
    if (
      !object(entry) ||
      (entry.version !== 1 && entry.version !== 2) ||
      !exact(entry, [
        ...(entry.version === 2 ? ["outcomes"] : []),
        "version",
        "sessionId",
        "eventId",
        "runId",
        "sequence",
        "revision",
        "actor",
        "source",
        "evidence",
        "visibility",
        "knownBy",
        "occurredAt",
        "payload",
      ]) ||
      entry.sessionId !== sessionId ||
      !id(entry.eventId) ||
      !id(entry.runId) ||
      entry.sequence !== index + 1 ||
      !Number.isSafeInteger(entry.revision) ||
      Number(entry.revision) < 1 ||
      entry.actor !== "player" ||
      entry.source !== "committed-run" ||
      entry.visibility !== "private" ||
      !Array.isArray(entry.knownBy) ||
      entry.knownBy.length > 1 ||
      (entry.knownBy.length === 1 && entry.knownBy[0] !== "player") ||
      typeof entry.occurredAt !== "string" ||
      !Number.isFinite(Date.parse(entry.occurredAt)) ||
      !object(entry.payload) ||
      !object(entry.evidence) ||
      !exact(entry.evidence, ["messageIds", "questEventIds"]) ||
      !Array.isArray(entry.evidence.messageIds) ||
      entry.evidence.messageIds.length === 0 ||
      !Array.isArray(entry.evidence.questEventIds)
    ) {
      throw new Error("Invalid committed world event.");
    }
    if (eventIds.has(entry.eventId) || runIds.has(entry.runId))
      throw new Error("Duplicate world event or run.");
    eventIds.add(entry.eventId);
    runIds.add(entry.runId);
    const messageIds: string[] = [];
    for (const value of entry.evidence.messageIds) {
      const message =
        typeof value === "string" ? messagesById.get(value) : undefined;
      if (
        !id(value) ||
        usedMessages.has(value) ||
        !message ||
        (entry.knownBy.length > 0 &&
          message.visibility === "private" &&
          !message.knownBy?.includes("player"))
      )
        throw new Error("Invalid world event message evidence.");
      usedMessages.add(value);
      messageIds.push(value);
    }
    const questEventIds: string[] = [];
    for (const value of entry.evidence.questEventIds) {
      const quest =
        typeof value === "string" ? questById.get(value) : undefined;
      if (
        !id(value) ||
        usedQuestEvents.has(value) ||
        !quest ||
        quest.runId !== entry.runId ||
        quest.revision !== entry.revision ||
        quest.actor !== entry.actor ||
        (entry.knownBy.length > 0 &&
          quest.visibility === "private" &&
          !quest.knownBy.includes("player"))
      )
        throw new Error("Invalid world event quest evidence.");
      usedQuestEvents.add(value);
      questEventIds.push(value);
    }
    let payload: CommittedWorldEvent["payload"];
    if (entry.payload.type === "opening" && exact(entry.payload, ["type"])) {
      payload = { type: "opening" };
    } else if (
      entry.payload.type === "player_action" &&
      exact(entry.payload, ["type", "messageId"]) &&
      id(entry.payload.messageId) &&
      messageIds.includes(entry.payload.messageId) &&
      messagesById.get(entry.payload.messageId)?.role === "PLAYER"
    ) {
      payload = { type: "player_action", messageId: entry.payload.messageId };
    } else if (
      entry.payload.type === "item_use" &&
      exact(entry.payload, ["type", "itemId"]) &&
      id(entry.payload.itemId) &&
      itemIds.includes(entry.payload.itemId)
    ) {
      payload = { type: "item_use", itemId: entry.payload.itemId };
    } else if (
      entry.payload.type === "quest_command" &&
      exact(entry.payload, ["type", "questEventId"]) &&
      id(entry.payload.questEventId) &&
      questEventIds.includes(entry.payload.questEventId) &&
      questById.get(entry.payload.questEventId)?.eventRecord.type === "command"
    ) {
      payload = {
        type: "quest_command",
        questEventId: entry.payload.questEventId,
      };
    } else if (
      entry.payload.type === "run_committed" &&
      exact(entry.payload, ["type", "kind"]) &&
      (entry.payload.kind === "turn" ||
        entry.payload.kind === "opening" ||
        entry.payload.kind === "choices" ||
        entry.payload.kind === "item_use")
    ) {
      payload = { type: "run_committed", kind: entry.payload.kind };
    } else {
      throw new Error("Invalid world event payload.");
    }
    let outcomes: WorldOutcome[] | undefined;
    if (entry.version === 2) {
      if (
        !Array.isArray(entry.outcomes) ||
        entry.outcomes.length > MAX_WORLD_OUTCOMES
      ) {
        throw new Error("Invalid world event outcomes.");
      }
      outcomes = entry.outcomes.map(parseWorldOutcome);
    }
    return {
      ...(outcomes === undefined
        ? { version: 1 as const }
        : { version: 2 as const, outcomes }),
      sessionId,
      eventId: entry.eventId,
      runId: entry.runId,
      sequence: index + 1,
      revision: Number(entry.revision),
      actor: "player",
      source: "committed-run",
      evidence: { messageIds, questEventIds },
      visibility: "private",
      knownBy: entry.knownBy.length === 0 ? [] : ["player"],
      occurredAt: entry.occurredAt,
      payload,
    };
  });
  return { version: 1, coverage: "legacy-incomplete", events };
}
