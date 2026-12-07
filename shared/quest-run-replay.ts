import { applyEffects } from "./engine.js";
import {
  createQuestRuntimeContext,
  reduceQuestSession,
  type QuestEffect,
  type QuestEventRecord,
  type QuestOutboxEntry,
  type QuestPortableEvent,
  type QuestSessionState,
  type QuestVerifiedEvent,
} from "./quest-domain.js";
import type {
  GameDefinition,
  ItemEffect,
  QuestReplayEvidence,
  SessionState,
  WorldMap,
} from "./types.js";

function itemEffect(effect: QuestEffect): ItemEffect {
  switch (effect.type) {
    case "attribute":
      return {
        type: "ATTRIBUTE_CHANGE",
        target: effect.targetId,
        operation:
          effect.operation === "add"
            ? "ADD"
            : effect.operation === "subtract"
              ? "SUBTRACT"
              : "SET",
        value: effect.value,
      };
    case "resource":
      return {
        type: "RESOURCE_CHANGE",
        target: effect.targetId,
        operation:
          effect.operation === "add"
            ? "ADD"
            : effect.operation === "subtract"
              ? "SUBTRACT"
              : "SET",
        value: effect.value,
      };
    case "relationship":
      return {
        type: "RELATIONSHIP_CHANGE",
        target: effect.relationshipId,
        npcId: effect.npcId,
        operation:
          effect.operation === "add"
            ? "ADD"
            : effect.operation === "subtract"
              ? "SUBTRACT"
              : "SET",
        value: effect.value,
      };
    case "flag":
      return { type: "SET_FLAG", target: effect.flagId, value: effect.value };
    case "item":
      return {
        type: effect.operation === "add" ? "ADD_ITEM" : "REMOVE_ITEM",
        target: effect.itemId,
        quantity: effect.quantity,
      };
  }
}
export interface QuestOutboxApplication {
  state: SessionState;
  applied: string[];
  flagChanges: Array<{ id: string; value: boolean }>;
}

