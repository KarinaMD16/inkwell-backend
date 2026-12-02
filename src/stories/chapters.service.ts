import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, asc, eq, gt, gte, lt, sql } from 'drizzle-orm';
import { DB, type Db } from '../db/db.module.js';
import { chapters, stories } from '../db/schema.js';
import { chapterView, countWords, fullChapter } from './chapter-view.js';
import { keepVersion, reasonToKeep } from './chapter-versions.js';
import { STORAGE, type FileStorage } from '../storage/storage.js';
import { MyStoriesService, type StoryRow } from './my-stories.service.js';
import { checkPostImages } from './post-images.js';
import type { ChapterOrder, CreateChapter, ImportChapters, PublishChapter, UpdateChapter } from './stories.schemas.js';
import { recount, tagIdsOf, type Tx } from './tagging.js';

/** Bloquea la historia hasta el final de la transacción: dos altas a la vez no calculan el mismo número. */
async function lockStory(tx: Tx, storyId: string) {
  await tx.select({ id: stories.id }).from(stories).where(eq(stories.id, storyId)).for('update');
}

const lastN = (tx: Tx, storyId: string) =>
  tx.select({ last: sql<number>`coalesce(max(${chapters.n}), 0)`.mapWith(Number) }).from(chapters).where(eq(chapters.storyId, storyId));

