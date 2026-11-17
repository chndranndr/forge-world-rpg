import type { Message } from "./types.js";
import type { QuestPortableEvent } from "./quest-domain.js";

/** A committed run is evidence of an action, not proof that its narrative is true. */
export interface CommittedWorldEvent {
  version: 1;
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
      !exact(entry, [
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
      entry.version !== 1 ||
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
    return {
      version: 1,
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
