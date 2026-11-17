import { ZodError } from "zod";

import {
  parseNarratorResponseContract,
  type NarratorChoice,
  type NarratorResponse,
} from "./narrator-response.js";
import { PLAYER_ID } from "./types.js";
import { validateDefinition } from "./validation.js";
import { sceneParticipants } from "./world.js";

import type {
  AttributeDefinition,
  CheckMode,
  CheckOutcome,
  CheckRecord,
  EffectOperation,
  Fact,
  GameDefinition,
  ItemDefinition,
  ItemEffect,
  LoreEntry,
  NpcDefinition,
  NpcLifecycleEffect,
  NpcLifecycleStatus,
  RelationshipDefinition,
  RegisterItemEffect,
  RegisterNpcEffect,
  ResourceDefinition,
  SessionState,
  TurnEffect,
  WorldMap,
} from "./types.js";

export interface EffectContext {
  worldMap?: WorldMap;
  loreEntries?: LoreEntry[];
  playerAction?: string;
}

export function buildInitialState(
  game: GameDefinition,
  worldMap = game.worldMap,
): SessionState {
  const attributes: Record<string, number> = {};
  for (const attribute of game.attributes) {
    attributes[attribute.id] =
      game.player.attributes[attribute.id] ?? attribute.defaultValue;
  }
  const resources: Record<string, number> = {};
  for (const resource of game.resources) {
    resources[resource.id] =
      game.player.resources[resource.id] ?? resource.initialValue;
  }
  const inventory = game.startingInventory.map((entry) => ({
    itemId: entry.itemId,
    quantity: entry.quantity,
    ...(entry.owner === undefined ? {} : { owner: entry.owner }),
    ...(entry.place === undefined ? {} : { place: entry.place }),
  }));
  const relationships = game.npcs.map((npc) => {
    const values: Record<string, number> = {};
    for (const definition of game.relationships) {
      values[definition.id] =
        npc.initialRelationships[definition.id] ?? definition.defaultValue;
    }
    return { npcId: npc.id, values };
  });
  const facts: SessionState["facts"] = [];
  const start = worldMap?.locations.find(
    (location) => location.id === game.startingLocationId,
  );
  const world: SessionState["world"] = {
    location: start?.name ?? "",
    time: "",
    scene: game.scenario.startingSituation,
    activeCharacters: sceneParticipants(
      worldMap,
      start?.id,
      {},
      game.npcs.map((npc) => npc.id),
    ),
  };
  if (worldMap) {
    world.flags = structuredClone(worldMap.flags ?? {});
    world.discoveredLoreIds = [];
    world.npcPresence = {};
    if (start) world.locationId = start.id;
  }
  return { attributes, resources, inventory, relationships, facts, world };
}

export class EngineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EngineError";
  }
}

export interface ApplyResult {
  state: SessionState;
  applied: string[];
}
export interface NpcLifecycleTransition {
  effectIndex: number;
  npcId: string;
  from: NpcLifecycleStatus;
  to: NpcLifecycleStatus;
}
export interface NarratorApplyResult extends ApplyResult {
  definition?: GameDefinition;
  lifecycleTransitions: NpcLifecycleTransition[];
}

export interface CheckParams {
  attributeId: string;
  difficulty: number;
  mode: CheckMode;
  npcId?: string;
}

function fail(message: string): never {
  throw new EngineError(message);
}

function npcLifecycleStatus(
  state: SessionState,
  npcId: string,
): NpcLifecycleStatus {
  const lifecycle = state.world.npcLifecycle;
  const status =
    lifecycle !== undefined &&
    lifecycle !== null &&
    Object.hasOwn(lifecycle, npcId)
      ? lifecycle[npcId]
      : undefined;
  if (status !== undefined && status !== "alive" && status !== "dead") {
    fail(`Status lifecycle NPC "${npcId}" tidak valid`);
  }
  return status ?? "alive";
}

// Structural rejections are reported at the offending field so a repair prompt
// can point at the exact value instead of restating the whole contract.
function describeIssues(error: ZodError): string {
  const [issue] = error.issues;
  const path = issue.path.join(".");
  return path ? `${path}: ${issue.message}` : issue.message;
}

