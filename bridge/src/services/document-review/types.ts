export type ReviewWindow = { start: number; limit: number; sheet: number };

export type ReviewItem = { index: number; text: string; truncated: boolean };

export type ExtractedDocument = {
  items: ReviewItem[];
  next_start: number | null;
  sheet?: { index: number; name: string };
  sheet_count?: number;
};

export const MAX_ITEM_CHARS = 4000;

export function reviewItem(index: number, text: string): ReviewItem {
  return { index, text: text.slice(0, MAX_ITEM_CHARS), truncated: text.length > MAX_ITEM_CHARS };
}
