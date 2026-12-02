import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, count, eq, max, sql } from 'drizzle-orm';
import { DB, type Db } from '../db/db.module.js';
import { chapters, profiles, stories, votes } from '../db/schema.js';
import { isLive, visibleTo, type Viewer } from '../visibility/visibility.js';

/**
 * El lado de quien lee: fichas, índice, capítulos publicados y votos. Lo de quien escribe vive en
 * my-stories.service.ts (la historia), chapters.service.ts (los capítulos) y story-images.service.ts.
 */
@Injectable()
export class StoriesService {
  constructor(@Inject(DB) private readonly db: Db) {}

  /** Capítulos publicados, votos y fecha de lo último publicado. Público: lo usa discovery para ordenar. */
  counts() {
    const chapterCount = this.db.select({ c: count() }).from(chapters).where(and(eq(chapters.storyId, stories.id), isLive));
    const voteCount = this.db
      .select({ c: count() })
      .from(votes)
      .innerJoin(chapters, eq(votes.chapterId, chapters.id))
      .where(eq(chapters.storyId, stories.id));
    const lastLive = this.db.select({ m: max(chapters.publishedAt) }).from(chapters).where(and(eq(chapters.storyId, stories.id), isLive));
    return {
      chapters: sql<number>`(${chapterCount})`.mapWith(Number),
      votes: sql<number>`(${voteCount})`.mapWith(Number),
      /** Para quien lee, "actualizada" es cuándo salió su último capítulo, no cuándo se tocó la ficha. */
      updatedAt: sql<Date>`coalesce((${lastLive}), ${stories.updatedAt})`.mapWith(stories.updatedAt),
    };
  }

  /** Las columnas de la tarjeta pública. La gestión de quien escribe suma las suyas (ver MyStoriesService). */
  columns() {
    return {
      slug: stories.slug, title: stories.title, author: profiles.handle, tagline: stories.tagline, synopsis: stories.synopsis,
      cover: stories.coverUrl, color: stories.color, ink: stories.ink, art: stories.art, spine: stories.spine, spineImage: stories.spineUrl,
      kind: stories.kind, genre: stories.genre,
      subgenres: stories.subgenres, fandom: stories.fandom, relation: stories.relation, characters: stories.characters,
      tropes: stories.tropes, warnings: stories.warnings, tags: stories.freeTags, rating: stories.rating, status: stories.status,
      format: stories.format, license: stories.license, reads: stories.reads,
      ...this.counts(),
    };
  }

  /**
   * Tarjeta pública de una historia (con autora, capítulos publicados y votos), sin filtro.
   * Punto de contacto: discovery (Explorar y búsqueda) arma sus listas con esto.
   */
  cards() {
    return this.db.select(this.columns()).from(stories).innerJoin(profiles, eq(stories.authorId, profiles.id));
  }

  async get(slug: string, viewer: Viewer | null) {
    const [story] = await this.cards().where(and(eq(stories.slug, slug), visibleTo(this.db, viewer)));
    if (!story) throw new NotFoundException('No encontramos esa historia');
    return story;
  }

  /** La historia, solo si quien lee la puede ver (publicada, sin retiro ni suspensión, y de su edad). */
  private async publicRow(slug: string, viewer: Viewer | null) {
    const [row] = await this.db.select().from(stories)
      .where(and(eq(stories.slug, slug), visibleTo(this.db, viewer, { needsChapter: false })));
    if (!row) throw new NotFoundException('No encontramos esa historia');
    return row;
  }

  /**
   * Quien lee cuenta solo lo publicado: el capítulo 3 es el tercero que salió, aunque la autora
   * tenga borradores en medio. Así nunca hay huecos entre un capítulo y el siguiente.
   */
  private async liveChapter(storyId: string, n: number) {
    if (n < 1) throw new NotFoundException('No encontramos ese capítulo');
    const [chapter] = await this.db.select().from(chapters).where(and(eq(chapters.storyId, storyId), isLive))
      .orderBy(asc(chapters.n)).limit(1).offset(n - 1);
    if (!chapter) throw new NotFoundException('No encontramos ese capítulo');
    return chapter;
  }

  async listChapters(slug: string, viewer: Viewer | null) {
    const story = await this.publicRow(slug, viewer);
    const list = await this.db
      .select({ title: chapters.title, badge: chapters.badge, publishedAt: chapters.publishedAt })
      .from(chapters)
      .where(and(eq(chapters.storyId, story.id), isLive))
      .orderBy(asc(chapters.n));
    return list.map((c, i) => ({ n: i + 1, ...c }));
  }

  async getChapter(slug: string, n: number, viewer: Viewer | null) {
    const story = await this.publicRow(slug, viewer);
    const chapter = await this.liveChapter(story.id, n);
    // Contador simple de lecturas; más adelante conviene contarlas por persona.
    await this.db.update(stories).set({ reads: sql`${stories.reads} + 1` }).where(eq(stories.id, story.id));
    const [{ c }] = await this.db.select({ c: count() }).from(votes).where(eq(votes.chapterId, chapter.id));
    return { n, title: chapter.title, titleStyle: chapter.titleStyle, badge: chapter.badge, content: chapter.content, publishedAt: chapter.publishedAt, votes: c };
  }

  /**
   * El capítulo `n` (contando solo lo publicado) de una historia que quien lee puede ver; 404 si no.
   * Punto de contacto: los comentarios (reading/comments) lo usan para saber dónde se comenta.
   */
  async readableChapter(slug: string, n: number, viewer: Viewer | null) {
    const story = await this.publicRow(slug, viewer);
    const chapter = await this.liveChapter(story.id, n);
    return { storyId: story.id, authorId: story.authorId, chapterId: chapter.id, content: chapter.content };
  }

  /** Si quien lee ya votó este capítulo, y cuántos votos tiene. El lector lo pide al abrirse. */
  async getVote(viewer: Viewer, slug: string, n: number) {
    const story = await this.publicRow(slug, viewer);
    const chapter = await this.liveChapter(story.id, n);
    const [[mine], [{ c }]] = await Promise.all([
      this.db.select({ userId: votes.userId }).from(votes).where(and(eq(votes.userId, viewer.id), eq(votes.chapterId, chapter.id))),
      this.db.select({ c: count() }).from(votes).where(eq(votes.chapterId, chapter.id)),
    ]);
    return { voted: Boolean(mine), votes: c };
  }

  async setVote(viewer: Viewer, slug: string, n: number, on: boolean) {
    const userId = viewer.id;
    const story = await this.publicRow(slug, viewer);
    const chapter = await this.liveChapter(story.id, n);
    if (on) await this.db.insert(votes).values({ userId, chapterId: chapter.id }).onConflictDoNothing();
    else await this.db.delete(votes).where(and(eq(votes.userId, userId), eq(votes.chapterId, chapter.id)));
    const [{ c }] = await this.db.select({ c: count() }).from(votes).where(eq(votes.chapterId, chapter.id));
    return { voted: on, votes: c };
  }
}
