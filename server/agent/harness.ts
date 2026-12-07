import { tool, type ToolSet } from "ai";
import { z } from "zod";
import {
  applyNarratorEffects,
  EngineError,
  isLoreDiscoveryActionAllowed,
  parseNarratorResponse,
  runCheck,
  validateCheckRequest,
  type EffectContext,
  type NarratorApplyResult,
} from "../../shared/engine.js";
import type { NarratorResponse } from "../../shared/narrator-response.js";
import type {
  AgentTraceClassification,
  CheckRecord,
  ContextTelemetry,
  GameSession,
} from "../../shared/types.js";
import { applyWorldProposal } from "../../shared/world.js";
import type { MovementCandidate } from "../../shared/world.js";
import type { NarratorDraft } from "../agent.js";
import {
  buildNarratorContext,
  buildNarratorRepair,
  npcContext,
  selectPrincipalNpc,
  type NarratorContextInput,
  type PreparedNarratorContext,
  NarratorContextError,
  DEFAULT_CONTEXT_POLICY,
} from "./context.js";
import type { MemoryHit, MemorySearch, ZoomMemory } from "./knowledge.js";
import type { AgentValidation } from "./runtime.js";
import { publicItemEffects } from "../item-projection.js";

const MAX_MEMORY_RESULTS = 5;
const MAX_MEMORY_CHARS = 4_000;

const DISCOVERY_REPAIR_ISSUE =
  "One or more lore discovery effects are not available for this run.";

const SEARCH_MEMORY_SCHEMA = z
  .object({
    query: z.string().trim().min(1).max(500),
    npcId: z.string().min(1).max(200).nullish(),
  })
  .strict();
const ZOOM_MEMORY_SCHEMA = z
  .object({
    nodeId: z.string().trim().min(1).max(200),
    depth: z.number().int().min(1).max(4).nullish(),
  })
  .strict();
const NPC_SCHEMA = z.object({ npcId: z.string().min(1).max(200) }).strict();
const ITEM_SCHEMA = z.object({ itemId: z.string().min(1).max(200) }).strict();
const CHECK_SCHEMA = z
  .object({
    attributeId: z.string().min(1).max(200),
    difficulty: z.number().int().nonnegative(),
    mode: z.enum(["OFF", "LOW", "NORMAL", "HIGH"]),
    npcId: z.string().min(1).max(200).nullish(),
  })
  .strict();
const STRICT_SEARCH_MEMORY_SCHEMA = SEARCH_MEMORY_SCHEMA.extend({
  npcId: z.string().min(1).max(200).nullable(),
});
const STRICT_ZOOM_MEMORY_SCHEMA = ZOOM_MEMORY_SCHEMA.extend({
  depth: z.number().int().min(1).max(4).nullable(),
});
const STRICT_CHECK_SCHEMA = CHECK_SCHEMA.extend({
  npcId: z.string().min(1).max(200).nullable(),
});

export interface NarratorHarness {
  context: PreparedNarratorContext;
  tools: ToolSet;
  validate(input: {
    text: string;
    structuredOutput?: unknown;
    structuredOutputError: boolean;
    finishReason: string | null;
    outputMode: "structured" | "legacy" | "legacy_fallback";
  }): AgentValidation<NarratorDraft>;
  repair(input: {
    reason: string;
    previousText: string;
    suppressPreviousResponse: boolean;
  }): { system: string; prompt: string };
  getTelemetry(): ContextTelemetry;
}

function stripFences(text: string): string {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  return fenced ? fenced[1].trim() : text.trim();
}

// Models that are not in JSON mode sometimes wrap the payload in a sentence or
// append commentary after it. JSON.parse alone would reject a usable answer,
// so fall back to the first balanced object or array in the text. The result is
// still parsed and domain-validated afterwards.
function balancedSlice(text: string, start: number): string | undefined {
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === open) depth += 1;
    else if (char === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return undefined;
}

