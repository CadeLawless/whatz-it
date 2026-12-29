import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  clearDeckCycle,
  deckCardKey,
  getRoundCardPool,
  migrateDailyCardMemory,
  migrateV2CardMemory,
  parseCardMemory,
  type StoredCardMemory,
} from '@/game/daily-card-memory';
import type { Card, Deck } from '@/types/deck';

const STORAGE_KEY = 'whatz-it:card-memory:v3';
const PREVIOUS_STORAGE_KEY = 'whatz-it:card-memory:v2';
const LEGACY_STORAGE_KEY = 'whatz-it:daily-card-memory:v1';

let memory: StoredCardMemory | null = null;
let loadingPromise: Promise<StoredCardMemory> | null = null;
let saveQueue: Promise<void> = Promise.resolve();

export async function loadRoundCardIds(
  deckId: string,
  cards: readonly Card[],
  decks: readonly Pick<Deck, 'id' | 'cards'>[],
): Promise<string[]> {
  const currentMemory = await loadMemory(decks);
  return selectRoundCardIds(deckId, cards, currentMemory, new Set());
}

export function replenishRoundCardIds(
  deckId: string,
  cards: readonly Card[],
  shownThisRound: ReadonlySet<string>,
): string[] {
  return selectRoundCardIds(deckId, cards, memory ?? {}, shownThisRound);
}

export function rememberCard(deckId: string, card: Pick<Card, 'text' | 'byline'>): void {
  if (!memory) return;
  memory[deckCardKey(deckId, card)] = Date.now();
  void persistMemory(memory);
}

export async function rememberSharedCard(
  deckId: string,
  card: Pick<Card, 'text' | 'byline'>,
  decks: readonly Pick<Deck, 'id' | 'cards'>[],
): Promise<void> {
  await loadMemory(decks);
  rememberCard(deckId, card);
}

function selectRoundCardIds(
  deckId: string,
  cards: readonly Card[],
  currentMemory: StoredCardMemory,
  shownThisRound: ReadonlySet<string>,
): string[] {
  const { cardIds, cycleComplete } = getRoundCardPool(deckId, cards, currentMemory, shownThisRound);
  if (cycleComplete) {
    clearDeckCycle(currentMemory, deckId);
    void persistMemory(currentMemory);
  }
  return cardIds;
}

async function loadMemory(decks: readonly Pick<Deck, 'id' | 'cards'>[]): Promise<StoredCardMemory> {
  if (memory) return memory;
  if (loadingPromise) return loadingPromise;

  const request = AsyncStorage.getItem(STORAGE_KEY)
    .then(async (storedValue) => {
      if (storedValue !== null) return parseCardMemory(storedValue, Date.now());
      const previousValue = await AsyncStorage.getItem(PREVIOUS_STORAGE_KEY);
      const legacyValue = previousValue === null ? await AsyncStorage.getItem(LEGACY_STORAGE_KEY) : null;
      const migrated = previousValue === null
        ? migrateDailyCardMemory(legacyValue, decks, new Date())
        : migrateV2CardMemory(previousValue, decks, Date.now());
      await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(migrated));
      return migrated;
    })
    .catch(() => ({} as StoredCardMemory))
    .then((loadedMemory) => {
      memory = loadedMemory;
      return loadedMemory;
    })
    .finally(() => {
      if (loadingPromise === request) loadingPromise = null;
    });
  loadingPromise = request;
  return request;
}

function persistMemory(currentMemory: StoredCardMemory): Promise<void> {
  const snapshot = JSON.stringify(parseCardMemory(JSON.stringify(currentMemory), Date.now()));
  saveQueue = saveQueue
    .catch(() => undefined)
    .then(() => AsyncStorage.setItem(STORAGE_KEY, snapshot))
    .catch(() => undefined);
  return saveQueue;
}
