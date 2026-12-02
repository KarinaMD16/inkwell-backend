import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn, boolean, check, date, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid,
} from 'drizzle-orm/pg-core';

/**
 * Esquema de Inkwell. Todas las tablas tienen RLS activado y ninguna política:
 * la API de datos de Supabase (PostgREST) no puede leer ni escribir nada, y todo
 * pasa por esta API, que se conecta directo a Postgres.
 */

/** Bloques de un capítulo: mismo formato que usa el frontend, pensado para TipTap. */
/** Formato dentro de un párrafo: [inicio, fin, negrita | cursiva | subrayado], contando caracteres de `text`. */
export type Mark = [start: number, end: number, kind: 'b' | 'i' | 'u'];
export type Align = 'left' | 'center' | 'right' | 'justify';

/**
 * El párrafo guarda su texto plano en `text` (sobre eso se cuenta y se busca) y el formato aparte,
 * en `marks` y `align`. Un párrafo sin formato es solo { type, text }.
 */
/** Temas visuales de la plantilla de chat. El primero es el de siempre. */
export const CHAT_THEMES = ['tinta', 'medianoche', 'brillo', 'poster', 'contorno'] as const;
export type ChatTheme = (typeof CHAT_THEMES)[number];
/** Tema y estilo de chat que eligió la autora para su historia: los chats nuevos salen así. */
export type ChatStyle = { theme: ChatTheme; group: boolean };

/** Los dos tipos de post de red social. */
export const POST_VARIANTS = ['texto', 'imagen'] as const;
export type PostVariant = (typeof POST_VARIANTS)[number];
export type PostComment = { who: string; text: string };

export type Block = (
  | { type: 'p'; text: string; align?: Align; marks?: Mark[] }
  | {
    type: 'chat'; title: string; messages: { who: string; text: string; me?: boolean }[];
    /** Cómo se ve (ver CHAT_THEMES). Sin tema: "tinta". */
    theme?: ChatTheme;
    /** Grupal: cada mensaje recibido lleva el nombre de quien lo manda. Sin dato: grupal. */
    group?: boolean;
  }
  | {
    type: 'post';
    /** Usuario de quien publica, sin "@". */
    author: string;
    /** El texto del post (en el de imagen, el pie de foto). */
    text: string;
    /** Post de texto o con una imagen. Sin dato: de texto (así eran los posts de antes). */
    variant?: PostVariant;
    /** Nombre que se muestra arriba del usuario. */
    name?: string;
    /** Fecha de publicación tal como la escribe la autora ("hace 2 h", "14 de febrero"). */
    date?: string;
    /** Solo el de imagen: URL de la imagen subida a nuestro almacenamiento (ver checkPostImages en stories/post-images.ts). */
    image?: string;
    /** Descripción de la imagen para lectores de pantalla. */
    alt?: string;
    /** Usuarios a los que les gustó, en orden. */
    likedBy?: string[];
    /** Total de "me gusta" que se muestra; si es menor que `likedBy`, cuenta `likedBy`. */
    likes?: number;
    /** Comentarios (o respuestas, en el de texto) simulados. */
    comments?: PostComment[];
  }
  | { type: 'ficha'; name: string; tags: string[]; text: string }
  | { type: 'interludio'; text: string }
) & {
  /** Id estable del bloque, el ancla de los comentarios por párrafo (ver stories/block-ids.ts). */
  id?: string;
};

/** Tipografía y adorno del título de un capítulo. El título se guarda como texto normal. */
export type TitleStyle = { face: 'redonda' | 'novela' | 'maquina'; ornament: 'ninguno' | 'sparkle' | 'heart' | 'moon' };
/**
 * Diseño del lomo en la repisa. `source`: de qué está hecho (el color de la historia, la imagen de
 * portada que continúa por el lomo, o una imagen propia en `spine_url`). La textura y el adorno van encima.
 */
export type SpineStyle = {
  source: 'color' | 'portada' | 'imagen';
  texture: 'lisa' | 'tela' | 'cuero' | 'lino' | 'papel';
  ornament: 'ninguno' | 'bandas' | 'filete' | 'marco';
};
export const DEFAULT_SPINE: SpineStyle = { source: 'color', texture: 'lisa', ornament: 'ninguno' };

const createdAt = timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/**
 * Perfil de cada persona. El id es el mismo del usuario en Supabase Auth (auth.users.id):
 * así la cuenta y el perfil quedan unidos. El correo y la contraseña no se copian aquí; los
 * guarda Supabase Auth y la API los lee del token de sesión.
 *
 * Públicos: handle, name, bio, link, avatarUrl, bannerUrl, createdAt.
 * Privado (solo GET /me): birthdate, showMature.
 */
