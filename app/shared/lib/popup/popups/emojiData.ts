import emojiCategories from './emojiCategories.json';

export type EmojiEntry = {
  emoji: string;
  keywords: string[];
};

export type EmojiCategory = {
  id: string;
  label: string;
  icon: string;
  emojis: EmojiEntry[];
};

export const CATEGORIES: EmojiCategory[] = emojiCategories;

const ALL_EMOJIS: EmojiEntry[] = CATEGORIES.flatMap((c) => c.emojis);

export function searchEmojis(query: string): EmojiEntry[] {
  const q = query.toLowerCase().trim();
  if (!q) return [];
  // Deduplicate by emoji character (same emoji may appear in multiple categories)
  const seen = new Set<string>();
  const results: EmojiEntry[] = [];
  for (const entry of ALL_EMOJIS) {
    if (seen.has(entry.emoji)) continue;
    if (entry.keywords.some((kw) => kw.startsWith(q)) || entry.emoji === q) {
      seen.add(entry.emoji);
      results.push(entry);
    }
  }
  return results;
}