export function parseNarratorJson(text: string): unknown {
  const body = stripFences(text);
  try {
    return JSON.parse(body);
  } catch (error) {
    const start = body.search(/[[{]/);
    if (start >= 0) {
      const candidate = balancedSlice(body, start);
      if (candidate !== undefined) return JSON.parse(candidate);
    }
    throw error;
  }
}

export class ToolRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolRejectedError";
  }
}

export type MemorySearchToolOutput = MemoryHit[];

export interface NpcDetailsToolOutput {
  id: string;
  name: string;
  description?: string;
  personality: string[];
  background?: string;
  role?: string;
  voice?: string;
  goals: string[];
  attributes?: Record<string, number>;
  relationship: Record<string, number>;
  knowledge: {
    privateKnowledge: string[];
    knownFacts: Array<{ id: string; text: string }>;
  };
}

export interface ItemDetailsToolOutput {
  id: string;
  name: string;
  description?: string;
  stackable: boolean;
  maxStack?: number;
  consumable: boolean;
  effects: ReturnType<typeof publicItemEffects>;
  tags: string[];
  quantity: number;
}

export type RunCheckToolOutput = CheckRecord;

function npcDetails(
  session: GameSession,
  npcId: string,
  principalNpcId: string | undefined,
): NpcDetailsToolOutput {
  if (!principalNpcId || npcId !== principalNpcId) {
    throw new ToolRejectedError(
      "NPC detail hanya tersedia untuk interlocutor terpilih.",
    );
  }
  const npc = session.definitionSnapshot.npcs.find(
    (entry) => entry.id === npcId,
  );
  if (!npc) {
    throw new ToolRejectedError("NPC ID tidak ada di snapshot session.");
  }
  const relationship =
    session.state.relationships.find((entry) => entry.npcId === npc.id)
      ?.values ?? {};
  const knownFacts = session.state.facts
    .filter(
      (fact) => fact.visibility === "public" || fact.knownBy.includes(npc.id),
    )
    .slice(0, 24)
    .map(({ id, text }) => ({ id, text: text.slice(0, 500) }));
  return {
    ...npcContext(npc),
    relationship: Object.fromEntries(Object.entries(relationship).slice(0, 24)),
    knowledge: {
      privateKnowledge: npc.privateKnowledge
        .slice(0, 12)
        .map((text) => text.slice(0, 500)),
      knownFacts,
    },
  };
}

function itemDetails(
  session: GameSession,
  itemId: string,
): ItemDetailsToolOutput {
  const item = session.definitionSnapshot.items.find(
    (entry) => entry.id === itemId,
  );
  if (!item) {
    throw new ToolRejectedError("Item ID tidak ada di snapshot session.");
  }
  const quantity =
    session.state.inventory.find((entry) => entry.itemId === itemId)
      ?.quantity ?? 0;
  if (quantity <= 0) {
    throw new ToolRejectedError("Item tidak ada di inventory session.");
  }
  return { ...item, effects: publicItemEffects(item.effects), quantity };
}