/**
 * Roles, de menos a más permisos. Moderación modera a quien lee; administración además
 * modera a moderación, cambia roles y borra cuentas.
 */
export const ROLES = ['lector', 'moderador', 'admin'] as const;
export type Role = (typeof ROLES)[number];

const textArray = (name: string) => text(name).array().notNull().default(sql`'{}'::text[]`);

export const profiles = pgTable('profiles', {
  id: uuid('id').primaryKey(),
  handle: text('handle').notNull().unique(),
  name: text('name').notNull(),
  bio: text('bio').notNull().default(''),
  /** Un enlace externo (Instagram, Ko-fi, un sitio…). Siempre https. */
  link: text('link'),
  /** URLs públicas de las imágenes ya procesadas (webp) en el almacenamiento de archivos. */
  avatarUrl: text('avatar_url'),
  bannerUrl: text('banner_url'),
  /** Para la clasificación por edad. Nunca se muestra en el perfil público. */
  birthdate: date('birthdate'),
  /** Quiere ver +18. Solo cuenta si es mayor de edad (ver visibility/visibility.ts). Privado, como la fecha. */
  showMature: boolean('show_mature').notNull().default(false),
  /** Versión de Términos y Privacidad que aceptó (ver me/terms.ts) y cuándo. null = todavía no los aceptó. */
  termsVersion: text('terms_version'),
  termsAcceptedAt: timestamp('terms_accepted_at', { withTimezone: true }),
  /** Lo que le gusta leer (géneros y fanfic), elegido en la bienvenida. Privado: sirve para recomendar. */
  interests: textArray('interests'),
  /** lector, moderador o admin. Ver ROLES. */
  role: text('role').$type<Role>().notNull().default('lector'),
  /** Con fecha, la cuenta está suspendida: no puede escribir y su perfil e historias no se ven. */
  suspendedAt: timestamp('suspended_at', { withTimezone: true }),
  suspendedReason: text('suspended_reason'),
  createdAt,
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [check('profiles_role_check', sql`${t.role} in ('lector', 'moderador', 'admin')`)]).enableRLS();

/**
 * Una historia. Las etiquetas viven en dos sitios a propósito:
 * - aquí, como texto y listas (genre, fandom, tropes…): es lo que se muestra, y las listas
 *   de historias se leen sin ningún join;
 * - en `tags` + `story_tags`: es por donde se busca y se filtra (incluir, excluir, autocompletar).
 * Las dos copias se escriben juntas, en una transacción, en stories/tagging.ts. Nada más las toca.
 */
export const stories = pgTable('stories', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  slug: text('slug').notNull().unique(),
  authorId: uuid('author_id').notNull().references(() => profiles.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  tagline: text('tagline').notNull().default(''),
  synopsis: text('synopsis').notNull().default(''),
  coverUrl: text('cover_url'),
  /** Color de portada generada y de lomo. */
  color: text('color').notNull().default('#0F8B80'),
  ink: text('ink').notNull().default('#FFFBF8'),
  art: text('art').notNull().default('sun'),
  spine: jsonb('spine').$type<SpineStyle>().notNull().default(DEFAULT_SPINE),
  /** Imagen propia del lomo (webp, angosta y alta). Solo se usa con spine.source = 'imagen'. */
  spineUrl: text('spine_url'),
  /** Tema y estilo de los chats de esta historia (se elige al insertar el primero). null: todavía no. */
  chatStyle: jsonb('chat_style').$type<ChatStyle>(),
  /** Original, Fanfic, Poesía o No ficción. Solo un fanfic lleva fandom. */
  kind: text('kind').notNull().default('Original'),
  /** Género principal: el que se ve en la tarjeta. */
  genre: text('genre').notNull(),
  subgenres: textArray('subgenres'),
  fandom: text('fandom').notNull().default('Original'),
  relation: text('relation'),
  characters: textArray('characters'),
  tropes: textArray('tropes'),
  warnings: textArray('warnings'),
  /** Etiquetas libres, las que no caben en las otras categorías. */
  freeTags: textArray('free_tags'),
  rating: text('rating').notNull().default('+13'),
  status: text('status').notNull().default('En curso'),
  format: text('format').notNull().default('Narrativa'),
  license: text('license').notNull().default('Todos los derechos reservados'),
  language: text('language').notNull().default('es'),
  reads: integer('reads').notNull().default(0),
  /** La autora quiere que se vea. Aun así solo aparece si tiene al menos un capítulo publicado. */
  published: boolean('published').notNull().default(false),
  /** Con fecha, moderación la retiró: no se ve aunque esté publicada. La autora la sigue viendo. */
  removedAt: timestamp('removed_at', { withTimezone: true }),
  removedReason: text('removed_reason'),
  /** Título, frase gancho y etiquetas en minúsculas y sin tildes: sobre esto corre la búsqueda. */
  searchText: text('search_text').notNull().default(''),
  /** Clave que manda la web al crear: si la misma petición llega dos veces, devuelve la misma historia. */
  requestId: uuid('request_id'),
  createdAt,
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index('stories_author').on(t.authorId),
  uniqueIndex('stories_author_request').on(t.authorId, t.requestId),
  index('stories_search').using('gin', sql`to_tsvector('simple', ${t.searchText})`),
]).enableRLS();

export const chapters = pgTable('chapters', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  storyId: uuid('story_id').notNull().references(() => stories.id, { onDelete: 'cascade' }),
  /** Posición dentro de la historia, contando borradores. Quien lee ve otra numeración: solo lo publicado. */
  n: integer('n').notNull(),
  title: text('title').notNull(),
  titleStyle: jsonb('title_style').$type<TitleStyle>(),
  /** Etiqueta de plantilla que se muestra en el índice: Chat, Fichas, Interludio. */
  badge: text('badge'),
  content: jsonb('content').$type<Block[]>().notNull().default(sql`'[]'::jsonb`),
  words: integer('words').notNull().default(0),
  /** null = borrador. Una fecha futura = programado. */
  publishedAt: timestamp('published_at', { withTimezone: true }),
  /**
   * Sube en 1 con cada guardado. Quien guarda dice sobre qué versión trabajó: si no es la última
   * (otra pestaña u otro dispositivo guardó antes), la API no pisa nada y responde 409.
   */
  revision: integer('revision').notNull().default(1),
  /** Clave que manda la web al crear: si la misma petición llega dos veces, devuelve el mismo capítulo. */
  requestId: uuid('request_id'),
  createdAt,
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('chapters_story_n').on(t.storyId, t.n), uniqueIndex('chapters_story_request').on(t.storyId, t.requestId)]).enableRLS();