// Repair requests get one or two attempts, so an id error must name the ids the
// model is allowed to use instead of only rejecting the guess.
function knownIds(ids: readonly string[]): string {
  if (!ids.length) return " Tidak ada id yang tersedia.";
  const shown = ids.slice(0, 12).join(", ");
  return ` Id tersedia: ${shown}${ids.length > 12 ? ", …" : ""}.`;
}

function findAttribute(game: GameDefinition, id: string): AttributeDefinition {
  const def = game.attributes.find((entry) => entry.id === id);
  if (!def)
    fail(
      `Atribut "${id}" tidak dikenal.${knownIds(game.attributes.map((entry) => entry.id))}`,
    );
  return def;
}

function findResource(game: GameDefinition, id: string): ResourceDefinition {
  const def = game.resources.find((entry) => entry.id === id);
  if (!def)
    fail(
      `Sumber daya "${id}" tidak dikenal.${knownIds(game.resources.map((entry) => entry.id))}`,
    );
  return def;
}

function findRelationship(
  game: GameDefinition,
  id: string,
): RelationshipDefinition {
  const def = game.relationships.find((entry) => entry.id === id);
  if (!def)
    fail(
      `Hubungan "${id}" tidak dikenal.${knownIds(game.relationships.map((entry) => entry.id))}`,
    );
  return def;
}

function findItem(game: GameDefinition, id: string): ItemDefinition {
  const item = game.items.find((entry) => entry.id === id);
  if (!item)
    fail(
      `Item "${id}" tidak dikenal.${knownIds(game.items.map((entry) => entry.id))}`,
    );
  return item;
}

function checkQuantity(quantity: number): void {
  if (!Number.isInteger(quantity) || quantity < 1) {
    fail("Jumlah item harus bilangan bulat minimal 1");
  }
}

function compute(
  current: number,
  operation: EffectOperation,
  value: number,
): number {
  switch (operation) {
    case "ADD":
      return current + value;
    case "SUBTRACT":
      return current - value;
    case "SET":
      return value;
  }
}