function boundedMemoryHits(
  hits: MemoryHit[],
  limit: number,
  maxChars: number,
): MemoryHit[] {
  const bounded: MemoryHit[] = [];
  for (const hit of hits) {
    if (
      bounded.length >= limit ||
      !hit ||
      typeof hit.id !== "string" ||
      typeof hit.text !== "string"
    ) {
      continue;
    }
    const id = hit.id.slice(0, 200);
    let low = 1;
    let high = hit.text.length;
    let best = 0;
    while (low <= high) {
      const middle = Math.ceil((low + high) / 2);
      const candidate = [
        ...bounded,
        {
          kind: hit.kind,
          id,
          text: hit.text.slice(0, middle),
          ...(hit.sequence === undefined ? {} : { sequence: hit.sequence }),
          ...(hit.role === undefined ? {} : { role: hit.role }),
          ...(hit.speakerId === undefined ? {} : { speakerId: hit.speakerId }),
          createdAt: hit.createdAt,
        },
      ];
      if (JSON.stringify(candidate).length <= maxChars) {
        best = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    if (best === 0) continue;
    bounded.push({
      kind: hit.kind,
      id,
      text: hit.text.slice(0, best),
      ...(hit.sequence === undefined ? {} : { sequence: hit.sequence }),
      ...(hit.role === undefined ? {} : { role: hit.role }),
      ...(hit.speakerId === undefined ? {} : { speakerId: hit.speakerId }),
      createdAt: hit.createdAt,
    });
  }
  return bounded;
}

function boundedToolDetail<T>(value: T, kind: string): T {
  if (JSON.stringify(value).length > MAX_MEMORY_CHARS) {
    throw new Error(
      `${kind} detail melebihi batas ${MAX_MEMORY_CHARS} karakter.`,
    );
  }
  return value;
}

export function createNarratorHarness(input: {
  input: NarratorContextInput;
  searchMemory: MemorySearch;
  zoomMemory?: ZoomMemory;
  signal: AbortSignal;
}): NarratorHarness {
  const { searchMemory, zoomMemory, signal } = input;
  const session = input.input.session;
  const discoveredLoreIds = new Set(
    session.state.world.discoveredLoreIds ?? [],
  );
  const principalNpcId = selectPrincipalNpc(
    session,
    input.input.playerAction,
    input.input.worldMap,
    input.input.movement,
  );
  const actorScopedLore = (entries: EffectContext["loreEntries"] | undefined) =>
    (entries ?? []).filter(
      (entry) =>
        !entry.metadata.actorId ||
        entry.metadata.actorId === principalNpcId ||
        (entry.visibility === "discovery" && discoveredLoreIds.has(entry.id)),
    );
  const promptLore = actorScopedLore(input.input.lore);
  const effectLore = actorScopedLore(input.input.effectContext?.loreEntries);
  const promptLoreIds = new Set(promptLore.map(({ id }) => id));
  const discoveryHandlesByLoreId = new Map<string, string>();
  const discoveryLoreIdsByHandle = new Map<string, string>();
  const discoveryAction = input.input.effectContext?.playerAction ?? "";
  const worldMapForEffects = input.input.effectContext?.worldMap;
  const movement = input.input.movement;
  let effectiveLocationId = session.state.world.locationId;
  if (movement?.kind === "allowed") {
    const destinationExists =
      movement.fromId === effectiveLocationId &&
      input.input.worldMap?.locations.some(({ id }) => id === movement.toId) ===
        true &&
      worldMapForEffects?.locations.some(({ id }) => id === movement.toId) ===
        true;
    effectiveLocationId = destinationExists ? movement.toId : undefined;
  }
  const locationIsKnown =
    effectiveLocationId !== undefined &&
    worldMapForEffects?.locations.some(
      ({ id }) => id === effectiveLocationId,
    ) === true &&
    (!input.input.worldMap ||
      input.input.worldMap.locations.some(
        ({ id }) => id === effectiveLocationId,
      ));
  if (
    input.input.kind === "turn" &&
    worldMapForEffects &&
    locationIsKnown &&
    effectiveLocationId
  ) {
    for (const entry of effectLore) {
      if (
        entry.visibility !== "discovery" ||
        discoveredLoreIds.has(entry.id) ||
        !promptLoreIds.has(entry.id) ||
        !entry.metadata.discoverAt?.includes(effectiveLocationId) ||
        !isLoreDiscoveryActionAllowed(entry, discoveryAction)
      ) {
        continue;
      }
      const handle = `discovery-candidate:${crypto.randomUUID()}`;
      discoveryHandlesByLoreId.set(entry.id, handle);
      discoveryLoreIdsByHandle.set(handle, entry.id);
    }
  }
  const allowlistedEffectLore = effectLore.filter(
    (entry) =>
      entry.visibility === "discovery" &&
      (discoveredLoreIds.has(entry.id) ||
        discoveryHandlesByLoreId.has(entry.id)),
  );
  const allowlistedDiscoveredLoreIds = new Set(
    allowlistedEffectLore
      .filter(({ id }) => discoveredLoreIds.has(id))
      .map(({ id }) => id),
  );
  const runInput: NarratorContextInput = {
    ...input.input,
    lore: promptLore,
    ...(input.input.effectContext
      ? {
          effectContext: {
            ...input.input.effectContext,
            loreEntries: allowlistedEffectLore,
          },
        }
      : {}),
  };
  const context = buildNarratorContext(
    runInput,
    discoveryHandlesByLoreId,
    discoveryLoreIdsByHandle,
  );
  let contextTelemetry = context.telemetry;
  let toolCalls = 0;
  let repairCount = 0;
  let usedCheck: { key: string; result: CheckRecord } | undefined;
  let memoryResults = 0;
  let memoryChars = 0;
  const policy = runInput.contextPolicy ?? DEFAULT_CONTEXT_POLICY;
  const baseContextChars = context.telemetry.contextChars;
  let toolContextChars = 0;
  const estimateContext = (chars: number) =>
    input.input.estimateTokens?.(
      chars,
      session.ai.provider,
      session.ai.model,
    ) ?? { approximateTokens: Math.ceil(chars / 4), method: "chars-per-4" };
  const availableToolChars = () => {
    let low = 0;
    let high = Math.max(
      0,
      Math.min(
        MAX_MEMORY_CHARS,
        policy.maxContextChars - baseContextChars - toolContextChars,
      ),
    );
    let available = 0;
    while (low <= high) {
      const middle = Math.ceil((low + high) / 2);
      if (
        estimateContext(baseContextChars + toolContextChars + middle)
          .approximateTokens <= policy.maxContextTokens
      ) {
        available = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return available;
  };
  const includeToolResult = <T>(value: T): T => {
    const resultChars = JSON.stringify(value).length;
    const contextChars = baseContextChars + toolContextChars + resultChars;
    const estimate = estimateContext(contextChars);
    const telemetry: ContextTelemetry = {
      ...contextTelemetry,
      contextChars,
      approximateTokens: estimate.approximateTokens,
      tokenEstimateMethod: estimate.method,
      sections: {
        ...contextTelemetry.sections,
        toolResults: {
          chars: toolContextChars + resultChars,
          count: toolCalls,
          omitted: 0,
        },
      },
    };
    contextTelemetry = telemetry;
    if (
      contextChars > policy.maxContextChars ||
      estimate.approximateTokens > policy.maxContextTokens
    ) {
      throw new NarratorContextError(
        contextChars,
        policy.maxContextChars,
        estimate.approximateTokens,
        policy.maxContextTokens,
        telemetry,
      );
    }
    toolContextChars += resultChars;
    return value;
  };

  const tools: ToolSet = {
    search_memory: tool({
      description:
        "Search committed story and quest memory for the server-selected interlocutor; without one, search player-visible messages, facts, and quest notes.",
      inputSchema:
        session.ai.provider === "gemini"
          ? STRICT_SEARCH_MEMORY_SCHEMA
          : SEARCH_MEMORY_SCHEMA,
      strict: session.ai.provider === "gemini",
      execute: async (raw) => {
        signal.throwIfAborted();
        const { query, npcId: requestedNpcId } =
          SEARCH_MEMORY_SCHEMA.parse(raw);
        const npcId = requestedNpcId ?? undefined;
        toolCalls += 1;
        const remainingHits = MAX_MEMORY_RESULTS - memoryResults;
        const remainingChars = Math.min(
          MAX_MEMORY_CHARS - memoryChars,
          availableToolChars(),
        );
        if (
          (principalNpcId
            ? npcId !== undefined && npcId !== principalNpcId
            : npcId !== undefined) ||
          remainingHits <= 0 ||
          remainingChars < 2
        ) {
          return includeToolResult([]);
        }
        memoryResults += remainingHits;
        memoryChars += remainingChars;
        try {
          const hits = await searchMemory(query, {
            ...(principalNpcId ? { npcId: principalNpcId } : {}),
            limit: remainingHits,
            maxChars: remainingChars,
            signal,
          });
          signal.throwIfAborted();
          if (!Array.isArray(hits)) {
            throw new Error("Memory search returned invalid data.");
          }
          const visibleHits = hits.filter((hit) => {
            if (hit.kind === "message" || hit.visibility === "public") {
              return true;
            }
            return (
              hit.visibility === "private" &&
              hit.knownBy?.includes(principalNpcId ?? "player") === true
            );
          });
          const bounded = boundedMemoryHits(
            visibleHits,
            remainingHits,
            remainingChars,
          );
          const result = includeToolResult(bounded);
          memoryResults -= remainingHits - bounded.length;
          memoryChars -= remainingChars - JSON.stringify(bounded).length;
          return result;
        } catch (error) {
          memoryResults -= remainingHits;
          memoryChars -= remainingChars;
          throw error;
        }
      },
    }),
    get_npc_details: tool({
      description:
        "Read only the server-selected interlocutor's details and scoped knowledge.",
      inputSchema: NPC_SCHEMA,
      strict: true,
      execute: (raw) => {
        signal.throwIfAborted();
        toolCalls += 1;
        return includeToolResult(
          boundedToolDetail(
            npcDetails(session, NPC_SCHEMA.parse(raw).npcId, principalNpcId),
            "NPC",
          ),
        );
      },
    }),
    get_item_details: tool({
      description: "Read one held item definition from the session snapshot.",
      inputSchema: ITEM_SCHEMA,
      strict: true,
      execute: (raw) => {
        signal.throwIfAborted();
        toolCalls += 1;
        return includeToolResult(
          boundedToolDetail(
            itemDetails(session, ITEM_SCHEMA.parse(raw).itemId),
            "Item",
          ),
        );
      },
    }),
    ...(zoomMemory
      ? {
          zoom_memory: tool({
            description:
              "Drill down into an OptMem episodic summary node to inspect its child nodes and underlying raw memory notes.",
            inputSchema:
              session.ai.provider === "gemini"
                ? STRICT_ZOOM_MEMORY_SCHEMA
                : ZOOM_MEMORY_SCHEMA,
            strict: session.ai.provider === "gemini",
            execute: async (raw) => {
              signal.throwIfAborted();
              toolCalls += 1;
              const parsed = ZOOM_MEMORY_SCHEMA.parse(raw);
              const zoomed = zoomMemory(
                parsed.nodeId,
                parsed.depth ?? undefined,
              );
              signal.throwIfAborted();
              if (!zoomed) {
                throw new ToolRejectedError(
                  "Memory node tidak ditemukan atau di luar cakupan akses.",
                );
              }
              const audience = principalNpcId ?? "player";
              const isVisible = (entry: {
                visibility: "public" | "private";
                knownBy: string[];
              }) =>
                entry.visibility === "public" ||
                entry.knownBy.includes(audience);
              if (!isVisible(zoomed.node)) {
                throw new ToolRejectedError(
                  "Memory node di luar cakupan akses principal.",
                );
              }
              const payload = {
                node: {
                  nodeId: zoomed.node.id,
                  level: zoomed.node.level,
                  sourceFromSeq: zoomed.node.sourceFromSeq,
                  sourceToSeq: zoomed.node.sourceToSeq,
                  summary: zoomed.node.summary.slice(0, 600),
                },
                children: zoomed.children
                  .filter(isVisible)
                  .slice(0, 8)
                  .map((child) => ({
                    nodeId: child.id,
                    level: child.level,
                    sourceFromSeq: child.sourceFromSeq,
                    sourceToSeq: child.sourceToSeq,
                    summary: child.summary.slice(0, 400),
                    canZoom: child.level > 0,
                  })),
                leaves: zoomed.leaves
                  .filter(isVisible)
                  .slice(0, 8)
                  .map((leaf) => ({
                    id: leaf.id,
                    sourceFromSeq: leaf.sourceFromSeq,
                    sourceToSeq: leaf.sourceToSeq,
                    category: leaf.category,
                    content: leaf.content.slice(0, 350),
                    ...(leaf.superseded ? { superseded: true } : {}),
                  })),
              };
              while (
                JSON.stringify(payload).length >
                  Math.min(MAX_MEMORY_CHARS, availableToolChars()) &&
                (payload.leaves.length > 0 || payload.children.length > 0)
              ) {
                if (payload.leaves.length > 0) payload.leaves.pop();
                else payload.children.pop();
              }
              return includeToolResult(
                boundedToolDetail(payload, "MemoryZoom"),
              );
            },
          }),
        }
      : {}),
    ...(input.input.kind === "turn"
      ? {
          run_check: tool({
            description:
              "Resolve one RPG check using the shared engine; an exact repeat returns the same result.",
            inputSchema:
              session.ai.provider === "gemini"
                ? STRICT_CHECK_SCHEMA
                : CHECK_SCHEMA,
            strict: session.ai.provider === "gemini",
            execute: (raw) => {
              signal.throwIfAborted();
              toolCalls += 1;
              const parsed = CHECK_SCHEMA.parse(raw);
              const params = { ...parsed, npcId: parsed.npcId ?? undefined };
              if (
                params.npcId !== undefined &&
                params.npcId !== principalNpcId
              ) {
                throw new ToolRejectedError(
                  "NPC checks are limited to the server-selected interlocutor.",
                );
              }
              const key = JSON.stringify([
                params.attributeId,
                params.difficulty,
                params.mode,
                params.npcId ?? null,
              ]);
              if (usedCheck) {
                if (usedCheck.key !== key) {
                  throw new ToolRejectedError(
                    "Only one distinct check is allowed per narrator run.",
                  );
                }
                return includeToolResult(usedCheck.result);
              }
              const problems = validateCheckRequest(
                session.definitionSnapshot,
                session.state,
                params,
              );
              if (problems.length) {
                throw new ToolRejectedError(problems.join("; "));
              }
              const result = runCheck(
                session.definitionSnapshot,
                session.state,
                params,
                Math.random,
              );
              usedCheck = { key, result };
              return includeToolResult(result);
            },
          }),
        }
      : {}),
  };

  const validate = (result: {
    text: string;
    structuredOutput?: unknown;
    structuredOutputError: boolean;
    finishReason: string | null;
    outputMode: "structured" | "legacy" | "legacy_fallback";
  }): AgentValidation<NarratorDraft> => {
    let response: NarratorResponse | undefined;
    let issue: string | undefined;
    let classification: AgentTraceClassification | undefined;
    let application: NarratorApplyResult | null = null;
    let suppressPreviousResponse = false;
    let rawResponse: unknown;
    if (
      result.outputMode === "structured" &&
      (result.structuredOutputError || result.structuredOutput === undefined)
    ) {
      issue = "Structured narrator output was not generated.";
    } else {
      try {
        rawResponse =
          result.outputMode === "structured"
            ? result.structuredOutput
            : parseNarratorJson(result.text);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        issue = `Respons narrator bukan JSON atau bentuk domain yang valid: ${detail}`;
        classification = "json_syntax_invalid";
      }
    }
    if (!issue)
      try {
        const raw =
          input.input.kind === "opening" &&
          rawResponse !== null &&
          typeof rawResponse === "object" &&
          !Array.isArray(rawResponse)
            ? { ...rawResponse, effects: [], world: null }
            : rawResponse;
        response = parseNarratorResponse(raw);
      } catch (error) {
        if (!issue) {
          const detail = error instanceof Error ? error.message : String(error);
          issue = `Respons narrator bukan JSON atau bentuk domain yang valid: ${detail}`;
          classification = "response_schema_invalid";
        }
      }

    if (response) {
      const canonicalLoreId = (loreId: string): string | undefined => {
        const resolved = discoveryLoreIdsByHandle.get(loreId);
        if (resolved !== undefined) return resolved;
        return allowlistedDiscoveredLoreIds.has(loreId) ? loreId : undefined;
      };
      const containsDiscovery = response.effects.some(
        (effect) =>
          effect.type === "DISCOVER_LORE" ||
          (effect.type === "REGISTER_ITEM" &&
            effect.effects.some((nested) => nested.type === "DISCOVER_LORE")),
      );
      const effects: typeof response.effects = [];
      let unavailableDiscovery = false;
      for (const effect of response.effects) {
        if (effect.type === "DISCOVER_LORE") {
          const loreId = canonicalLoreId(effect.loreId);
          if (loreId === undefined) {
            unavailableDiscovery = true;
            continue;
          }
          effects.push({ ...effect, loreId });
          continue;
        }
        if (effect.type === "REGISTER_ITEM") {
          const nestedEffects = effect.effects.map((nested) => {
            if (nested.type !== "DISCOVER_LORE") return nested;
            const loreId = canonicalLoreId(nested.loreId);
            if (loreId === undefined) {
              unavailableDiscovery = true;
              return nested;
            }
            return { ...nested, loreId };
          });
          effects.push({ ...effect, effects: nestedEffects });
          continue;
        }
        effects.push(effect);
      }
      if (unavailableDiscovery) {
        issue = DISCOVERY_REPAIR_ISSUE;
        classification = "domain_rejected";
        suppressPreviousResponse = true;
      } else {
        response = { ...response, effects };
      }
      if (!issue && input.input.kind === "choices" && response.effects.length) {
        issue = containsDiscovery
          ? DISCOVERY_REPAIR_ISSUE
          : "Pilihan tidak boleh mengubah state.";
        classification = "domain_rejected";
        suppressPreviousResponse = containsDiscovery;
      } else if (!issue && input.input.kind === "turn") {
        try {
          const movement: MovementCandidate =
            input.input.movement ??
            (input.input.worldMap ? { kind: "none" } : { kind: "legacy" });
          const effectState = {
            ...session.state,
            world: applyWorldProposal(
              input.input.worldMap,
              session.state.world,
              movement,
              response.world ?? {},
              session.definitionSnapshot.npcs.map(({ id }) => id),
            ),
          };
          application = applyNarratorEffects(
            session.definitionSnapshot,
            effectState,
            response.effects,
            runInput.effectContext,
          );
        } catch (error) {
          if (containsDiscovery) {
            issue = DISCOVERY_REPAIR_ISSUE;
            classification = "domain_rejected";
            suppressPreviousResponse = true;
          } else {
            issue =
              error instanceof Error ? error.message : "Effects tidak valid.";
            classification =
              error instanceof EngineError &&
              /(?:tidak dikenal|tidak ditemukan|tidak dideklarasikan|no such|unknown|not found|not declared|does not exist)/i.test(
                error.message,
              )
                ? "effect_id_invalid"
                : "domain_rejected";
          }
        }
      }
      if (!issue) {
        return {
          kind: "accepted",
          value: {
            response,
            check: usedCheck?.result ?? null,
            application,
          },
        };
      }
    }

    if (!issue) {
      issue = "Respons narrator tidak valid.";
      classification = "schema_invalid";
    }
    return {
      kind: "repair",
      reason: issue,
      suppressPreviousResponse,
      ...(classification === undefined ? {} : { classification }),
    };
  };

  const repair = (request: {
    reason: string;
    previousText: string;
    suppressPreviousResponse: boolean;
  }): { system: string; prompt: string } => {
    repairCount += 1;
    const repaired = buildNarratorRepair(
      context.prompt,
      request.suppressPreviousResponse ? "" : request.previousText,
      request.reason,
      usedCheck?.result,
      runInput,
      contextTelemetry,
    );
    contextTelemetry = repaired.telemetry;
    return { system: context.system, prompt: repaired.prompt };
  };

  return {
    context,
    tools,
    validate,
    repair,
    getTelemetry: () => ({
      ...contextTelemetry,
      toolCalls,
      repairs: repairCount,
    }),
  };
}