/**
 * Historial de un capítulo: copias de cómo estaba antes de un cambio, para poder volver atrás.
 * Una por sesión de escritura y las de seguridad (publicar, borrado grande, conflicto, restaurar);
 * como máximo 10 por capítulo. Las reglas están en stories/chapter-versions.ts.
 */
export const VERSION_REASONS = ['sesion', 'publicar', 'restaurar', 'recorte', 'conflicto'] as const;
export type VersionReason = (typeof VERSION_REASONS)[number];
export const chapterVersions = pgTable('chapter_versions', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  chapterId: uuid('chapter_id').notNull().references(() => chapters.id, { onDelete: 'cascade' }),
  /** La revisión del capítulo que se copió. */
  revision: integer('revision').notNull(),
  title: text('title').notNull(),
  titleStyle: jsonb('title_style').$type<TitleStyle>(),
  content: jsonb('content').$type<Block[]>().notNull(),
  words: integer('words').notNull().default(0),
  reason: text('reason').$type<VersionReason>().notNull(),
  createdAt,
}, (t) => [index('chapter_versions_chapter_created').on(t.chapterId, t.createdAt)]).enableRLS();

/** Categorías de etiqueta. Cada una es una faceta distinta del buscador. */
export const TAG_KINDS = ['genero', 'fandom', 'personaje', 'relacion', 'tropo', 'advertencia', 'libre'] as const;
export type TagKind = (typeof TAG_KINDS)[number];

/**
 * Catálogo de etiquetas. Nace sola cuando alguien la usa por primera vez. `slug` es el nombre
 * sin tildes ni mayúsculas: "Slow burn", "slow-burn" y "SLOW BURN" son la misma etiqueta, y
 * `name` es como la escribió la primera persona.
 */
export const tags = pgTable('tags', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  kind: text('kind').$type<TagKind>().notNull(),
  slug: text('slug').notNull(),
  name: text('name').notNull(),
  /** Historias visibles que la usan. Ordena el autocompletado y evita contar en cada consulta. */
  uses: integer('uses').notNull().default(0),
  createdAt,
}, (t) => [
  uniqueIndex('tags_kind_slug').on(t.kind, t.slug),
  // Autocompletar por prefijo: "slow" encuentra "slow-burn".
  index('tags_slug_prefix').on(t.slug.op('text_pattern_ops')),
]).enableRLS();