export function applyQuestOutboxEffects(input: {
  game: GameDefinition;
  state: SessionState;
  outboxRecords: readonly QuestOutboxEntry[];
  worldMap?: WorldMap;
}): QuestOutboxApplication {
  const effects = input.outboxRecords.flatMap((entry) =>
    entry.effects.map(itemEffect),
  );
  const flags = { ...input.state.world.flags };
  const flagChanges: QuestOutboxApplication["flagChanges"] = [];
  for (const effect of effects) {
    if (effect.type !== "SET_FLAG") continue;
    const previous = flags[effect.target];
    if (typeof previous === "boolean" && previous !== effect.value) {
      flagChanges.push({ id: effect.target, value: effect.value });
    }
    flags[effect.target] = effect.value;
  }
  const result = effects.length
    ? applyEffects(input.game, input.state, effects, {
        worldMap: input.worldMap,
      })
    : { state: input.state, applied: [] };
  return { ...result, flagChanges };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(",")}}`;
  }
  const text = JSON.stringify(value);
  if (text === undefined) throw new Error("Quest replay value is not JSON.");
  return text;
}

function verifiedEvent(event: QuestEventRecord): QuestVerifiedEvent {
  if (event.type !== "proposal") return event;
  const { provenance, ...definition } = event.definition;
  if (
    provenance.kind !== "proposal" ||
    provenance.sourceEventId !== event.eventId ||
    provenance.sequence !== event.sequence
  ) {
    throw new Error(
      `Quest proposal event ${event.eventId} has invalid provenance.`,
    );
  }
  return {
    type: "proposal",
    source: "validated-proposal",
    eventId: event.eventId,
    sequence: event.sequence,
    turnCount: event.turnCount,
    definition:
      provenance.grounds === undefined
        ? definition
        : { ...definition, grounds: provenance.grounds },
    ...(provenance.actionEventId === undefined
      ? {}
      : { actionEventId: provenance.actionEventId }),
    ...(provenance.proposerNpcId === undefined
      ? {}
      : { proposerNpcId: provenance.proposerNpcId }),
  };
}

export function hasUnanchoredFactWitness(
  evidence: readonly QuestReplayEvidence[],
): boolean {
  const known = new Set<string>();
  const ordered = [...evidence].sort(
    (a, b) =>
      (a.version === 1 ? a.evaluationStates[0].sequence : a.firstSequence) -
      (b.version === 1 ? b.evaluationStates[0].sequence : b.firstSequence),
  );
  for (const entry of ordered) {
    if (entry.version === 1) {
      for (const { state } of entry.evaluationStates)
        for (const fact of state.facts) known.add(fact.id);
      continue;
    }
    const actionFacts = new Set(entry.actionState.facts.map(({ id }) => id));
    if (
      entry.preActionState?.facts.some(
        ({ id }) => !known.has(id) && !actionFacts.has(id),
      )
    )
      return true;
    for (const fact of entry.actionState.facts) known.add(fact.id);
    for (const fact of entry.preActionState?.facts ?? []) known.add(fact.id);
  }
  return false;
}

export function replayQuestRun(input: {
  sessionId: string;
  game: GameDefinition;
  worldMap?: WorldMap;
  beforeSnapshot: QuestSessionState;
  actionState: SessionState;
  knownFactIds?: readonly string[];
  events: readonly QuestPortableEvent[];
  outboxRecords: readonly QuestOutboxEntry[];
}): {
  snapshot: QuestSessionState;
  state: SessionState;
  steps: Array<{
    stored: QuestPortableEvent;
    before: QuestSessionState;
    after: QuestSessionState;
  }>;
} {
  const events = [...input.events].sort(
    (left, right) => left.eventRecord.sequence - right.eventRecord.sequence,
  );
  if (events.length === 0) throw new Error("Quest replay run has no events.");
  const runId = events[0].runId;
  const revision = events[0].revision;
  const outboxByEvent = new Map<string, QuestOutboxEntry[]>();
  for (const entry of input.outboxRecords) {
    const group = outboxByEvent.get(entry.eventId) ?? [];
    group.push(entry);
    outboxByEvent.set(entry.eventId, group);
  }
  if (
    [...outboxByEvent.keys()].some(
      (eventId) =>
        !events.some(({ eventRecord }) => eventRecord.eventId === eventId),
    )
  ) {
    throw new Error("Quest outbox references an event outside its replay run.");
  }

  let snapshot = input.beforeSnapshot;
  let state = input.actionState;
  const steps: Array<{
    stored: QuestPortableEvent;
    before: QuestSessionState;
    after: QuestSessionState;
  }> = [];
  const game = input.worldMap
    ? { ...input.game, worldMap: input.worldMap }
    : input.game;
  for (const [index, stored] of events.entries()) {
    const event = stored.eventRecord;
    if (
      stored.runId !== runId ||
      stored.revision !== revision ||
      event.sequence !== input.beforeSnapshot.lastSequence + index + 1
    ) {
      throw new Error("Quest replay events are not one contiguous run.");
    }
    const context = createQuestRuntimeContext({
      sessionId: input.sessionId,
      sequence: event.sequence,
      turnCount: event.turnCount,
      game,
      state,
      knownFactIds: input.knownFactIds,
      questIds: snapshot.definitions.map(({ id }) => id),
    });
    const before = snapshot;
    const reduction = reduceQuestSession(
      snapshot,
      verifiedEvent(event),
      context,
    );
    if (canonicalJson(reduction.eventRecord) !== canonicalJson(event)) {
      throw new Error(`Quest event ${event.eventId} does not reproduce.`);
    }
    const expectedOutbox = [...reduction.outboxRecords].sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    const actualOutbox = [...(outboxByEvent.get(event.eventId) ?? [])].sort(
      (a, b) => a.id.localeCompare(b.id),
    );
    if (canonicalJson(expectedOutbox) !== canonicalJson(actualOutbox)) {
      throw new Error(
        `Quest event ${event.eventId} has inconsistent outbox effects.`,
      );
    }
    state = applyQuestOutboxEffects({
      game,
      state,
      outboxRecords: reduction.outboxRecords,
      ...(input.worldMap === undefined ? {} : { worldMap: input.worldMap }),
    }).state;
    snapshot = reduction.session;
    steps.push({ stored, before, after: snapshot });
  }
  return { snapshot, state, steps };
}