const NEGATED_ACTION_PREFIX =
  /(?:\bnot|\bnever|\bwon't|\bcannot|\bcan't|\bdon't|\bdont|\btidak|\bnggak|\bgak|\bjangan|\bbatal)\s+(?:[\p{L}\p{N}_]+\s+){0,4}$/iu;

function containsPhrase(text: string, phrase: string): boolean {
  const normalizedTextValue = text
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase("en-US");
  const normalizedPhrase = phrase
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase("en-US");
  if (!normalizedPhrase) return false;
  let offset = 0;
  while (offset < normalizedTextValue.length) {
    const index = normalizedTextValue.indexOf(normalizedPhrase, offset);
    if (index < 0) return false;
    const before = normalizedTextValue[index - 1];
    const after = normalizedTextValue[index + normalizedPhrase.length];
    if (
      (before === undefined || !/[\p{L}\p{N}_]/u.test(before)) &&
      (after === undefined || !/[\p{L}\p{N}_]/u.test(after))
    ) {
      const prefix = normalizedTextValue.slice(Math.max(0, index - 48), index);
      if (!NEGATED_ACTION_PREFIX.test(prefix)) return true;
    }
    offset = index + 1;
  }
  return false;
}

function hasExplicitAction(action: string, intent: RegExp): boolean {
  const match = intent.exec(action);
  if (!match || match.index === undefined) return false;
  const prefix = action.slice(Math.max(0, match.index - 48), match.index);
  return !NEGATED_ACTION_PREFIX.test(prefix);
}

function validateEffectRecipients(
  game: GameDefinition,
  recipientIds: string[],
  label: string,
): void {
  const knownIds = new Set([PLAYER_ID, ...game.npcs.map((npc) => npc.id)]);
  if (recipientIds.some((id) => !knownIds.has(id))) {
    fail(`${label} merujuk penerima yang tidak dikenal`);
  }
}

function refreshActiveCharacters(
  game: GameDefinition,
  next: SessionState,
  context?: EffectContext,
): void {
  next.world.activeCharacters = sceneParticipants(
    context?.worldMap ?? game.worldMap,
    next.world.locationId,
    next.world.npcPresence,
    game.npcs.map((npc) => npc.id),
    next.world.npcLifecycle,
  );
}

const DISCOVERY_ACTION =
  /\b(?:inspect|read|search|examine|investigate|periksa|baca|cari|selidiki)\b/iu;
const REVEAL_ACTION =
  /\b(?:tell|reveal|share|inform|ungkap|bagikan|sampaikan|ceritakan)\b|beri\s+tahu|kasih\s+tahu|memberitahu/iu;

export function isLoreDiscoveryActionAllowed(
  entry: LoreEntry,
  action: string,
): boolean {
  const keywordMatch = (entry.metadata.discoveryKeywords ?? []).some(
    (keyword) => containsPhrase(action, keyword),
  );
  return hasExplicitAction(action, DISCOVERY_ACTION) || keywordMatch;
}

function applyOne(
  game: GameDefinition,
  next: SessionState,
  effect: ItemEffect,
  context?: EffectContext,
): string {
  switch (effect.type) {
    case "ATTRIBUTE_CHANGE": {
      const def = findAttribute(game, effect.target);
      const current = next.attributes[def.id] ?? def.defaultValue;
      const result = compute(current, effect.operation, effect.value);
      if (!Number.isFinite(result)) {
        fail(`Hasil perubahan atribut "${def.name}" tidak valid`);
      }
      if (result < def.min || result > def.max) {
        fail(
          `Atribut "${def.name}" menjadi ${result}, di luar batas ${def.min} sampai ${def.max}`,
        );
      }
      next.attributes[def.id] = result;
      return `Atribut ${def.name} berubah dari ${current} menjadi ${result}`;
    }
    case "RESOURCE_CHANGE": {
      const def = findResource(game, effect.target);
      const current = next.resources[def.id] ?? def.initialValue;
      const result = compute(current, effect.operation, effect.value);
      if (!Number.isFinite(result)) {
        fail(`Hasil perubahan sumber daya "${def.name}" tidak valid`);
      }
      if (result < def.min || (def.max !== undefined && result > def.max)) {
        const maxText =
          def.max === undefined ? "tak terbatas" : String(def.max);
        fail(
          `Sumber daya "${def.name}" menjadi ${result}, di luar batas ${def.min} sampai ${maxText}`,
        );
      }
      next.resources[def.id] = result;
      return `Sumber daya ${def.name} berubah dari ${current} menjadi ${result}`;
    }
    case "RELATIONSHIP_CHANGE": {
      const rel = findRelationship(game, effect.target);
      if (!effect.npcId) {
        fail(`Perubahan hubungan "${rel.name}" membutuhkan NPC`);
      }
      const npc = game.npcs.find((entry) => entry.id === effect.npcId);
      if (!npc)
        fail(
          `NPC "${effect.npcId}" tidak dikenal.${knownIds(game.npcs.map((entry) => entry.id))}`,
        );
      if (npcLifecycleStatus(next, npc.id) === "dead") {
        fail(`NPC "${npc.name}" sudah mati`);
      }
      const entry = next.relationships.find((r) => r.npcId === npc.id);
      if (!entry) {
        fail(`State hubungan NPC "${npc.name}" tidak ditemukan`);
      }
      const current = entry.values[rel.id] ?? rel.defaultValue;
      const result = compute(current, effect.operation, effect.value);
      if (!Number.isFinite(result)) {
        fail(`Hasil perubahan hubungan "${rel.name}" tidak valid`);
      }
      if (result < rel.min || result > rel.max) {
        fail(
          `Hubungan "${rel.name}" dengan ${npc.name} menjadi ${result}, di luar batas ${rel.min} sampai ${rel.max}`,
        );
      }
      entry.values[rel.id] = result;
      return `Hubungan ${rel.name} dengan ${npc.name} berubah dari ${current} menjadi ${result}`;
    }
    case "ADD_ITEM": {
      const item = findItem(game, effect.target);
      checkQuantity(effect.quantity);
      if (item.stackable) {
        const entry = next.inventory.find((inv) => inv.itemId === item.id);
        const owned = entry?.quantity ?? 0;
        const total = owned + effect.quantity;
        if (item.maxStack !== undefined && total > item.maxStack) {
          fail(`${item.name} melebihi tumpukan maksimal ${item.maxStack}`);
        }
        if (entry) {
          entry.quantity = total;
        } else {
          next.inventory.push({ itemId: item.id, quantity: effect.quantity });
        }
      } else {
        if (effect.quantity !== 1) {
          fail(`${item.name} tidak bisa ditumpuk; jumlah harus 1`);
        }
        next.inventory.push({ itemId: item.id, quantity: 1 });
      }
      return `${item.name} ditambahkan sebanyak ${effect.quantity}`;
    }
    case "REMOVE_ITEM": {
      const item = findItem(game, effect.target);
      checkQuantity(effect.quantity);
      const index = next.inventory.findIndex((inv) => inv.itemId === item.id);
      const entry = index === -1 ? undefined : next.inventory[index];
      if (!entry || entry.quantity < effect.quantity) {
        fail(`${item.name} tidak cukup untuk dihapus`);
      }
      entry.quantity -= effect.quantity;
      if (entry.quantity === 0) {
        next.inventory.splice(next.inventory.indexOf(entry), 1);
      }
      return `${item.name} dihapus sebanyak ${effect.quantity}`;
    }
    case "ADD_FACT": {
      if (effect.text.trim().length === 0) fail("Fakta tidak boleh kosong");
      if (
        effect.visibility !== undefined &&
        effect.visibility !== "public" &&
        effect.visibility !== "private"
      ) {
        fail("Visibilitas fakta tidak dikenal");
      }
      const knownBy = effect.knownBy ?? [];
      const revealableTo = effect.revealableTo ?? [];
      validateEffectRecipients(game, knownBy, "knownBy");
      validateEffectRecipients(game, revealableTo, "revealableTo");
      const fact: Fact = {
        id: crypto.randomUUID(),
        text: effect.text,
        visibility: effect.visibility ?? "public",
        knownBy: [...knownBy],
        ...(effect.revealableTo === undefined
          ? {}
          : { revealableTo: [...revealableTo] }),
        createdAt: new Date().toISOString(),
        source: "story",
      };
      next.facts.push(fact);
      return "Fakta baru dicatat";
    }
    case "REMOVE_FACT": {
      const fact = next.facts.find((entry) => entry.id === effect.target);
      if (!fact) fail(`Fakta "${effect.target}" tidak ditemukan`);
      next.facts.splice(next.facts.indexOf(fact), 1);
      return "Fakta dihapus";
    }
    case "DISCOVER_LORE": {
      if (!context?.worldMap)
        fail("DISCOVER_LORE membutuhkan world map yang dipin");
      const lore = context.loreEntries?.find(
        (entry) => entry.id === effect.loreId,
      );
      if (!lore || lore.visibility !== "discovery") {
        fail(
          `Lore discovery "${effect.loreId}" tidak ditemukan atau tidak dapat ditemukan`,
        );
      }
      const currentLocationId = next.world.locationId;
      if (
        !currentLocationId ||
        !context.worldMap.locations.some(
          ({ id }) => id === currentLocationId,
        ) ||
        !lore.metadata.discoverAt?.includes(currentLocationId)
      ) {
        fail(`Lore "${lore.id}" tidak dapat ditemukan di lokasi ini`);
      }
      for (const flag of [
        lore.metadata.requiredFlag,
        lore.metadata.blockedByFlag,
      ]) {
        if (flag && !Object.hasOwn(context.worldMap.flags ?? {}, flag)) {
          fail(
            `Lore "${lore.id}" merujuk flag "${flag}" yang tidak dideklarasikan`,
          );
        }
      }
      if (
        lore.metadata.requiredFlag &&
        next.world.flags?.[lore.metadata.requiredFlag] !== true
      ) {
        fail(
          `Lore "${lore.id}" membutuhkan flag "${lore.metadata.requiredFlag}"`,
        );
      }
      if (
        lore.metadata.blockedByFlag &&
        next.world.flags?.[lore.metadata.blockedByFlag] === true
      ) {
        fail(
          `Lore "${lore.id}" diblokir oleh flag "${lore.metadata.blockedByFlag}"`,
        );
      }
      const action = context.playerAction ?? "";
      if (!isLoreDiscoveryActionAllowed(lore, action)) {
        fail(`Aksi pemain tidak mengizinkan discovery "${lore.id}"`);
      }
      const discovered = next.world.discoveredLoreIds ?? [];
      if (!discovered.includes(lore.id)) {
        next.world.discoveredLoreIds = [...discovered, lore.id];
      }
      return `Lore ditemukan: "${lore.name}"`;
    }
    case "REVEAL_FACT": {
      const fact = next.facts.find((entry) => entry.id === effect.factId);
      if (!fact) fail(`Fakta "${effect.factId}" tidak ditemukan`);
      if (fact.visibility !== "private") {
        fail(`Fakta "${fact.id}" bukan fakta privat`);
      }
      if (!fact.revealableTo?.includes(effect.npcId)) {
        fail(`Fakta "${fact.id}" tidak mengizinkan penerima "${effect.npcId}"`);
      }
      if (
        effect.npcId !== PLAYER_ID &&
        (!game.npcs.some((npc) => npc.id === effect.npcId) ||
          !next.world.activeCharacters.includes(effect.npcId))
      ) {
        fail(`Penerima "${effect.npcId}" bukan pemain atau NPC yang hadir`);
      }
      if (!hasExplicitAction(context?.playerAction ?? "", REVEAL_ACTION)) {
        fail("REVEAL_FACT membutuhkan aksi tell/reveal/share yang eksplisit");
      }
      if (!fact.knownBy.includes(effect.npcId)) {
        fact.knownBy.push(effect.npcId);
      }
      return `Fakta "${fact.id}" dibagikan kepada "${effect.npcId}"`;
    }
    case "SET_FLAG": {
      if (
        !context?.worldMap ||
        !Object.hasOwn(context.worldMap.flags ?? {}, effect.target)
      ) {
        fail(`Flag "${effect.target}" tidak dideklarasikan dalam world map`);
      }
      if (typeof effect.value !== "boolean")
        fail("SET_FLAG membutuhkan value boolean");
      next.world.flags = {
        ...(next.world.flags ?? context.worldMap.flags ?? {}),
        [effect.target]: effect.value,
      };
      return `Flag "${effect.target}" disetel`;
    }
    case "NPC_PRESENCE": {
      if (!game.npcs.some((npc) => npc.id === effect.npcId)) {
        fail(
          `NPC "${effect.npcId}" tidak dikenal.${knownIds(game.npcs.map((entry) => entry.id))}`,
        );
      }
      if (typeof effect.present !== "boolean") {
        fail("NPC_PRESENCE membutuhkan present boolean");
      }
      if (effect.present && npcLifecycleStatus(next, effect.npcId) === "dead") {
        fail(`NPC "${effect.npcId}" tidak dapat hadir karena sudah mati`);
      }
      const previous = next.world.npcPresence?.[effect.npcId];
      const presentLocationId =
        effect.present && next.world.locationId !== undefined
          ? next.world.locationId
          : undefined;
      const presence =
        typeof previous === "object"
          ? {
              locationId: presentLocationId ?? previous.locationId,
              present: effect.present,
            }
          : effect.present
            ? "present"
            : "absent";
      next.world.npcPresence = {
        ...(next.world.npcPresence ?? {}),
        [effect.npcId]: presence,
      };
      refreshActiveCharacters(game, next, context);
      return `Kehadiran NPC "${effect.npcId}" diperbarui`;
    }
    default: {
      const unhandled: never = effect;
      return fail(`Tipe effect tidak dikenal: "${String(unhandled)}"`);
    }
  }
}

function applyNpcLifecycleChange(
  game: GameDefinition,
  next: SessionState,
  effect: NpcLifecycleEffect,
  context?: EffectContext,
): string {
  const npc = game.npcs.find((entry) => entry.id === effect.npcId);
  if (!npc) {
    fail(
      `NPC "${effect.npcId}" tidak dikenal.${knownIds(
        game.npcs.map((entry) => entry.id),
      )}`,
    );
  }
  const currentStatus = npcLifecycleStatus(next, effect.npcId);
  let expectedStatus: NpcLifecycleStatus;
  let nextStatus: NpcLifecycleStatus;
  switch (effect.transition) {
    case "ALIVE_TO_DEAD":
      expectedStatus = "alive";
      nextStatus = "dead";
      break;
    case "DEAD_TO_ALIVE":
      expectedStatus = "dead";
      nextStatus = "alive";
      break;
    default:
      fail(`Transisi lifecycle NPC "${effect.npcId}" tidak valid`);
  }
  if (currentStatus !== expectedStatus) {
    fail(
      `Transisi ${effect.transition} tidak valid untuk NPC "${npc.name}" ` +
        `yang sedang ${currentStatus}`,
    );
  }
  next.world.npcLifecycle = {
    ...(next.world.npcLifecycle ?? {}),
    [effect.npcId]: nextStatus,
  };
  if (nextStatus === "dead") {
    const presence = next.world.npcPresence?.[effect.npcId];
    if (presence === undefined || presence === "present") {
      next.world.npcPresence = {
        ...(next.world.npcPresence ?? {}),
        [effect.npcId]: "absent",
      };
    } else if (
      typeof presence === "object" &&
      presence !== null &&
      presence.present !== false
    ) {
      next.world.npcPresence = {
        ...(next.world.npcPresence ?? {}),
        [effect.npcId]: { ...presence, present: false },
      };
    }
  }
  refreshActiveCharacters(game, next, context);
  return `Status lifecycle NPC "${npc.name}" diperbarui menjadi ${nextStatus}`;
}

export function applyEffects(
  game: GameDefinition,
  state: SessionState,
  effects: ItemEffect[],
  context?: EffectContext,
): ApplyResult {
  const next = structuredClone(state);
  const applied: string[] = [];
  for (const effect of effects) {
    applied.push(applyOne(game, next, effect, context));
  }
  return { state: next, applied };
}
function normalizedEntityName(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

function registerNpc(
  game: GameDefinition,
  next: SessionState,
  effect: RegisterNpcEffect,
  context?: EffectContext,
): string {
  const usedIds = new Set([
    PLAYER_ID,
    game.id,
    ...game.attributes.map(({ id }) => id),
    ...game.resources.map(({ id }) => id),
    ...game.relationships.map(({ id }) => id),
    ...game.items.map(({ id }) => id),
    ...game.npcs.map(({ id }) => id),
    ...(game.worldMap?.locations.map(({ id }) => id) ?? []),
    ...(context?.worldMap?.locations.map(({ id }) => id) ?? []),
  ]);
  if (usedIds.has(effect.id)) {
    fail(`REGISTER_NPC.id "${effect.id}" sudah digunakan`);
  }
  const normalizedName = normalizedEntityName(effect.name);
  if (
    normalizedName === normalizedEntityName(game.player.name) ||
    game.npcs.some((npc) => normalizedEntityName(npc.name) === normalizedName)
  ) {
    fail(`Nama NPC "${effect.name}" sudah digunakan`);
  }

  const npc: NpcDefinition = {
    id: effect.id,
    name: effect.name,
    personality: effect.personality,
    goals: effect.goals,
    privateKnowledge: [],
    initialRelationships: {},
    ...(effect.description === undefined
      ? {}
      : { description: effect.description }),
    ...(effect.role === undefined ? {} : { role: effect.role }),
  };
  const candidate = { ...game, npcs: [...game.npcs, npc] };
  const definitionProblems = validateDefinition(candidate);
  if (definitionProblems.length) {
    fail(`REGISTER_NPC tidak valid: ${definitionProblems.join(" ")}`);
  }

  next.relationships.push({
    npcId: npc.id,
    values: Object.fromEntries(
      game.relationships.map(({ id, defaultValue }) => [id, defaultValue]),
    ),
  });
  const worldMap = context?.worldMap ?? candidate.worldMap;
  if (worldMap) {
    const locationId = next.world.locationId;
    if (
      !locationId ||
      !worldMap.locations.some((location) => location.id === locationId)
    ) {
      fail("REGISTER_NPC membutuhkan lokasi encounter yang valid");
    }
    next.world.npcPresence = {
      ...(next.world.npcPresence ?? {}),
      [npc.id]: { locationId },
    };
  } else {
    next.world.npcPresence = {
      ...(next.world.npcPresence ?? {}),
      [npc.id]: "present",
    };
  }
  refreshActiveCharacters(candidate, next, {
    ...context,
    ...(worldMap ? { worldMap } : {}),
  });
  game.npcs.push(npc);
  return `NPC "${npc.name}" terdaftar`;
}

function registerItem(
  game: GameDefinition,
  next: SessionState,
  effect: RegisterItemEffect,
  context?: EffectContext,
): string {
  const usedIds = new Set([
    PLAYER_ID,
    game.id,
    ...game.attributes.map(({ id }) => id),
    ...game.resources.map(({ id }) => id),
    ...game.relationships.map(({ id }) => id),
    ...game.items.map(({ id }) => id),
    ...game.npcs.map(({ id }) => id),
    ...(game.relationshipParties ?? []).map(({ id }) => id),
    ...(game.worldMap?.locations.map(({ id }) => id) ?? []),
    ...(context?.worldMap?.locations.map(({ id }) => id) ?? []),
  ]);
  if (usedIds.has(effect.id)) {
    fail(`REGISTER_ITEM.id "${effect.id}" sudah digunakan`);
  }
  const normalizedName = normalizedEntityName(effect.name);
  const existing = game.items.find(
    (item) => normalizedEntityName(item.name) === normalizedName,
  );
  if (existing) {
    fail(
      `Item "${effect.name}" sudah terdaftar sebagai "${existing.id}"; gunakan ADD_ITEM.`,
    );
  }
  for (const nested of effect.effects) {
    if (nested.type !== "DISCOVER_LORE") continue;
    const entry = context?.loreEntries?.find(({ id }) => id === nested.loreId);
    if (!entry || entry.visibility !== "discovery") {
      fail(
        `REGISTER_ITEM efek DISCOVER_LORE "${nested.loreId}" tidak diizinkan`,
      );
    }
  }

  const item: ItemDefinition = {
    id: effect.id,
    name: effect.name,
    stackable: effect.stackable,
    consumable: effect.consumable,
    effects: effect.effects,
    tags: effect.tags,
    ...(effect.description === undefined
      ? {}
      : { description: effect.description }),
    ...(effect.maxStack === undefined ? {} : { maxStack: effect.maxStack }),
  };
  const effectiveMap = context?.worldMap ?? game.worldMap;
  const declaredFlags = new Set(Object.keys(game.worldMap?.flags ?? {}));
  const needsPinnedMap =
    effectiveMap !== undefined &&
    effect.effects.some(
      (nested) =>
        nested.type === "SET_FLAG" &&
        !declaredFlags.has(nested.target) &&
        Object.hasOwn(effectiveMap.flags ?? {}, nested.target),
    );
  const candidate: GameDefinition = {
    ...game,
    items: [...game.items, item],
    ...(needsPinnedMap && effectiveMap
      ? { worldMap: structuredClone(effectiveMap) }
      : {}),
  };
  const definitionProblems = validateDefinition(candidate);
  if (definitionProblems.length) {
    fail(`REGISTER_ITEM tidak valid: ${definitionProblems.join(" ")}`);
  }

  applyOne(candidate, next, {
    type: "ADD_ITEM",
    target: item.id,
    quantity: effect.quantity,
  });
  game.items.push(item);
  if (needsPinnedMap && candidate.worldMap) {
    game.worldMap = candidate.worldMap;
  }
  return `Item "${item.name}" terdaftar dan diperoleh sebanyak ${effect.quantity}`;
}

export function applyNarratorEffects(
  game: GameDefinition,
  state: SessionState,
  effects: TurnEffect[],
  context?: EffectContext,
): NarratorApplyResult {
  const next = structuredClone(state);
  let definition: GameDefinition | undefined;
  let currentGame = game;
  const applied: string[] = [];
  const lifecycleTransitions: NpcLifecycleTransition[] = [];
  let effectIndex = 0;
  for (const effect of effects) {
    if (effect.type === "REGISTER_NPC" || effect.type === "REGISTER_ITEM") {
      definition ??= structuredClone(game);
      currentGame = definition;
      applied.push(
        effect.type === "REGISTER_NPC"
          ? registerNpc(currentGame, next, effect, context)
          : registerItem(currentGame, next, effect, context),
      );
    } else if (effect.type === "NPC_LIFECYCLE_CHANGE") {
      const from = npcLifecycleStatus(next, effect.npcId);
      applied.push(applyNpcLifecycleChange(currentGame, next, effect, context));
      lifecycleTransitions.push({
        effectIndex,
        npcId: effect.npcId,
        from,
        to: npcLifecycleStatus(next, effect.npcId),
      });
    } else {
      applied.push(applyOne(currentGame, next, effect, context));
    }
    effectIndex += 1;
  }
  return {
    state: next,
    applied,
    lifecycleTransitions,
    ...(definition ? { definition } : {}),
  };
}

export function validateCheckRequest(
  game: GameDefinition,
  state: SessionState,
  params: CheckParams,
): string[] {
  const problems: string[] = [];
  const attr = game.attributes.find((entry) => entry.id === params.attributeId);
  if (!attr) {
    problems.push(
      `Atribut "${params.attributeId}" tidak dikenal.${knownIds(game.attributes.map((entry) => entry.id))}`,
    );
  }
  if (!Number.isInteger(params.difficulty) || params.difficulty < 0) {
    problems.push("Tingkat kesulitan harus bilangan bulat minimal 0");
  }
  if (params.npcId !== undefined) {
    const npc = game.npcs.find((entry) => entry.id === params.npcId);
    if (!npc) {
      problems.push(
        `NPC "${params.npcId}" tidak dikenal.${knownIds(game.npcs.map((entry) => entry.id))}`,
      );
    } else {
      if (state.world.npcLifecycle?.[npc.id] === "dead") {
        problems.push(`NPC "${npc.name}" sudah mati.`);
      }
      if (npc.attributes?.[params.attributeId] === undefined) {
        problems.push(
          `NPC "${npc.name}" tidak memiliki atribut "${params.attributeId}"`,
        );
      }
    }
  }
  return problems;
}

const MODE_MODIFIERS: Record<CheckMode, { min: number; max: number }> = {
  OFF: { min: 0, max: 0 },
  LOW: { min: -1, max: 1 },
  NORMAL: { min: -3, max: 3 },
  HIGH: { min: -5, max: 5 },
};

export function runCheck(
  game: GameDefinition,
  state: SessionState,
  params: CheckParams,
  random: () => number,
): CheckRecord {
  let base: number;
  if (params.npcId !== undefined) {
    const npc = game.npcs.find((entry) => entry.id === params.npcId);
    if (!npc)
      fail(
        `NPC "${params.npcId}" tidak dikenal.${knownIds(game.npcs.map((entry) => entry.id))}`,
      );
    if (npcLifecycleStatus(state, npc.id) === "dead") {
      fail(`NPC "${npc.name}" sudah mati`);
    }
    const value = npc.attributes?.[params.attributeId];
    if (value === undefined) {
      fail(`NPC "${npc.name}" tidak memiliki atribut "${params.attributeId}"`);
    }
    base = value;
  } else {
    const attr = findAttribute(game, params.attributeId);
    base = state.attributes[attr.id] ?? attr.defaultValue;
  }
  const range = MODE_MODIFIERS[params.mode];
  const modifier =
    Math.floor(random() * (range.max - range.min + 1)) + range.min;
  const score = base + modifier;
  let outcome: CheckOutcome;
  if (score >= params.difficulty) {
    outcome = "SUCCESS";
  } else if (score >= params.difficulty - 2) {
    outcome = "PARTIAL_SUCCESS";
  } else {
    outcome = "FAILURE";
  }
  return {
    attributeId: params.attributeId,
    difficulty: params.difficulty,
    mode: params.mode,
    score,
    outcome,
  };
}

export function useItem(
  game: GameDefinition,
  state: SessionState,
  itemId: string,
  context?: EffectContext,
): ApplyResult {
  const item = findItem(game, itemId);
  const owned = state.inventory.find((entry) => entry.itemId === itemId);
  if (!owned || owned.quantity < 1) {
    fail(`${item.name} tidak ada di inventaris`);
  }
  const result = applyEffects(game, state, item.effects, context);
  if (item.consumable) {
    const entry = result.state.inventory.find((inv) => inv.itemId === itemId);
    if (!entry || entry.quantity < 1) {
      fail(`Jumlah ${item.name} habis setelah efek diterapkan`);
    }
    entry.quantity -= 1;
    if (entry.quantity === 0) {
      result.state.inventory.splice(result.state.inventory.indexOf(entry), 1);
    }
  }
  return result;
}

/** Session payload consumers keep this name; the shape comes from the schema. */
export type Choice = NarratorChoice;

/**
 * Structural validation and normalization of one narrator response. Domain
 * legality (ids, bounds, lore availability, checks) stays with
 * applyNarratorEffects and the agent harness.
 */
export function parseNarratorResponse(raw: unknown): NarratorResponse {
  try {
    return {
      type: "narrative",
      ...parseNarratorResponseContract(raw),
    };
  } catch (error) {
    if (error instanceof ZodError) fail(describeIssues(error));
    throw error;
  }
}