export const storyTags = pgTable('story_tags', {
  storyId: uuid('story_id').notNull().references(() => stories.id, { onDelete: 'cascade' }),
  tagId: uuid('tag_id').notNull().references(() => tags.id, { onDelete: 'cascade' }),
}, (t) => [
  primaryKey({ columns: [t.storyId, t.tagId] }),
  // "Historias con esta etiqueta": el camino de los filtros de incluir y excluir.
  index('story_tags_tag').on(t.tagId, t.storyId),
]).enableRLS();

/**
 * Etiquetas que cada persona no quiere ver (preferencia de contenido). Las historias que las
 * llevan no salen en sus listas ni búsquedas; el enlace directo sigue abriendo. Ver visibility.ts.
 */
export const blockedTags = pgTable('blocked_tags', {
  userId: uuid('user_id').notNull().references(() => profiles.id, { onDelete: 'cascade' }),
  tagId: uuid('tag_id').notNull().references(() => tags.id, { onDelete: 'cascade' }),
  createdAt,
}, (t) => [primaryKey({ columns: [t.userId, t.tagId] })]).enableRLS();

/** La repisa de cada persona: historia guardada y capítulo por el que va. */
export const library = pgTable('library', {
  userId: uuid('user_id').notNull().references(() => profiles.id, { onDelete: 'cascade' }),
  storyId: uuid('story_id').notNull().references(() => stories.id, { onDelete: 'cascade' }),
  chapter: integer('chapter').notNull().default(1),
  /**
   * El párrafo (id de bloque, ver stories/block-ids.ts) por el que iba dentro de `chapter`, para
   * "Seguir donde lo dejé". null: el principio del capítulo. Si la autora borra ese párrafo, el
   * lector simplemente no lo encuentra y abre desde arriba.
   */
  blockId: text('block_id'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.userId, t.storyId] })]).enableRLS();

export const votes = pgTable('votes', {
  userId: uuid('user_id').notNull().references(() => profiles.id, { onDelete: 'cascade' }),
  chapterId: uuid('chapter_id').notNull().references(() => chapters.id, { onDelete: 'cascade' }),
  createdAt,
}, (t) => [primaryKey({ columns: [t.userId, t.chapterId] })]).enableRLS();

/** Límites de las listas de lectura (regla 7: textos con largo máximo; y que nadie llene la base). */
export const LIST_LIMITS = { name: 60, perUser: 50, stories: 500 } as const;

/**
 * Listas de lectura que arma cada persona ("Para el verano", "Mis enemies to lovers"). Una historia
 * puede estar en varias, aunque no esté en la repisa. Privadas por defecto: una pública la puede ver
 * cualquiera con el enlace, pero cada quien solo ve las historias que le tocan por su edad.
 */
export const readingLists = pgTable('reading_lists', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  userId: uuid('user_id').notNull().references(() => profiles.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  isPublic: boolean('is_public').notNull().default(false),
  createdAt,
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  // Dos listas tuyas no pueden llamarse igual (sin importar mayúsculas): así un doble clic en "Crear" no duplica.
  uniqueIndex('reading_lists_user_name').on(t.userId, sql`lower(${t.name})`),
  check('reading_lists_name_check', sql`char_length(${t.name}) between 1 and 60`),
]).enableRLS();

/** Qué historias tiene cada lista, en el orden en que se agregaron. */
export const readingListItems = pgTable('reading_list_items', {
  listId: uuid('list_id').notNull().references(() => readingLists.id, { onDelete: 'cascade' }),
  storyId: uuid('story_id').notNull().references(() => stories.id, { onDelete: 'cascade' }),
  addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.listId, t.storyId] }),
  index('reading_list_items_story').on(t.storyId),
]).enableRLS();

/**
 * Quién sigue a quién. Seguir a una autora es lo que, más adelante, hace llegar el aviso de
 * "capítulo nuevo". Nadie se sigue a sí mismo.
 */
export const follows = pgTable('follows', {
  followerId: uuid('follower_id').notNull().references(() => profiles.id, { onDelete: 'cascade' }),
  followedId: uuid('followed_id').notNull().references(() => profiles.id, { onDelete: 'cascade' }),
  createdAt,
}, (t) => [
  primaryKey({ columns: [t.followerId, t.followedId] }),
  // Para contar seguidores y, después, avisarles: se busca por a quién siguen.
  index('follows_followed').on(t.followedId),
  check('follows_not_self', sql`${t.followerId} <> ${t.followedId}`),
]).enableRLS();

/** Largo máximo de un comentario (regla 7). */
export const COMMENT_MAX = 2000;

