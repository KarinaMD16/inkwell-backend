import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { ACCOUNT_ADMIN, type AccountAdmin } from '../auth/auth-admin.js';
import type { AuthUser } from '../auth/auth.service.js';
import { DB, type Db } from '../db/db.module.js';
import { chapters, comments, follows, library, profiles, readingListItems, readingLists, readingPrefs, stories, votes } from '../db/schema.js';
import { postImagesPrefix } from '../stories/stories.service.js';
import { recount, tagIdsOfAuthor } from '../stories/tagging.js';
import { STORAGE, type FileStorage } from '../storage/storage.js';

/**
 * Lo que toca la cuenta entera: borrarla con todo lo suyo y entregarle una copia de sus datos.
 * Lo usan la propia persona (/me) y administración (/admin).
 */
@Injectable()
export class AccountsService {
  private readonly log = new Logger(AccountsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(STORAGE) private readonly storage: FileStorage,
    @Inject(ACCOUNT_ADMIN) private readonly accounts: AccountAdmin,
  ) {}

  /**
   * Borra la cuenta para siempre (regla 20): la de Supabase Auth (con sus sesiones y su acceso con
   * Google), el perfil, las historias con sus capítulos, la repisa, los votos y las imágenes.
   * Sus comentarios en historias ajenas, según `eraseComments`:
   * - false (por defecto): se quedan sin autor ("Usuario eliminado") para que las conversaciones no
   *   pierdan el hilo; la base pone `author_id` en null al borrar el perfil.
   * - true: además se vacían ("Este comentario fue eliminado"), en la misma transacción.
   * Lo usan la propia persona (DELETE /me) y administración (DELETE /admin/users/:id).
   */
  async delete(id: string, { eraseComments = false }: { eraseComments?: boolean } = {}): Promise<void> {
    const [profile] = await this.db.select().from(profiles).where(eq(profiles.id, id));
    const own = await this.db.select({ id: stories.id, cover: stories.coverUrl, spine: stories.spineUrl }).from(stories).where(eq(stories.authorId, id));
    const covers = own.flatMap((r) => [r.cover, r.spine]);
    // Primero la cuenta: sin ella nadie puede volver a entrar. Si después fallara la base, el perfil
    // huérfano lo limpia `npm run db:limpiar-muestra` (busca perfiles sin cuenta).
    await this.accounts.deleteUser(id);
    if (profile) {
      await this.db.transaction(async (tx) => {
        const used = await tagIdsOfAuthor(tx, id);
        if (eraseComments) {
          await tx.update(comments).set({ body: '', deletedAt: new Date() })
            .where(and(eq(comments.authorId, id), isNull(comments.deletedAt)));
        }
        await tx.delete(profiles).where(eq(profiles.id, id)); // en cascada: historias, capítulos, votos, repisa
        await recount(tx, used);
      });
    }
    // Las imágenes se borran al final: si falla, la cuenta ya no existe y solo queda aviso en el log.
    for (const url of [profile?.avatarUrl, profile?.bannerUrl, ...covers]) {
      if (!url) continue;
      try {
        await this.storage.removeByUrl(url);
      } catch (err) {
        this.log.warn(`No se pudo borrar ${url}: ${(err as Error).message}`);
      }
    }
    for (const story of own) {
      try {
        await this.storage.removePrefix(postImagesPrefix(story.id));
      } catch (err) {
        this.log.warn(`No se pudieron borrar las imágenes de posts de ${story.id}: ${(err as Error).message}`);
      }
    }
  }

