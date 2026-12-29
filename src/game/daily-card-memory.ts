import type { Card, Deck } from '@/types/deck';

export type StoredCardMemory = Record<string, number>;

export function cardContentKey(card: Pick<Card, 'text' | 'byline'>): string {
  return JSON.stringify([card.text, card.byline ?? null]);
}

export function deckCardKey(deckId: string, card: Pick<Card, 'text' | 'byline'>): string {
  return JSON.stringify([deckId, card.text, card.byline ?? null]);
}

export function parseCardMemory(storedValue: string | null, now: number): StoredCardMemory {
  if (!storedValue) return {};
  try {
    const parsed: unknown = JSON.parse(storedValue);
    if (!isRecord(parsed)) return {};
    const valid: StoredCardMemory = {};
    for (const [key, seenAt] of Object.entries(parsed)) {
      if (isDeckCardKey(key) && typeof seenAt === 'number' &&
        Number.isFinite(seenAt) && seenAt <= now) valid[key] = seenAt;
    }
    return valid;
  } catch {
    return {};
  }
}

export function getRoundCardPool(
  deckId: string,
  cards: readonly Card[],
  memory: Readonly<StoredCardMemory>,
  shownThisRound: ReadonlySet<string>,
): { cardIds: string[]; cycleComplete: boolean } {
  const uniqueCards: Card[] = [];
  const keys = new Set<string>();
  for (const card of cards) {
    const key = cardContentKey(card);
    if (keys.has(key)) continue;
    keys.add(key);
    uniqueCards.push(card);
  }
  const unseen = uniqueCards.filter((card) => memory[deckCardKey(deckId, card)] === undefined);
  const cycleComplete = unseen.length === 0 && uniqueCards.length > 0;
  // Prefer cards not shown in this round. Once those are exhausted, allow
  // repeats so the timer can continue through another deck pass.
  const available = cycleComplete ? uniqueCards : unseen;
  const notShownThisRound = available.filter((card) => !shownThisRound.has(cardContentKey(card)));
  const pool = notShownThisRound.length > 0 ? notShownThisRound : available;
  return {
    cardIds: pool.map((card) => card.id),
    cycleComplete,
  };
}

export function clearDeckCycle(memory: StoredCardMemory, deckId: string): void {
  for (const key of Object.keys(memory)) {
    if (JSON.parse(key)[0] === deckId) delete memory[key];
  }
}

// V2 tracked content globally. Carry observations into each matching deck.
export function migrateV2CardMemory(
  storedValue: string | null,
  decks: readonly Pick<Deck, 'id' | 'cards'>[],
  now: number,
): StoredCardMemory {
  if (!storedValue) return {};
  try {
    const parsed: unknown = JSON.parse(storedValue);
    if (!isRecord(parsed)) return {};
    const migrated: StoredCardMemory = {};
    for (const deck of decks) {
      for (const card of deck.cards) {
        const seenAt = parsed[cardContentKey(card)];
        if (typeof seenAt === 'number' && Number.isFinite(seenAt) && seenAt <= now) {
          migrated[deckCardKey(deck.id, card)] = seenAt;
        }
      }
    }
    return migrated;
  } catch {
    return {};
  }
}

// V1 kept only today's card IDs. Preserve those observations when upgrading.
export function migrateDailyCardMemory(
  storedValue: string | null,
  decks: readonly Pick<Deck, 'id' | 'cards'>[],
  now: Date,
): StoredCardMemory {
  if (!storedValue) return {};
  try {
    const parsed: unknown = JSON.parse(storedValue);
    if (!isRecord(parsed) || parsed.day !== localDayKey(now) || !isRecord(parsed.seenCardIdsByDeck)) {
      return {};
    }
    const migrated: StoredCardMemory = {};
    for (const deck of decks) {
      const ids = parsed.seenCardIdsByDeck[deck.id];
      if (!Array.isArray(ids)) continue;
      const seenIds = new Set(ids.filter((id): id is string => typeof id === 'string'));
      for (const card of deck.cards) {
        if (seenIds.has(card.id)) migrated[deckCardKey(deck.id, card)] = now.getTime();
      }
    }
    return migrated;
  } catch {
    return {};
  }
}

function localDayKey(now: Date): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function isDeckCardKey(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.length === 3 &&
      typeof parsed[0] === 'string' && typeof parsed[1] === 'string' &&
      (parsed[2] === null || typeof parsed[2] === 'string');
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
