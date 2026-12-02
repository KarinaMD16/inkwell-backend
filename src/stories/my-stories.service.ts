import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, asc, count, desc, eq, sql } from 'drizzle-orm';
import { slugify } from '../common/slug.js';
import { DB, type Db } from '../db/db.module.js';
import { chapters, profiles, stories } from '../db/schema.js';
import { removeQuietly, STORAGE, type FileStorage } from '../storage/storage.js';
import { stateOf } from './chapter-view.js';
import { postImagesPrefix } from './post-images.js';
import type { CreateStory, UpdateStory } from './stories.schemas.js';
import { StoriesService } from './stories.service.js';
import { recount, saveTags, tagIdsOf, type Tagged } from './tagging.js';

export type StoryRow = typeof stories.$inferSelect;

/** Un fanfic sin fandom no se puede encontrar por fandom: se pide siempre. */
function checkFandom(story: Pick<Tagged, 'kind' | 'fandom'>) {
  if (story.kind === 'Fanfic' && (!story.fandom.trim() || story.fandom.trim().toLowerCase() === 'original')) {
    throw new BadRequestException({ message: 'Datos inválidos', errors: [{ campo: 'fandom', error: 'Dinos de qué fandom es tu fanfic' }] });
  }
}

/**
 * La historia, para quien la escribe: sus historias, crear, editar los detalles y borrar.
 * `owned()` es la puerta de todo lo demás (capítulos, portadas, importar, versiones).
 */
@Injectable()
export class MyStoriesService {
  private readonly log = new Logger(MyStoriesService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(STORAGE) private readonly storage: FileStorage,
    @Inject(StoriesService) private readonly stories: StoriesService,
  ) {}

  /** Las historias de quien pregunta, publicadas o no, con el total de capítulos contando borradores. */
  listMine(authorId: string) {
    const allChapters = this.db.select({ c: count() }).from(chapters).where(eq(chapters.storyId, stories.id));
    return this.db
      .select({
        ...this.stories.columns(), published: stories.published, totalChapters: sql<number>`(${allChapters})`.mapWith(Number), updatedAt: stories.updatedAt,
        // La autora ve si moderación se la retiró y por qué.
        removedAt: stories.removedAt, removedReason: stories.removedReason,
      })
      .from(stories)
      .innerJoin(profiles, eq(stories.authorId, profiles.id))
      .where(eq(stories.authorId, authorId))
      .orderBy(desc(stories.updatedAt));
  }

  /**
   * Fila interna, solo si es de quien pregunta. Una historia ajena responde igual que una que no
   * existe (404, no 403): así, probar slugs no sirve para saber qué historias hay, ni borradores.
   */
  async owned(userId: string, slug: string): Promise<StoryRow> {
    const [story] = await this.db.select().from(stories).where(and(eq(stories.slug, slug), eq(stories.authorId, userId)));
    if (!story) throw new NotFoundException('No encontramos esa historia');
    return story;
  }

  /** Todo lo que necesita la pantalla de gestión: la ficha completa y los capítulos con su estado. */
  async manage(userId: string, slug: string) {
    const story = await this.owned(userId, slug);
    const [view] = await this.stories.cards().where(eq(stories.id, story.id));
    const list = await this.db
      .select({ id: chapters.id, n: chapters.n, title: chapters.title, badge: chapters.badge, words: chapters.words, publishedAt: chapters.publishedAt, updatedAt: chapters.updatedAt })
      .from(chapters)
      .where(eq(chapters.storyId, story.id))
      .orderBy(asc(chapters.n));
    return {
      ...view, published: story.published, totalChapters: list.length, updatedAt: story.updatedAt,
      removedAt: story.removedAt, removedReason: story.removedReason, chatStyle: story.chatStyle,
      chapterList: list.map((c) => ({ ...c, state: stateOf(c.publishedAt) })),
    };
  }

  /**
   * Crea la historia. Con `requestId` es idempotente: un doble clic o un reintento (se cortó la
   * conexión después de guardar) devuelve la misma historia en vez de crear `titulo-2`.
   */
  async create(authorId: string, input: CreateStory) {
    const { tags: freeTags, requestId = null, ...fields } = input;
    const story = { ...fields, relation: fields.relation ?? null, freeTags };
    checkFandom(story);
    const already = () => (requestId ? this.byRequest(authorId, requestId) : undefined);
    const done = await already();
    if (done) return done;
    const base = slugify(input.title) || 'historia';
    for (let i = 0; i < 6; i++) {
      const slug = i === 0 ? base : `${base}-${i + 1}`;
      const created = await this.db.transaction(async (tx) => {
        const [row] = await tx.insert(stories).values({ ...story, slug, authorId, requestId }).onConflictDoNothing().returning({ id: stories.id, slug: stories.slug });
        if (row) await saveTags(tx, row.id, story);
        return row;
      });
      if (created) return { slug: created.slug };
      // No entró: o el slug está ocupado, o la misma petición llegó a la vez por otro lado y ganó.
      const twin = await already();
      if (twin) return twin;
    }
    throw new ConflictException('Ya existen varias historias con ese título; prueba con otro');
  }

  private async byRequest(authorId: string, requestId: string) {
    const [row] = await this.db.select({ slug: stories.slug }).from(stories)
      .where(and(eq(stories.authorId, authorId), eq(stories.requestId, requestId)));
    return row;
  }

  async update(userId: string, slug: string, patch: UpdateStory) {
    const story = await this.owned(userId, slug);
    const { tags: freeTags, ...fields } = patch;
    const next = { ...story, ...fields, ...(freeTags ? { freeTags } : {}) };
    checkFandom(next);
    await this.db.transaction(async (tx) => {
      await tx.update(stories).set({
        title: next.title, tagline: next.tagline, synopsis: next.synopsis, kind: next.kind, genre: next.genre, rating: next.rating,
        status: next.status, license: next.license, format: next.format, color: next.color, ink: next.ink, art: next.art, spine: next.spine,
        published: next.published, chatStyle: next.chatStyle, updatedAt: new Date(),
      }).where(eq(stories.id, story.id));
      // También recuenta los usos: cubre el cambio de etiquetas y el de visibilidad.
      await saveTags(tx, story.id, next);
    });
    return this.manage(userId, slug);
  }

  async remove(userId: string, slug: string) {
    const story = await this.owned(userId, slug);
    await this.db.transaction(async (tx) => {
      const used = await tagIdsOf(tx, story.id);
      await tx.delete(stories).where(eq(stories.id, story.id));
      await recount(tx, used);
    });
    await removeQuietly(this.storage, this.log, story.coverUrl, story.spineUrl);
    // Las imágenes de sus posts también. Es limpieza: si falla, solo se avisa en el log.
    try {
      await this.storage.removePrefix(postImagesPrefix(story.id));
    } catch (err) {
      this.log.warn(`No se pudieron borrar las imágenes de posts de ${story.id}: ${(err as Error).message}`);
    }
  }
}