/**
 * Comentarios de un capítulo. Con `blockId` es un comentario de párrafo (el id estable del bloque,
 * ver stories/block-ids.ts); sin él, del capítulo entero. Las respuestas cuelgan de un comentario
 * principal (`parentId`), en un solo nivel. Borrar un comentario no quita la fila: se vacía y se marca
 * (`deletedAt`), y se muestra como "Este comentario fue eliminado" para que la conversación no pierda el hilo.
 */
export const comments = pgTable('comments', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  chapterId: uuid('chapter_id').notNull().references(() => chapters.id, { onDelete: 'cascade' }),
  /**
   * Quién lo escribió. null: esa persona eliminó su cuenta. El comentario se queda (con su texto y sus
   * respuestas) y se muestra como de "Usuario eliminado", sin nada que lleve a la cuenta borrada.
   */
  authorId: uuid('author_id').references(() => profiles.id, { onDelete: 'set null' }),
  parentId: uuid('parent_id').references((): AnyPgColumn => comments.id, { onDelete: 'cascade' }),
  blockId: text('block_id'),
  body: text('body').notNull(),
  createdAt,
  editedAt: timestamp('edited_at', { withTimezone: true }),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (t) => [
  index('comments_chapter').on(t.chapterId, t.createdAt),
  index('comments_parent').on(t.parentId),
  check('comments_body_check', sql`char_length(${t.body}) <= 2000`),
]).enableRLS();

/**
 * Qué avisos quiere cada persona en Novedades (los interruptores de Ajustes) y hasta cuándo los leyó.
 * Los avisos no se guardan uno por uno: se arman al pedirlos con lo que ya existe (capítulos, comentarios,
 * seguidores; ver reading/notifications.service.ts). Lo posterior a `readAt` cuenta como no leído.
 * Sin fila, valen los valores por defecto.
 */
export const notificationPrefs = pgTable('notification_prefs', {
  userId: uuid('user_id').primaryKey().references(() => profiles.id, { onDelete: 'cascade' }),
  /** Capítulos nuevos de historias de la repisa o de autores que sigue. */
  chapters: boolean('chapters').notNull().default(true),
  /** Respuestas a sus comentarios y comentarios en sus historias. */
  replies: boolean('replies').notNull().default(true),
  /** Seguidores nuevos. */
  followers: boolean('followers').notNull().default(false),
  readAt: timestamp('read_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}).enableRLS();

export const READER_SPACINGS = ['justo', 'normal', 'amplio'] as const;
export const READER_THEMES = ['claro', 'sepia', 'oscuro'] as const;
export const READER_SIZE = { min: 15, max: 26 } as const;

/**
 * Cómo le gusta leer a cada persona (los ajustes "Aa" del lector), para que se vean igual en
 * todos sus dispositivos. Una fila por cuenta; sin fila, el lector usa sus valores por defecto.
 */
export const readingPrefs = pgTable('reading_prefs', {
  userId: uuid('user_id').primaryKey().references(() => profiles.id, { onDelete: 'cascade' }),
  /** Tamaño de la letra del capítulo, en px. */
  size: integer('size').notNull().default(19),
  /** true: Literata (con serifa); false: la letra de la interfaz. */
  serif: boolean('serif').notNull().default(true),
  spacing: text('spacing').$type<(typeof READER_SPACINGS)[number]>().notNull().default('normal'),
  theme: text('theme').$type<(typeof READER_THEMES)[number]>().notNull().default('claro'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check('reading_prefs_size_check', sql`${t.size} between 15 and 26`),
  check('reading_prefs_spacing_check', sql`${t.spacing} in ('justo', 'normal', 'amplio')`),
  check('reading_prefs_theme_check', sql`${t.theme} in ('claro', 'sepia', 'oscuro')`),
]).enableRLS();

/**
 * Lo que hizo moderación y administración, para poder revisarlo después. `target` es el id del
 * perfil o el slug de la historia; queda aunque lo afectado se borre.
 */
export const adminActions = pgTable('admin_actions', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  actorId: uuid('actor_id').references(() => profiles.id, { onDelete: 'set null' }),
  /** El @ de quien actuó, por si después borra su cuenta. */
  actorHandle: text('actor_handle').notNull(),
  action: text('action').notNull(),
  targetKind: text('target_kind').$type<'perfil' | 'historia'>().notNull(),
  target: text('target').notNull(),
  /** Cómo se llamaba lo afectado en ese momento: @handle o el título. */
  targetLabel: text('target_label').notNull(),
  detail: text('detail'),
  createdAt,
}, (t) => [index('admin_actions_created').on(t.createdAt)]).enableRLS();
