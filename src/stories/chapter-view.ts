import type { Block, chapters } from '../db/schema.js';

type ChapterRow = typeof chapters.$inferSelect;

export const stateOf = (publishedAt: Date | null) => (!publishedAt ? 'borrador' : publishedAt > new Date() ? 'programado' : 'publicado');

export function countWords(content: Block[]): number {
  const words = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;
  const sum = (list: { text: string }[]) => list.reduce((m, x) => m + words(x.text), 0);
  return content.reduce((n, b) => n + (b.type === 'chat' ? sum(b.messages) : words(b.text) + (b.type === 'post' ? sum(b.comments ?? []) : 0)), 0);
}

/** Un capítulo en el índice de quien escribe, sin el texto. */
export function chapterView(c: ChapterRow) {
  return { id: c.id, n: c.n, title: c.title, badge: c.badge, words: c.words, publishedAt: c.publishedAt, updatedAt: c.updatedAt, revision: c.revision, state: stateOf(c.publishedAt) };
}

/** El capítulo completo, como lo abre el editor. */
export function fullChapter(c: ChapterRow) {
  return { ...chapterView(c), titleStyle: c.titleStyle, content: c.content };
}