  /** Una copia de todo lo que Inkwell guarda de la persona, para descargar. */
  async export(user: AuthUser) {
    const [profile] = await this.db.select().from(profiles).where(eq(profiles.id, user.id));
    if (!profile) throw new NotFoundException('Todavía no tienes perfil');
    const own = await this.db.select().from(stories).where(eq(stories.authorId, user.id)).orderBy(asc(stories.createdAt));
    const chapterRows = own.length
      ? await this.db.select().from(chapters).where(inArray(chapters.storyId, own.map((s) => s.id))).orderBy(asc(chapters.n))
      : [];
    const shelf = await this.db
      .select({ historia: stories.slug, titulo: stories.title, capitulo: library.chapter, actualizado: library.updatedAt })
      .from(library).innerJoin(stories, eq(stories.id, library.storyId))
      .where(eq(library.userId, user.id));
    const voted = await this.db
      .select({ historia: stories.slug, capitulo: chapters.title, fecha: votes.createdAt })
      .from(votes).innerJoin(chapters, eq(chapters.id, votes.chapterId)).innerJoin(stories, eq(stories.id, chapters.storyId))
      .where(eq(votes.userId, user.id));
    const [lector] = await this.db
      .select({ tamano: readingPrefs.size, serifa: readingPrefs.serif, interlineado: readingPrefs.spacing, tema: readingPrefs.theme })
      .from(readingPrefs).where(eq(readingPrefs.userId, user.id));
    const followed = await this.db.select({ usuario: profiles.handle, desde: follows.createdAt })
      .from(follows).innerJoin(profiles, eq(profiles.id, follows.followedId))
      .where(eq(follows.followerId, user.id)).orderBy(asc(follows.createdAt));
    const said = await this.db
      .select({ historia: stories.slug, capitulo: chapters.title, parrafo: comments.blockId, texto: comments.body, fecha: comments.createdAt, editado: comments.editedAt })
      .from(comments).innerJoin(chapters, eq(chapters.id, comments.chapterId)).innerJoin(stories, eq(stories.id, chapters.storyId))
      .where(and(eq(comments.authorId, user.id), isNull(comments.deletedAt))).orderBy(asc(comments.createdAt));
    const myLists = await this.db.select({ id: readingLists.id, nombre: readingLists.name, publica: readingLists.isPublic, creada: readingLists.createdAt })
      .from(readingLists).where(eq(readingLists.userId, user.id)).orderBy(asc(readingLists.createdAt));
    const listed = myLists.length
      ? await this.db.select({ lista: readingListItems.listId, historia: stories.slug, agregada: readingListItems.addedAt })
        .from(readingListItems).innerJoin(stories, eq(stories.id, readingListItems.storyId))
        .where(inArray(readingListItems.listId, myLists.map((l) => l.id))).orderBy(asc(readingListItems.addedAt))
      : [];

    return {
      exportado: new Date().toISOString(),
      cuenta: { id: user.id, correo: user.email },
      perfil: {
        usuario: profile.handle, nombre: profile.name, presentacion: profile.bio, enlace: profile.link,
        foto: profile.avatarUrl, portada: profile.bannerUrl, nacimiento: profile.birthdate, verMas18: profile.showMature, gustos: profile.interests, rol: profile.role,
        creado: profile.createdAt,
      },
      historias: own.map((s) => ({
        slug: s.slug, titulo: s.title, frase: s.tagline, sinopsis: s.synopsis, portada: s.coverUrl, lomo: { ...s.spine, imagen: s.spineUrl }, tipo: s.kind,
        genero: s.genre, subgeneros: s.subgenres, fandom: s.fandom, relacion: s.relation, personajes: s.characters,
        tropos: s.tropes, advertencias: s.warnings, etiquetas: s.freeTags, clasificacion: s.rating, estado: s.status,
        formato: s.format, licencia: s.license, idioma: s.language, publicada: s.published, lecturas: s.reads,
        creada: s.createdAt, actualizada: s.updatedAt,
        capitulos: chapterRows.filter((c) => c.storyId === s.id).map((c) => ({
          orden: c.n, titulo: c.title, etiqueta: c.badge, palabras: c.words, publicado: c.publishedAt,
          contenido: c.content, creado: c.createdAt, actualizado: c.updatedAt,
        })),
      })),
      repisa: shelf,
      votos: voted,
      lector: lector ?? null,
      sigues: followed,
      comentarios: said,
      listas: myLists.map(({ id, ...l }) => ({ ...l, historias: listed.filter((i) => i.lista === id).map(({ lista: _lista, ...i }) => i) })),
    };
  }
}
