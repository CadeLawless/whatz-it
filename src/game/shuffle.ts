export function shuffle<T>(items: readonly T[], random = Math.random): T[] {
  const shuffled = [...items];

  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const target = Math.floor(random() * (index + 1));
    [shuffled[index], shuffled[target]] = [shuffled[target], shuffled[index]];
  }

  return shuffled;
}

export function shuffleAvoidingFirst<T>(
  items: readonly T[],
  previous: T | undefined,
  random = Math.random,
): T[] {
  const shuffled = shuffle(items, random);
  if (shuffled.length > 1 && shuffled[0] === previous) {
    const alternate = shuffled.findIndex((item) => item !== previous);
    if (alternate > 0) [shuffled[0], shuffled[alternate]] = [shuffled[alternate], shuffled[0]];
  }
  return shuffled;
}
