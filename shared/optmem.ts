import type {
  GameDefinition,
  Message,
  QuestMemoryNote,
  SessionState,
} from "./types.js";
import type { QuestEventRecord } from "./quest-domain.js";

export const OPTMEM_SCHEMA_VERSION = 1 as const;
export const OPTMEM_SUMMARY_VERSION = 1 as const;
export const OPTMEM_MAX_SUMMARY_CHARS = 450;
export const OPTMEM_MAX_NOTE_CHARS = 800;

export type MemoryNoteCategory =
  | "quest"
  | "decision"
  | "promise"
  | "reveal"
  | "relationship"
  | "world_change"
  | "fact"
  | "event";

export type MemoryNoteSourceKind =
  "quest_event" | "world_event" | "fact" | "message_turn" | "manual";

export interface EpisodicMemoryNote {
  id: string;
  sessionId: string;
  scopeKey: string;
  visibility: "public" | "private";
  knownBy: string[];
  noteSeq: number;
  sourceKind: MemoryNoteSourceKind;
  sourceEventId?: string;
  sourceFromSeq: number;
  sourceToSeq: number;
  sourceMessageIds: string[];
  salience: number;
  category: MemoryNoteCategory;
  entityIds: string[];
  content: string;
  contentDigest: string;
  schemaVersion: typeof OPTMEM_SCHEMA_VERSION;
  createdAt: string;
}

export interface MemoryNoteSupersession {
  sessionId: string;
  noteId: string;
  supersededByNoteId: string;
  reason: string;
  createdAt: string;
}

export interface MemoryTreeNode {
  id: string;
  sessionId: string;
  scopeKey: string;
  visibility: "public" | "private";
  knownBy: string[];
  level: number;
  fromNoteSeq: number;
  toNoteSeq: number;
  sourceFromSeq: number;
  sourceToSeq: number;
  leftChildId?: string;
  rightChildId?: string;
  leafNoteId?: string;
  summary: string;
  entityIds: string[];
  sourceDigest: string;
  summaryVersion: typeof OPTMEM_SUMMARY_VERSION;
  compressionMode: "leaf" | "deterministic" | "llm";
  invalidated: boolean;
  createdAt: string;
}

export interface MemoryWakeEntry {
  nodeId: string;
  level: number;
  fromNoteSeq: number;
  toNoteSeq: number;
  sourceFromSeq: number;
  sourceToSeq: number;
  summary: string;
  entityIds: string[];
  canZoom: boolean;
  visibility: "public" | "private";
}

export interface MemoryZoomResult {
  node: MemoryTreeNode;
  children: MemoryTreeNode[];
  leaves: Array<EpisodicMemoryNote & { superseded?: boolean }>;
}

export interface MemoryCompressionSummary {
  rawNotesCount: number;
  rawNotesChars: number;
  wakeCoverNodes: number;
  wakeCoverChars: number;
  compressionRatio: number | null;
  totalRuns: number;
  totalNodesMerged: number;
  totalLatencyMs: number;
  totalInputTokens: number | null;
  totalOutputTokens: number | null;
  totalTokens: number | null;
}

export function detectSupersededWorldNoteTarget(
  note: Pick<EpisodicMemoryNote, "category" | "entityIds" | "content">,
):
  | {
      kind: "flag" | "npc_lifecycle";
      entityId: string;
      reason: string;
    }
  | undefined {
  if (note.category !== "world_change" || note.entityIds.length !== 1) {
    return undefined;
  }
  const entityId = note.entityIds[0];
  if (note.content.startsWith('World flag "')) {
    return {
      kind: "flag",
      entityId,
      reason: `World flag "${entityId}" updated to newer canonical state.`,
    };
  }
  if (
    / status became /u.test(note.content) ||
    / transitioned from /u.test(note.content)
  ) {
    return {
      kind: "npc_lifecycle",
      entityId,
      reason: `NPC "${entityId}" lifecycle updated to newer canonical state.`,
    };
  }
  return undefined;
}

export interface EpisodicMemoryExport {
  version: typeof OPTMEM_SCHEMA_VERSION;
  notes: EpisodicMemoryNote[];
  supersessions: MemoryNoteSupersession[];
}