/** Los capítulos, para quien escribe: crear, importar, guardar, publicar, reordenar y borrar. */
@Injectable()
export class ChaptersService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(STORAGE) private readonly storage: FileStorage,
    @Inject(MyStoriesService) private readonly myStories: MyStoriesService,
  ) {}

  private async chapterOf(story: StoryRow, id: string) {
    const [chapter] = await this.db.select().from(chapters).where(and(eq(chapters.id, id), eq(chapters.storyId, story.id)));
    if (!chapter) throw new NotFoundException('No encontramos ese capítulo');
    return chapter;
  }

  /** La historia (si es tuya) y uno de sus capítulos. Lo usa también el historial de versiones. */
  async ownedChapter(userId: string, slug: string, id: string) {
    const story = await this.myStories.owned(userId, slug);
    return { story, chapter: await this.chapterOf(story, id) };
  }

  /** Publicar algo saca la historia a la luz: sin esto quedaría invisible. */
  private async reveal(tx: Tx, story: StoryRow) {
    await tx.update(stories).set({ published: true, updatedAt: new Date() }).where(eq(stories.id, story.id));
    if (!story.published) await recount(tx, await tagIdsOf(tx, story.id));
  }

  async getMyChapter(userId: string, slug: string, id: string) {
    const { chapter } = await this.ownedChapter(userId, slug, id);
    return fullChapter(chapter);
  }

  /**
   * Agrega un capítulo al final. Con `requestId` es idempotente: un doble clic o un reintento
   * devuelve el capítulo que ya se creó en vez de crear otro.
   */
  async addChapter(userId: string, slug: string, input: CreateChapter) {
    const story = await this.myStories.owned(userId, slug);
    const { requestId = null } = input;
    checkPostImages(this.storage, story.id, input.content);
    return this.db.transaction(async (tx) => {
      // Con la historia bloqueada, un reintento que llega a la vez espera y ve el capítulo ya creado.
      await lockStory(tx, story.id);
      if (requestId) {
        const [done] = await tx.select().from(chapters).where(and(eq(chapters.storyId, story.id), eq(chapters.requestId, requestId)));
        if (done) return chapterView(done);
      }
      const [{ last }] = await lastN(tx, story.id);
      const [created] = await tx
        .insert(chapters)
        .values({
          storyId: story.id, n: last + 1, title: input.title, titleStyle: input.titleStyle, badge: input.badge, content: input.content,
          words: countWords(input.content), publishedAt: input.publish ? new Date() : null, requestId,
        })
        .returning();
      if (input.publish) await this.reveal(tx, story);
      else await tx.update(stories).set({ updatedAt: new Date() }).where(eq(stories.id, story.id));
      return chapterView(created);
    });
  }

  /**
   * Guarda como borradores, al final del índice, capítulos que vienen del importador. Llegan por tandas
   * (la web los manda de a pocos para mostrar el avance y no pasar el límite de 2 MB por petición).
   * `from` es el número que debe tocarle al primero: así, si una tanda se reintenta (se cortó la
   * conexión después de guardar), no se duplica nada (regla de idempotencia):
   * - si el índice termina justo antes de `from`, se crean;
   * - si esos números ya existen con los mismos títulos, era un reintento y se devuelven tal cual;
   * - si no, el índice cambió mientras tanto (otra pestaña) y se responde 409 sin tocar nada.
   * Toda la tanda va en una transacción: se guarda completa o no se guarda.
   */
  async importChapters(userId: string, slug: string, input: ImportChapters) {
    const story = await this.myStories.owned(userId, slug);
    const { from, chapters: list } = input;
    for (const c of list) checkPostImages(this.storage, story.id, c.content);
    return this.db.transaction(async (tx) => {
      await lockStory(tx, story.id);
      const [{ last }] = await lastN(tx, story.id);
      if (last === from - 1) {
        const created = await tx.insert(chapters).values(list.map((c, i) => ({
          storyId: story.id, n: from + i, title: c.title, content: c.content, words: countWords(c.content), publishedAt: null,
        }))).returning();
        await tx.update(stories).set({ updatedAt: new Date() }).where(eq(stories.id, story.id));
        return created.map(chapterView);
      }
      const existing = await tx.select().from(chapters)
        .where(and(eq(chapters.storyId, story.id), gte(chapters.n, from), lt(chapters.n, from + list.length)))
        .orderBy(asc(chapters.n));
      if (existing.length === list.length && existing.every((c, i) => c.title === list[i].title)) return existing.map(chapterView);
      throw new ConflictException('El índice de la historia cambió mientras importabas (quizá desde otra pestaña). Recarga la página: lo que ya se guardó está ahí, y puedes importar lo que falta.');
    });
  }

  /**
   * Guarda el capítulo tal como está. Si ya es público, los cambios se ven de inmediato.
   * Todo en una transacción, con el capítulo bloqueado mientras tanto:
   * - con `revision`, si otra pestaña u otro dispositivo guardó antes, no se pisa nada (409);
   * - antes de reemplazar, se guarda una copia en el historial si toca (ver chapter-versions.ts);
   * - la revisión sube en 1 y la historia queda como actualizada.
   */
  async updateChapter(userId: string, slug: string, id: string, input: UpdateChapter) {
    const story = await this.myStories.owned(userId, slug);
    const { revision, keepVersion: forceCopy, ...patch } = input;
    checkPostImages(this.storage, story.id, patch.content);
    const now = new Date();
    const saved = await this.db.transaction(async (tx) => {
      const [current] = await tx.select().from(chapters).where(and(eq(chapters.id, id), eq(chapters.storyId, story.id))).for('update');
      if (!current) throw new NotFoundException('No encontramos ese capítulo');
      if (revision !== undefined && revision !== current.revision) {
        throw new ConflictException({
          statusCode: 409, revision: current.revision,
          message: 'Este capítulo se guardó desde otra pestaña o dispositivo. No guardamos encima para no perder nada.',
        });
      }
      const words = patch.content ? countWords(patch.content) : current.words;
      const reason = forceCopy ? 'conflicto' : reasonToKeep(current, words, now);
      if (reason) await keepVersion(tx, current, reason, now);
      const [row] = await tx.update(chapters)
        .set({ ...patch, words, revision: current.revision + 1, updatedAt: now })
        .where(eq(chapters.id, id)).returning();
      await tx.update(stories).set({ updatedAt: now }).where(eq(stories.id, story.id));
      return row;
    });
    return chapterView(saved);
  }

  async publishChapter(userId: string, slug: string, id: string, input: PublishChapter) {
    const { story, chapter } = await this.ownedChapter(userId, slug, id);
    const now = new Date();
    if (input.at && input.at <= now) throw new BadRequestException('Para programar el capítulo elige una fecha que todavía no haya pasado');
    // Volver a publicar algo que ya está publicado no le cambia la fecha.
    const publishedAt = input.at ?? (chapter.publishedAt && chapter.publishedAt <= now ? chapter.publishedAt : now);
    return this.db.transaction(async (tx) => {
      // Lo que se publica queda en el historial: siempre se puede volver a "como estaba al publicar".
      if (chapter.content.length) await keepVersion(tx, chapter, 'publicar', now);
      const [saved] = await tx.update(chapters).set({ publishedAt }).where(eq(chapters.id, id)).returning();
      await this.reveal(tx, story);
      return chapterView(saved);
    });
  }

  /** De vuelta a borrador: deja de verse, pero no se pierde nada (tampoco sus votos). */
  async unpublishChapter(userId: string, slug: string, id: string) {
    await this.ownedChapter(userId, slug, id);
    const [saved] = await this.db.update(chapters).set({ publishedAt: null }).where(eq(chapters.id, id)).returning();
    return chapterView(saved);
  }

  async removeChapter(userId: string, slug: string, id: string) {
    const { story, chapter } = await this.ownedChapter(userId, slug, id);
    await this.db.transaction(async (tx) => {
      await tx.delete(chapters).where(eq(chapters.id, id));
      // Cierra el hueco en dos pasos (por negativos) para no chocar con el índice único de (historia, n).
      await tx.update(chapters).set({ n: sql`-${chapters.n}` }).where(and(eq(chapters.storyId, story.id), gt(chapters.n, chapter.n)));
      await tx.update(chapters).set({ n: sql`-${chapters.n} - 1` }).where(and(eq(chapters.storyId, story.id), sql`${chapters.n} < 0`));
    });
  }

  /** Reordena: `ids` trae todos los capítulos de la historia en el orden nuevo. */
  async reorder(userId: string, slug: string, { ids }: ChapterOrder) {
    const story = await this.myStories.owned(userId, slug);
    const current = await this.db.select({ id: chapters.id }).from(chapters).where(eq(chapters.storyId, story.id));
    const same = current.length === ids.length && new Set(ids).size === ids.length && current.every((c) => ids.includes(c.id));
    if (!same) throw new BadRequestException('La lista debe traer todos los capítulos de la historia, una sola vez cada uno');
    await this.db.transaction(async (tx) => {
      await tx.update(chapters).set({ n: sql`-${chapters.n}` }).where(eq(chapters.storyId, story.id));
      for (const [i, id] of ids.entries()) await tx.update(chapters).set({ n: i + 1 }).where(eq(chapters.id, id));
    });
    return (await this.myStories.manage(userId, slug)).chapterList;
  }
}
