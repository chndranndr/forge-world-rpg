import { randomUUID } from "node:crypto";
import { applyQuestOutboxEffects } from "../shared/quest-run-replay.js";
import {
  createQuestRuntimeContext,
  reduceQuestSession,
  type QuestCommand,
  type QuestSessionState,
  type QuestVerifiedEvent,
} from "../shared/quest-domain.js";
import type {
  GameDefinition,
  SessionState,
  WorldMap,
} from "../shared/types.js";
export type ProposedWorldAction =
  | { type: "player_action"; messageId: string }
  | { type: "item_use"; itemId: string }
  | { type: "quest_command"; command: QuestCommand };

/** Reduce the same candidate action that is recorded only if the run commits. */
export function applyWorldAction(
  input: Omit<
    Parameters<typeof applyQuestEvent>[0],
    "event" | "advancesTurn"
  > & {
    action: ProposedWorldAction;
  },
) {
  const { action, ...context } = input;
  if (action.type === "quest_command") {
    return applyQuestEvent({
      ...context,
      advancesTurn: false,
      event: { type: "command", command: action.command },
    });
  }
  return applyQuestEvent({
    ...context,
    advancesTurn: true,
    event:
      action.type === "player_action"
        ? { type: "state_committed", playerMessageId: action.messageId }
        : { type: "state_committed" },
  });
}

export function applyQuestEvent(input: {
  sessionId: string;
  game: GameDefinition;
  state: SessionState;
  snapshot: QuestSessionState;
  knownFactIds?: readonly string[];
  worldMap?: WorldMap;
  advancesTurn: boolean;
  event?:
    | { type: "state_committed"; playerMessageId?: string }
    | {
        type: "npc_lifecycle_changed";
        parentEventId: string;
        effectIndex: number;
        npcId: string;
        from: "alive" | "dead";
        to: "alive" | "dead";
      }
    | { type: "command"; command: QuestCommand }
    | {
        type: "proposal";
        definition: unknown;
        actionEventId?: string;
        proposerNpcId?: string;
        eventId: string;
      }
    | { type: "dialogue_committed"; npcId: string }
    | { type: "signal_committed"; signalId: string };
}) {
  const sequence = input.snapshot.lastSequence + 1;
  const turnCount = input.snapshot.turnCount + Number(input.advancesTurn);
  const game = input.worldMap
    ? { ...input.game, worldMap: input.worldMap }
    : input.game;
  const context = createQuestRuntimeContext({
    sessionId: input.sessionId,
    sequence,
    turnCount,
    game,
    state: input.state,
    knownFactIds: input.knownFactIds,
    questIds: input.snapshot.definitions.map((quest) => quest.id),
  });
  const source = input.event ?? { type: "state_committed" as const };
  const eventId = source.type === "proposal" ? source.eventId : randomUUID();
  const verifiedEvent: QuestVerifiedEvent = (() => {
    switch (source.type) {
      case "state_committed":
        return {
          type: "state_committed",
          source: "canonical-state",
          eventId,
          sequence,
          turnCount,
          npcLifecycleCoverage: "complete",
          ...(source.playerMessageId === undefined
            ? {}
            : { playerMessageId: source.playerMessageId }),
        };
      case "npc_lifecycle_changed":
        return {
          type: "npc_lifecycle_changed",
          source: "canonical-state",
          eventId,
          sequence,
          turnCount,
          parentEventId: source.parentEventId,
          effectIndex: source.effectIndex,
          npcId: source.npcId,
          from: source.from,
          to: source.to,
        };
      case "command":
        return {
          type: "command",
          source: "player",
          eventId,
          sequence,
          turnCount,
          command: source.command,
        };
      case "proposal":
        return {
          type: "proposal",
          source: "validated-proposal",
          eventId,
          sequence,
          turnCount,
          definition: source.definition,
          ...(source.actionEventId === undefined
            ? {}
            : { actionEventId: source.actionEventId }),
          ...(source.proposerNpcId === undefined
            ? {}
            : { proposerNpcId: source.proposerNpcId }),
        };
      case "dialogue_committed":
        return {
          type: "dialogue_committed",
          source: "canonical-dialogue",
          eventId,
          sequence,
          turnCount,
          npcId: source.npcId,
        };
      case "signal_committed":
        return {
          type: "signal_committed",
          source: "trusted-signal",
          eventId,
          sequence,
          turnCount,
          signalId: source.signalId,
        };
    }
    const _exhaustive: never = source;
    return _exhaustive;
  })();
  const reduction = reduceQuestSession(input.snapshot, verifiedEvent, context);
  const application = applyQuestOutboxEffects({
    game,
    state: input.state,
    outboxRecords: reduction.outboxRecords,
    ...(input.worldMap === undefined ? {} : { worldMap: input.worldMap }),
  });
  return {
    ...reduction,
    state: application.state,
    applied: application.applied,
    flagChanges: application.flagChanges,
  };
}