// Pure TypeScript SHA-256 so shared/optmem stays browser- and Node-compatible.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(input: string): string {
  const utf8 = new TextEncoder().encode(input);
  const bitLen = utf8.length * 8;
  const totalBytes = Math.ceil((utf8.length + 9) / 64) * 64;
  const padded = new Uint8Array(totalBytes);
  padded.set(utf8);
  padded[utf8.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(totalBytes - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalBytes - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < totalBytes; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((val) => val.toString(16).padStart(8, "0"))
    .join("");
}

function canonicalString(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalString).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalString(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function buildMemoryScopeKey(
  visibility: "public" | "private",
  knownBy: readonly string[],
): {
  visibility: "public" | "private";
  knownBy: string[];
  scopeKey: string;
} {
  const normalizedKnownBy = [
    ...new Set(
      knownBy.map((entry) => entry.trim()).filter((entry) => entry.length > 0),
    ),
  ].sort();
  if (visibility === "public") {
    return {
      visibility: "public",
      knownBy: normalizedKnownBy,
      scopeKey: "public",
    };
  }
  return {
    visibility: "private",
    knownBy: normalizedKnownBy,
    scopeKey: `private:${JSON.stringify(normalizedKnownBy)}`,
  };
}

export function computeMemoryDigest(parts: Record<string, unknown>): string {
  return sha256Hex(canonicalString(parts));
}

export function deterministicTreeNodeId(
  scopeKey: string,
  level: number,
  fromNoteSeq: number,
  toNoteSeq: number,
  leafNoteId?: string,
): string {
  const digest = computeMemoryDigest({
    scopeKey,
    level,
    fromNoteSeq,
    toNoteSeq,
    ...(leafNoteId ? { leafNoteId } : {}),
  });
  return `mnode-${level}-${fromNoteSeq}-${toNoteSeq}-${digest.slice(0, 16)}`;
}

const SALIENT_MESSAGE_PATTERN =
  /\b(?:promise|promised|swear|swore|oath|deal|pact|agree|agreed|betray|betrayed|secret|clue|key|map|letter|murder|steal|stole|rob|robbery|save|saved|rescue|rescued|kill|killed|dead|alive|evidence|confess|confessed|exonerate|exonerated|wanted|innocent|quest|reward|debt|owe|owed|trust|janji|berjanji|sumpah|rahasia|khianat|mengkhianati|bukti|selamatkan|menyelamatkan|bunuh|tewas|mencuri|perampokan|misi|hutang|bebas|dibebaskan)\b/iu;

function collectEntityMentions(
  text: string,
  game: GameDefinition,
  extraIds: readonly string[] = [],
): string[] {
  const lower = text.normalize("NFKC").toLocaleLowerCase();
  const found = new Set<string>(extraIds.filter((id) => id.trim().length > 0));
  for (const npc of game.npcs) {
    if (
      lower.includes(npc.id.toLocaleLowerCase()) ||
      lower.includes(npc.name.toLocaleLowerCase())
    ) {
      found.add(npc.id);
    }
  }
  for (const item of game.items) {
    if (
      lower.includes(item.id.toLocaleLowerCase()) ||
      lower.includes(item.name.toLocaleLowerCase())
    ) {
      found.add(item.id);
    }
  }
  for (const location of game.worldMap?.locations ?? []) {
    if (
      lower.includes(location.id.toLocaleLowerCase()) ||
      lower.includes(location.name.toLocaleLowerCase())
    ) {
      found.add(location.id);
    }
  }
  return [...found].sort().slice(0, 24);
}

function clampNoteText(text: string): string {
  const trimmed = text.replace(/\s+/gu, " ").trim();
  if (trimmed.length <= OPTMEM_MAX_NOTE_CHARS) return trimmed;
  return `${trimmed.slice(0, OPTMEM_MAX_NOTE_CHARS - 1).trimEnd()}…`;
}

export function extractSalientMemoryNotes(input: {
  sessionId: string;
  previousState?: SessionState;
  nextState: SessionState;
  game: GameDefinition;
  messages: readonly Message[];
  questMemoryNotes?: readonly QuestMemoryNote[];
  questEvents?: readonly QuestEventRecord[];
  worldEventId?: string;
  occurredAt: string;
}): Array<Omit<EpisodicMemoryNote, "noteSeq">> {
  const {
    sessionId,
    previousState,
    nextState,
    game,
    messages,
    questMemoryNotes = [],
    questEvents = [],
    worldEventId,
    occurredAt,
  } = input;
  const seqValues = messages.map((m) => m.sequence);
  const msgFromSeq = seqValues.length ? Math.min(...seqValues) : 0;
  const msgToSeq = seqValues.length ? Math.max(...seqValues) : 0;
  const messageIds = messages.map((m) => m.id);
  const candidates = new Map<string, Omit<EpisodicMemoryNote, "noteSeq">>();

  const pushNote = (params: {
    visibility: "public" | "private";
    knownBy: readonly string[];
    sourceKind: MemoryNoteSourceKind;
    sourceEventId?: string;
    sourceFromSeq: number;
    sourceToSeq: number;
    sourceMessageIds: string[];
    salience: number;
    category: MemoryNoteCategory;
    entityIds: string[];
    content: string;
  }) => {
    const content = clampNoteText(params.content);
    if (!content) return;
    const scope = buildMemoryScopeKey(params.visibility, params.knownBy);
    const contentDigest = computeMemoryDigest({
      scopeKey: scope.scopeKey,
      category: params.category,
      content,
    });
    const dedupKey = `${scope.scopeKey}\u0000${contentDigest}`;
    if (candidates.has(dedupKey)) return;
    candidates.set(dedupKey, {
      id: `mem-${contentDigest.slice(0, 24)}`,
      sessionId,
      scopeKey: scope.scopeKey,
      visibility: scope.visibility,
      knownBy: scope.knownBy,
      sourceKind: params.sourceKind,
      ...(params.sourceEventId === undefined
        ? {}
        : { sourceEventId: params.sourceEventId }),
      sourceFromSeq: Math.max(0, params.sourceFromSeq),
      sourceToSeq: Math.max(params.sourceFromSeq, params.sourceToSeq),
      sourceMessageIds: [...params.sourceMessageIds],
      salience: Math.max(1, Math.min(10, Math.round(params.salience))),
      category: params.category,
      entityIds: [...new Set(params.entityIds)].sort().slice(0, 24),
      content,
      contentDigest,
      schemaVersion: OPTMEM_SCHEMA_VERSION,
      createdAt: occurredAt,
    });
  };

  // 1. Committed quest memory notes (high salience, exact scope preserved)
  for (const qNote of questMemoryNotes) {
    pushNote({
      visibility: qNote.visibility,
      knownBy: qNote.knownBy,
      sourceKind: "quest_event",
      sourceEventId: qNote.eventId,
      sourceFromSeq: msgFromSeq,
      sourceToSeq: msgToSeq,
      sourceMessageIds: messageIds,
      salience: 9,
      category: "quest",
      entityIds: collectEntityMentions(qNote.content, game, [qNote.actor]),
      content: qNote.content,
    });
  }

  // 2. Quest events without explicit memory notes (e.g. npc lifecycle / commands)
  for (const qEvent of questEvents) {
    if (qEvent.type === "npc_lifecycle_changed") {
      const npcName =
        game.npcs.find((n) => n.id === qEvent.npcId)?.name ?? qEvent.npcId;
      pushNote({
        visibility: "public",
        knownBy: [],
        sourceKind: "quest_event",
        sourceEventId: qEvent.eventId,
        sourceFromSeq: msgFromSeq,
        sourceToSeq: msgToSeq,
        sourceMessageIds: messageIds,
        salience: 10,
        category: "world_change",
        entityIds: [qEvent.npcId],
        content: `${npcName} (${qEvent.npcId}) transitioned from ${qEvent.from} to ${qEvent.to}.`,
      });
    } else if (qEvent.type === "command") {
      pushNote({
        visibility: "private",
        knownBy: ["player"],
        sourceKind: "quest_event",
        sourceEventId: qEvent.eventId,
        sourceFromSeq: msgFromSeq,
        sourceToSeq: msgToSeq,
        sourceMessageIds: messageIds,
        salience: 9,
        category: "decision",
        entityIds:
          qEvent.command.type === "switch_side"
            ? [qEvent.command.fromQuestId, qEvent.command.toQuestId]
            : [qEvent.command.questId],
        content:
          qEvent.command.type === "switch_side"
            ? `Player switched quest allegiance from ${qEvent.command.fromQuestId} to ${qEvent.command.toQuestId}.`
            : `Player issued quest command ${qEvent.command.type} on ${qEvent.command.questId}.`,
      });
    }
  }

  // 3. Newly added canonical facts (preserving exact visibility & knownBy)
  const prevFactIds = new Set(previousState?.facts.map((f) => f.id) ?? []);
  for (const fact of nextState.facts) {
    if (prevFactIds.has(fact.id)) continue;
    pushNote({
      visibility: fact.visibility,
      knownBy: fact.knownBy,
      sourceKind: "fact",
      ...(worldEventId === undefined ? {} : { sourceEventId: worldEventId }),
      sourceFromSeq: msgFromSeq,
      sourceToSeq: msgToSeq,
      sourceMessageIds: messageIds,
      salience: fact.visibility === "private" ? 9 : 8,
      category: "fact",
      entityIds: collectEntityMentions(fact.text, game, [fact.id]),
      content: fact.text,
    });
  }

  // 4. World & relationship state diffs
  if (previousState) {
    const prevFlags = previousState.world.flags ?? {};
    const nextFlags = nextState.world.flags ?? {};
    for (const flagId of Object.keys({ ...prevFlags, ...nextFlags }).sort()) {
      if (prevFlags[flagId] !== nextFlags[flagId]) {
        pushNote({
          visibility: "public",
          knownBy: [],
          sourceKind: "world_event",
          ...(worldEventId === undefined
            ? {}
            : { sourceEventId: worldEventId }),
          sourceFromSeq: msgFromSeq,
          sourceToSeq: msgToSeq,
          sourceMessageIds: messageIds,
          salience: 8,
          category: "world_change",
          entityIds: [flagId],
          content: `World flag "${flagId}" changed to ${String(nextFlags[flagId])}.`,
        });
      }
    }

    const prevLifecycle = previousState.world.npcLifecycle ?? {};
    const nextLifecycle = nextState.world.npcLifecycle ?? {};
    for (const npcId of Object.keys({
      ...prevLifecycle,
      ...nextLifecycle,
    }).sort()) {
      if (prevLifecycle[npcId] !== nextLifecycle[npcId]) {
        const npcName = game.npcs.find((n) => n.id === npcId)?.name ?? npcId;
        pushNote({
          visibility: "public",
          knownBy: [],
          sourceKind: "world_event",
          ...(worldEventId === undefined
            ? {}
            : { sourceEventId: worldEventId }),
          sourceFromSeq: msgFromSeq,
          sourceToSeq: msgToSeq,
          sourceMessageIds: messageIds,
          salience: 10,
          category: "world_change",
          entityIds: [npcId],
          content: `${npcName} (${npcId}) status became ${String(nextLifecycle[npcId])}.`,
        });
      }
    }

    if (
      previousState.world.locationId !== nextState.world.locationId ||
      previousState.world.location !== nextState.world.location
    ) {
      pushNote({
        visibility: "private",
        knownBy: ["player"],
        sourceKind: "world_event",
        ...(worldEventId === undefined ? {} : { sourceEventId: worldEventId }),
        sourceFromSeq: msgFromSeq,
        sourceToSeq: msgToSeq,
        sourceMessageIds: messageIds,
        salience: 6,
        category: "event",
        entityIds: nextState.world.locationId
          ? [nextState.world.locationId]
          : [],
        content: `Player moved to ${nextState.world.location}${nextState.world.locationId ? ` (${nextState.world.locationId})` : ""}.`,
      });
    }

    const prevRelMap = new Map(
      previousState.relationships.map((r) => [r.npcId, r.values]),
    );
    for (const rel of nextState.relationships) {
      const prevVals = prevRelMap.get(rel.npcId) ?? {};
      const npcName =
        game.npcs.find((n) => n.id === rel.npcId)?.name ?? rel.npcId;
      for (const [metricId, nextVal] of Object.entries(rel.values)) {
        const prevVal = prevVals[metricId] ?? 0;
        const delta = nextVal - prevVal;
        if (Math.abs(delta) >= 5) {
          pushNote({
            visibility: "private",
            knownBy: ["player", rel.npcId],
            sourceKind: "world_event",
            ...(worldEventId === undefined
              ? {}
              : { sourceEventId: worldEventId }),
            sourceFromSeq: msgFromSeq,
            sourceToSeq: msgToSeq,
            sourceMessageIds: messageIds,
            salience: Math.abs(delta) >= 15 ? 9 : 7,
            category: "relationship",
            entityIds: [rel.npcId, metricId],
            content: `Relationship ${metricId} with ${npcName} changed from ${prevVal} to ${nextVal}.`,
          });
        }
      }
    }
  }

  // 5. Salient dialogue/action messages (skip throwaway chitchat)
  for (const message of messages) {
    if (message.role === "SYSTEM_EVENT") continue;
    const trimmed = message.content.trim();
    if (!trimmed) continue;
    const hasCheck = message.check !== undefined;
    const hasSignal = SALIENT_MESSAGE_PATTERN.test(trimmed);
    const mentionsKnownEntity = collectEntityMentions(trimmed, game).length > 0;
    const isSalient =
      hasCheck || hasSignal || (trimmed.length >= 120 && mentionsKnownEntity);
    if (!isSalient) continue;

    const visibility = message.visibility ?? "private";
    const knownBy =
      message.visibility === undefined ? ["player"] : (message.knownBy ?? []);
    const category: MemoryNoteCategory =
      /\b(?:promise|promised|swear|swore|oath|janji|sumpah)\b/iu.test(trimmed)
        ? "promise"
        : /\b(?:secret|reveal|confess|rahasia)\b/iu.test(trimmed)
          ? "reveal"
          : message.role === "PLAYER"
            ? "decision"
            : "event";
    const prefix =
      message.role === "PLAYER"
        ? `Turn ${message.sequence} [Player]: `
        : message.speakerId
          ? `Turn ${message.sequence} [${message.speakerId}]: `
          : `Turn ${message.sequence}: `;
    pushNote({
      visibility,
      knownBy,
      sourceKind: "message_turn",
      ...(worldEventId === undefined ? {} : { sourceEventId: worldEventId }),
      sourceFromSeq: message.sequence,
      sourceToSeq: message.sequence,
      sourceMessageIds: [message.id],
      salience: hasCheck ? 8 : hasSignal ? 7 : 5,
      category,
      entityIds: collectEntityMentions(
        trimmed,
        game,
        message.speakerId ? [message.speakerId] : [],
      ),
      content: `${prefix}${trimmed}`,
    });
  }

  return [...candidates.values()];
}

export function deterministicMergeSummaries(
  left: {
    summary: string;
    entityIds: string[];
    sourceFromSeq: number;
    sourceToSeq: number;
  },
  right: {
    summary: string;
    entityIds: string[];
    sourceFromSeq: number;
    sourceToSeq: number;
  },
  maxChars = OPTMEM_MAX_SUMMARY_CHARS,
): { summary: string; entityIds: string[] } {
  const entityIds = [
    ...new Set([...left.entityIds, ...right.entityIds]),
  ].sort();
  const clean = (text: string) => text.replace(/\s+/gu, " ").trim();
  const leftText = clean(left.summary);
  const rightText = clean(right.summary);
  const combined =
    leftText && rightText
      ? `${leftText} | ${rightText}`
      : leftText || rightText;
  if (combined.length <= maxChars) {
    return { summary: combined, entityIds };
  }
  const half = Math.max(40, Math.floor((maxChars - 5) / 2));
  const clip = (text: string, limit: number) =>
    text.length <= limit
      ? text
      : `${text.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
  const compact = `${clip(leftText, half)} | ${clip(rightText, maxChars - half - 3)}`;
  return {
    summary:
      compact.length <= maxChars
        ? compact
        : `${compact.slice(0, maxChars - 1).trimEnd()}…`,
    entityIds,
  };
}

function selectSingleScopeCover(
  nodes: readonly MemoryTreeNode[],
  maxNodes: number,
): MemoryTreeNode[] {
  const validNodes = nodes.filter((node) => !node.invalidated);
  const pool = validNodes.length > 0 ? validNodes : nodes;
  if (pool.length === 0) return [];
  const maxNoteSeq = Math.max(...pool.map((node) => node.toNoteSeq));
  if (maxNoteSeq < 1) return [];

  const byEnd = new Map<number, MemoryTreeNode[]>();
  for (const node of pool) {
    const bucket = byEnd.get(node.toNoteSeq);
    if (bucket) bucket.push(node);
    else byEnd.set(node.toNoteSeq, [node]);
  }
  for (const bucket of byEnd.values()) {
    bucket.sort((a, b) => b.level - a.level || a.fromNoteSeq - b.fromNoteSeq);
  }

  const chosen: MemoryTreeNode[] = [];
  let cursor = maxNoteSeq;

  while (cursor >= 1 && chosen.length < maxNodes) {
    const age = maxNoteSeq - cursor + 1;
    // Age-weighted exponential window: recent notes stay granular (level 0),
    // older notes step up to exponentially larger binary tree nodes -> O(log N) cover.
    const maxSpan = age <= 2 ? 1 : age;
    const candidates = byEnd.get(cursor);
    let pick: MemoryTreeNode | undefined;
    if (candidates) {
      pick =
        candidates.find(
          (node) => node.toNoteSeq - node.fromNoteSeq + 1 <= maxSpan,
        ) ?? candidates[candidates.length - 1];
    } else {
      let bestEnd = 0;
      for (const endSeq of byEnd.keys()) {
        if (endSeq < cursor && endSeq > bestEnd) bestEnd = endSeq;
      }
      if (bestEnd === 0) break;
      cursor = bestEnd;
      continue;
    }

    if (!pick) {
      cursor -= 1;
      continue;
    }

    chosen.push(pick);
    cursor = pick.fromNoteSeq - 1;
  }

  return chosen;
}

export function selectOptMemWakeCover(
  nodes: readonly MemoryTreeNode[],
  options: { maxNodes?: number; maxChars?: number } = {},
): MemoryWakeEntry[] {
  const maxNodes = options.maxNodes ?? 16;
  const maxChars = options.maxChars ?? 3_200;
  if (nodes.length === 0 || maxNodes <= 0 || maxChars <= 0) return [];

  const byScope = new Map<string, MemoryTreeNode[]>();
  for (const node of nodes) {
    const bucket = byScope.get(node.scopeKey);
    if (bucket) bucket.push(node);
    else byScope.set(node.scopeKey, [node]);
  }

  const perScopeNodes = [...byScope.values()].flatMap((scopeNodes) =>
    selectSingleScopeCover(scopeNodes, maxNodes),
  );

  // Prioritize coverage across history while respecting maxNodes:
  // keep highest-level summaries + newest leaves within maxNodes.
  const prioritized = [...perScopeNodes].sort(
    (a, b) =>
      b.sourceToSeq - a.sourceToSeq ||
      b.level - a.level ||
      a.scopeKey.localeCompare(b.scopeKey),
  );

  const selected = prioritized
    .slice(0, maxNodes)
    .sort(
      (a, b) =>
        a.sourceFromSeq - b.sourceFromSeq ||
        a.fromNoteSeq - b.fromNoteSeq ||
        a.level - b.level,
    );

  const overheadPerEntry = 32;
  const maxSummaryBudget = Math.max(
    40,
    Math.floor(
      (maxChars - selected.length * overheadPerEntry) /
        Math.max(1, selected.length),
    ),
  );
  const totalUnclipped = selected.reduce(
    (acc, n) => acc + n.summary.length + overheadPerEntry,
    0,
  );

  return selected.map((node) => {
    const summary =
      totalUnclipped <= maxChars || node.summary.length <= maxSummaryBudget
        ? node.summary
        : `${node.summary.slice(0, Math.max(1, maxSummaryBudget - 1)).trimEnd()}…`;
    return {
      nodeId: node.id,
      level: node.level,
      fromNoteSeq: node.fromNoteSeq,
      toNoteSeq: node.toNoteSeq,
      sourceFromSeq: node.sourceFromSeq,
      sourceToSeq: node.sourceToSeq,
      summary,
      entityIds: node.entityIds,
      canZoom: node.level > 0,
      visibility: node.visibility,
    };
  });
}
