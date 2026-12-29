import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  cardContentKey,
  clearDeckCycle,
  deckCardKey,
  getRoundCardPool,
  migrateDailyCardMemory,
  migrateV2CardMemory,
  parseCardMemory,
} from '@/game/daily-card-memory';

describe('deck card cycles', () => {
  const now = new Date(2026, 6, 16, 12).getTime();
  const cards = [
    { id: 'one', text: 'First' },
    { id: 'two', text: 'Second', byline: 'Artist' },
    { id: 'three', text: 'Third' },
  ];

  it('keeps cards seen months ago out of their deck until every card is seen', () => {
    const memory = { [deckCardKey('deck', cards[0])]: now - 120 * 24 * 60 * 60 * 1000 };
    const restored = parseCardMemory(JSON.stringify(memory), now);
    assert.deepEqual(getRoundCardPool('deck', cards, restored, new Set()), {
      cardIds: ['two', 'three'], cycleComplete: false,
    });
    assert.deepEqual(getRoundCardPool('other', cards, restored, new Set()), {
      cardIds: ['one', 'two', 'three'], cycleComplete: false,
    });
  });

  it('starts a fresh pass only when the deck is complete', () => {
    const memory = Object.fromEntries(cards.map((card) => [deckCardKey('deck', card), now]));
    assert.deepEqual(getRoundCardPool('deck', cards, memory, new Set()), {
      cardIds: ['one', 'two', 'three'], cycleComplete: true,
    });
    assert.deepEqual(getRoundCardPool('deck', cards, memory, new Set([cardContentKey(cards[2])])), {
      cardIds: ['one', 'two'], cycleComplete: true,
    });
    assert.deepEqual(getRoundCardPool('deck', cards, memory, new Set(cards.map(cardContentKey))), {
      cardIds: ['one', 'two', 'three'], cycleComplete: true,
    });
    clearDeckCycle(memory, 'deck');
    memory[deckCardKey('deck', cards[0])] = now + 1;
    assert.deepEqual(getRoundCardPool('deck', cards, memory, new Set(cards.map(cardContentKey))), {
      cardIds: ['two', 'three'], cycleComplete: false,
    });
  });

  it('deduplicates equal content and excludes cards already shown in the round', () => {
    const duplicate = { id: 'duplicate', text: 'First' };
    assert.deepEqual(getRoundCardPool('deck', [cards[0], duplicate, cards[1]], {},
      new Set([cardContentKey(cards[1])])), {
      cardIds: ['one'], cycleComplete: false,
    });
  });

  it('uses the remaining deck cards when every unseen card was already shown this round', () => {
    const memory = { [deckCardKey('deck', cards[0])]: now };
    assert.deepEqual(getRoundCardPool('deck', cards, memory, new Set(cards.map(cardContentKey))), {
      cardIds: ['two', 'three'], cycleComplete: false,
    });
  });

  it('loads only valid deck observations without expiring old ones', () => {
    const stored = JSON.stringify({
      [deckCardKey('deck', cards[0])]: now - 100 * 24 * 60 * 60 * 1000,
      [deckCardKey('deck', cards[1])]: now + 1,
      [cardContentKey(cards[2])]: now,
      invalid: now,
    });
    assert.deepEqual(parseCardMemory(stored, now), {
      [deckCardKey('deck', cards[0])]: now - 100 * 24 * 60 * 60 * 1000,
    });
  });

  it('migrates existing observations to each matching deck', () => {
    const decks = [
      { id: 'first', cards },
      { id: 'second', cards: [{ id: 'elsewhere', text: 'First' }] },
    ];
    const v2 = JSON.stringify({ [cardContentKey(cards[0])]: now });
    assert.deepEqual(migrateV2CardMemory(v2, decks, now), {
      [deckCardKey('first', cards[0])]: now,
      [deckCardKey('second', decks[1].cards[0])]: now,
    });
    const v1 = JSON.stringify({ day: '2026-07-16', seenCardIdsByDeck: { first: ['one'] } });
    assert.deepEqual(migrateDailyCardMemory(v1, decks, new Date(2026, 6, 16, 12)), {
      [deckCardKey('first', cards[0])]: now,
    });
  });
});
