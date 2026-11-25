import {
  selectDirectorGuidance,
  type DirectorGuidance,
} from "../../shared/narrative-director.js";
import type { MemoryWakeEntry, MemoryZoomResult } from "../../shared/optmem.js";
import type {
  LoreEntry,
  Message,
  StorySummary,
  WorldMap,
} from "../../shared/types.js";
import { resolveMovement } from "../../shared/world.js";
import type { MovementCandidate } from "../../shared/world.js";
import type { GameDatabase, StoredSession } from "../db.js";
import { narratorParticipants, resolveNarratorScene } from "./context.js";
import type { NarratorRunKind } from "./context.js";

export interface MemoryHit {
  kind: "fact" | "quest" | "message" | "episodic";
  id: string;
  text: string;
  source?: "config" | "story";
  visibility?: "public" | "private";
  knownBy?: string[];
  turnId?: string;
  sequence?: number;
  role?: Message["role"];
  speakerId?: string;
  createdAt: string;
}

export interface MemorySearchOptions {
  npcId?: string;
  limit: number;
  maxChars: number;
  signal: AbortSignal;
}

export type MemorySearch = (
  query: string,
  options: MemorySearchOptions,
) => Promise<MemoryHit[]>;

export type ZoomMemory = (
  nodeId: string,
  depth?: number,
) => MemoryZoomResult | null;

export interface NarratorKnowledge {
  history: Message[];
  worldMap?: WorldMap;
  movement?: MovementCandidate;
  principalNpcId?: string;
  sceneLocationId?: string;
  lore: LoreEntry[];
  storySummaries: StorySummary[];
  episodicMemory: MemoryWakeEntry[];
  directorGuidance?: DirectorGuidance;
  searchMemory: MemorySearch;
  zoomMemory: ZoomMemory;
}

export function loadNarratorKnowledge(input: {
  db: GameDatabase;
  session: StoredSession;
  kind: NarratorRunKind;
  playerAction: string;
}): NarratorKnowledge {
  const { db, session, kind, playerAction } = input;
  const worldMap = db.getWorldMap(session);
  const movement =
    kind === "turn"
      ? resolveMovement(worldMap, session.state.world, playerAction)
      : undefined;
  const scene =
    kind === "turn"
      ? resolveNarratorScene(session, playerAction, worldMap, movement)
      : undefined;
  const principalNpcId = scene?.principalNpcId;
  const history = db.getRecentHistory(session.id, 24, principalNpcId);
  const loreRefs =
    session.lorebookRefs ?? session.definitionSnapshot.lorebookRefs ?? [];
  const locationId =
    movement?.kind === "allowed"
      ? movement.toId
      : session.state.world.locationId;
  const discoveredLoreIds = session.state.world.discoveredLoreIds ?? [];
  const asksHistory =
    /\b(?:history|historical|past|sejarah|masa lalu|latar belakang)\b/iu.test(
      playerAction,
    );
  const loreOptions = {
    ...(worldMap && locationId ? { locationId } : {}),
    ...(kind === "turn" && playerAction ? { query: playerAction } : {}),
    discoveredLoreIds,
    limit: kind === "turn" ? 18 : 10,
  };
  const retrievedLore = loreRefs.length
    ? kind === "turn" && worldMap
      ? db.retrieveLoreForTurn(loreRefs, loreOptions)
      : db.retrieveLore(loreRefs, { ...loreOptions, narrator: true })
    : [];
  const loreEntries = retrievedLore.filter(
    (entry) =>
      (asksHistory || entry.kind !== "history") &&
      (entry.visibility !== "discovery" ||
        discoveredLoreIds.includes(entry.id) ||
        !entry.metadata.actorId ||
        entry.metadata.actorId === principalNpcId),
  );
  const storySummaries =
    kind === "opening"
      ? []
      : db.getStorySummaries(session.id, {
          ...(principalNpcId ? { npcId: principalNpcId } : {}),
          ...(kind === "turn" && playerAction ? { query: playerAction } : {}),
          limit: 8,
        });
  const audienceId = principalNpcId ?? "player";
  const participantNpcIds = scene
    ? narratorParticipants(session, worldMap, scene.locationId).filter(
        (id) => id !== "player",
      )
    : [];
  const questProgress =
    kind === "turn" ? db.getQuestSessionState(session.id).progress : [];
  const activeQuestIds = questProgress
    .filter((entry) => entry.status === "active")
    .map((entry) => entry.questId);
  const completedQuestIds = questProgress
    .filter((entry) => entry.status === "completed")
    .map((entry) => entry.questId);
  const recallEntityIds = [
    ...new Set([
      ...participantNpcIds,
      ...(scene?.locationId ? [scene.locationId] : []),
      ...activeQuestIds,
    ]),
  ];
  const episodicMemory = (() => {
    if (kind === "opening") return [];
    const wake = db.wakeMemory(session.id, {
      audienceId,
      maxNodes: 10,
      maxChars: 1_400,
    });
    if (kind !== "turn" || !playerAction.trim()) return wake;
    const recalled = db.recallMemory(session.id, {
      audienceId,
      query: playerAction,
      entityIds: recallEntityIds,
      limit: 4,
      maxChars: 800,
    });
    const seenIds = new Set(wake.map((entry) => entry.nodeId));
    const combined = [...wake];
    for (const hit of recalled) {
      if (hit.superseded || seenIds.has(hit.nodeId)) continue;
      seenIds.add(hit.nodeId);
      combined.push({
        nodeId: hit.nodeId,
        level: hit.level,
        fromNoteSeq: hit.fromNoteSeq,
        toNoteSeq: hit.toNoteSeq,
        sourceFromSeq: hit.sourceFromSeq,
        sourceToSeq: hit.sourceToSeq,
        summary: hit.summary,
        entityIds: hit.entityIds,
        canZoom: hit.canZoom,
        visibility: hit.visibility,
      });
    }
    return combined;
  })();
  const directorGuidance =
    kind === "turn"
      ? selectDirectorGuidance({
          directorState: db.getNarrativeDirectorState(session.id),
          sessionState: session.state,
          ...(scene?.locationId ? { locationId: scene.locationId } : {}),
          participantNpcIds,
          ...(principalNpcId ? { principalNpcId } : {}),
          activeQuestIds,
          completedQuestIds,
          playerAction,
        })
      : undefined;
  const searchMemory: MemorySearch = async (query, options) => {
    options.signal.throwIfAborted();
    return db
      .searchMemory(session.id, query, options.npcId)
      .map(({ excerpt, ...hit }) => ({ ...hit, text: excerpt }));
  };
  const zoomMemory: ZoomMemory = (nodeId, depth) =>
    db.zoomMemory(session.id, {
      audienceId,
      nodeId,
      ...(depth === undefined ? {} : { depth }),
    });
  return {
    history,
    ...(worldMap ? { worldMap } : {}),
    ...(movement ? { movement } : {}),
    ...(principalNpcId ? { principalNpcId } : {}),
    ...(scene ? { sceneLocationId: scene.locationId } : {}),
    lore: loreEntries,
    storySummaries,
    episodicMemory,
    ...(directorGuidance ? { directorGuidance } : {}),
    searchMemory,
    zoomMemory,
  };
}
