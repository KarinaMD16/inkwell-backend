import { PGlite } from '@electric-sql/pglite';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { SignJWT } from 'jose';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { ENV, type Env } from '../src/config/env.js';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DB } from '../src/db/db.module.js';
import { configureBody } from '../src/http.js';
import { originChecker } from '../src/common/origins.js';
import * as schema from '../src/db/schema.js';
import { S3Storage, STORAGE, type FileStorage } from '../src/storage/storage.js';
import { ACCOUNT_ADMIN, type AccountAdmin } from '../src/auth/auth-admin.js';
import { AUTH_DIRECTORY, type AuthDirectory } from '../src/auth/auth-directory.js';
import sharp from 'sharp';
import { strToU8, zipSync } from 'fflate';

// Las pruebas usan un Postgres en memoria (PGlite) con las mismas migraciones,
// y tokens firmados como los de un proyecto Supabase con secreto HS256.
const SECRET = 'secreto-de-prueba-con-suficiente-longitud';
const env: Env = {
  PORT: 0, DATABASE_URL: 'postgres://sin-usar', SUPABASE_URL: 'https://prueba.supabase.co',
  SUPABASE_JWT_SECRET: SECRET, CORS_ORIGINS: 'http://localhost:3000', STORAGE_REGION: 'auto',
  AUTH_COOKIE: 'ink_at', TRUST_PROXY: 0, RATE_LIMIT_PER_MINUTE: 300, ADMIN_EMAILS: 'admin@example.com', ALLOW_LAN_ORIGINS: false,
};

/** Almacenamiento en memoria: guarda lo subido para poder revisarlo. */
class MemoryStorage implements FileStorage {
  readonly files = new Map<string, Buffer>();
  async put(key: string, body: Buffer) {
    this.files.set(key, body);
    return `https://archivos.prueba/${key}`;
  }
  async removeByUrl(url: string) {
    this.files.delete(url.replace('https://archivos.prueba/', ''));
  }
  async removePrefix(prefix: string) {
    for (const key of this.files.keys()) if (key.startsWith(prefix)) this.files.delete(key);
  }
  keyOf(url: string) {
    return url.startsWith('https://archivos.prueba/') ? url.replace('https://archivos.prueba/', '') : null;
  }
}
const files = new MemoryStorage();
/** Cuentas de Supabase borradas en las pruebas. */
const deletedAccounts: string[] = [];
const accountAdmin: AccountAdmin = { deleteUser: async (id) => { deletedAccounts.push(id); directory.emails.delete(id); } };
/** En las pruebas toda cuenta existe hasta que se borra. */
const accountExists = async (id: string) => !deletedAccounts.includes(id);

/** Correos de las cuentas, como los tendría auth.users (el Postgres de prueba no tiene ese esquema). */
class MemoryDirectory implements AuthDirectory {
  readonly emails = new Map<string, string>();
  async lookup(ids: string[]) {
    return new Map(ids.filter((id) => this.emails.has(id)).map((id) => [id, { email: this.emails.get(id)!, lastSignInAt: null }]));
  }
  async findByEmail(text: string) {
    return [...this.emails].filter(([, email]) => email.includes(text.toLowerCase())).map(([id]) => id);
  }
  exists(id: string) {
    return accountExists(id);
  }
}
const directory = new MemoryDirectory();
const ANA = '11111111-1111-4111-8111-111111111111';
const BETO = '22222222-2222-4222-8222-222222222222';

const CARLA = '33333333-3333-4333-8333-333333333333';
const DANI = '44444444-4444-4444-8444-444444444444';

/** Como un token de Supabase: `meta` es el user_metadata (lo que se escribió al registrarse). */
function token(sub: string, email: string, opts: { issuer?: string; secret?: string; meta?: Record<string, unknown>; anonymous?: boolean; authAgo?: number } = {}) {
  // `amr`: cuándo se identificó de verdad (por defecto, ahora).
  const amr = [{ method: 'password', timestamp: Math.floor(Date.now() / 1000) - (opts.authAgo ?? 0) }];
  return new SignJWT({ email, role: 'authenticated', amr, user_metadata: { email_verified: true, ...opts.meta }, is_anonymous: opts.anonymous ?? false })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setIssuer(opts.issuer ?? 'https://prueba.supabase.co/auth/v1')
    .setAudience('authenticated')
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(opts.secret ?? SECRET));
}

describe('Inkwell API', () => {
  let app: INestApplication<App>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let ana: string;
  let beto: string;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    db = drizzle(new PGlite(), { schema });
    await migrate(db, { migrationsFolder: './drizzle' });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ENV).useValue(env)
      .overrideProvider(DB).useValue(db)
      .overrideProvider(STORAGE).useValue(files)
      .overrideProvider(ACCOUNT_ADMIN).useValue(accountAdmin)
      .overrideProvider(AUTH_DIRECTORY).useValue(directory)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureBody(app as unknown as NestExpressApplication);
    await app.init();
    // Ana se registró con correo y eligió su nombre; su fecha de nacimiento la completa después.
    ana = await token(ANA, 'ana.lee@example.com', { meta: { handle: 'ana.lee' } });
    beto = await token(BETO, 'beto@example.com');
  });
  afterAll(async () => {
    await app.close();
  });

  it('acepta la red local solo con ALLOW_LAN_ORIGINS (para probar en el teléfono)', () => {
    const closed = originChecker(env);
    expect(closed('http://localhost:3000')).toBe(true);
    expect(closed('http://192.168.1.20:3000')).toBe(false);
    const lan = originChecker({ ...env, ALLOW_LAN_ORIGINS: true });
    for (const ok of ['http://192.168.1.20:3000', 'http://10.0.0.5:3000', 'http://172.20.1.2:3000']) expect(lan(ok)).toBe(true);
    for (const no of ['https://192.168.1.20:3000', 'http://8.8.8.8:3000', 'http://172.32.0.1:3000', 'http://192.168.1.20.evil.com', 'http://evil.com', undefined]) expect(lan(no)).toBe(false);
  });

  it('responde el estado y llega a la base', async () => {
    await http().get('/health').expect(200).expect({ ok: true, db: true });
  });

  it('rechaza sin sesión, con firma ajena o con otro emisor', async () => {
    await http().get('/me').expect(401);
    await http().get('/me').set('Authorization', 'Bearer no-es-un-token').expect(401);
    const forged = await token(ANA, 'ana.lee@example.com', { secret: 'otro-secreto-distinto-al-del-proyecto' });
    await http().get('/me').set('Authorization', `Bearer ${forged}`).expect(401);
    const foreign = await token(ANA, 'ana.lee@example.com', { issuer: 'https://otro.supabase.co/auth/v1' });
    await http().get('/me').set('Authorization', `Bearer ${foreign}`).expect(401);
  });

  it('crea el perfil la primera vez y permite editarlo', async () => {
    const first = await http().get('/me').set('Authorization', `Bearer ${ana}`).expect(200);
    expect(first.body).toMatchObject({ id: ANA, handle: 'ana.lee' });
    const again = await http().get('/me').set('Authorization', `Bearer ${ana}`).expect(200);
    expect(again.body.handle).toBe('ana.lee');
    const edited = await http().patch('/me').set('Authorization', `Bearer ${ana}`).send({ name: 'Ana', bio: 'Leo de noche.' }).expect(200);
    expect(edited.body).toMatchObject({ name: 'Ana', bio: 'Leo de noche.' });
    await http().patch('/me').set('Authorization', `Bearer ${ana}`).send({ handle: 'Con Espacios' }).expect(400);
  });

  it('guarda qué versión de los términos aceptó cada cuenta y cuándo', async () => {
    const VERSION = '2026-12-02';
    // Registro con correo: la versión viaja en los metadatos de la cuenta.
    const conCorreo = await token('15151515-1515-4151-8151-151515151515', 'acepta@example.com', { meta: { handle: 'acepta.correo', birthdate: '2000-01-01', terms: VERSION } });
    const creado = (await http().get('/me').set('Authorization', `Bearer ${conCorreo}`).expect(200)).body;
    expect(creado).toMatchObject({ termsVersion: VERSION, termsAcceptedAt: expect.any(String) });
    // Con Google no hay formulario: se acepta en la bienvenida.
    const google = await token('16161616-1616-4161-8161-161616161616', 'google@example.com');
    const auth = { Authorization: `Bearer ${google}` };
    expect((await http().get('/me').set(auth).expect(200)).body).toMatchObject({ termsVersion: null, termsAcceptedAt: null });
    const viejo = await http().patch('/me').set(auth).send({ acceptTerms: '2020-01-01' }).expect(400);
    expect(viejo.body.errors[0].campo).toBe('acceptTerms');
    const aceptado = (await http().patch('/me').set(auth).send({ acceptTerms: VERSION }).expect(200)).body;
    expect(aceptado).toMatchObject({ termsVersion: VERSION, termsAcceptedAt: expect.any(String) });
    // Aceptar otra vez la misma versión no cambia la fecha.
    const otraVez = (await http().patch('/me').set(auth).send({ acceptTerms: VERSION }).expect(200)).body;
    expect(otraVez.termsAcceptedAt).toBe(aceptado.termsAcceptedAt);
    expect((await http().get('/me/export').set(auth).expect(200)).body.perfil.terminos).toEqual({ version: VERSION, aceptados: aceptado.termsAcceptedAt });
  });

  it('no deja tomar un nombre de usuario ajeno', async () => {
    await http().get('/me').set('Authorization', `Bearer ${beto}`).expect(200);
    await http().patch('/me').set('Authorization', `Bearer ${beto}`).send({ handle: 'ana.lee' }).expect(409);
  });

  it('crea historias y capítulos, y solo muestra lo publicado', async () => {
    await http().post('/stories').send({ title: 'Sin sesión', genre: 'Drama' }).expect(401);
    await http().post('/stories').set('Authorization', `Bearer ${ana}`).send({ title: '' }).expect(400);

    const created = await http().post('/stories').set('Authorization', `Bearer ${ana}`)
      .send({ title: 'Órbita baja', genre: 'Ciencia ficción', tropes: ['Espacio'], published: true }).expect(201);
    expect(created.body.slug).toBe('orbita-baja');
    const twin = await http().post('/stories').set('Authorization', `Bearer ${ana}`).send({ title: 'Órbita baja', genre: 'Drama', published: true }).expect(201);
    expect(twin.body.slug).toBe('orbita-baja-2');
    await http().post('/stories/orbita-baja-2/chapters').set('Authorization', `Bearer ${ana}`).send({ title: 'Uno', publish: true }).expect(201);
    await http().post('/stories').set('Authorization', `Bearer ${ana}`).send({ title: 'Borrador secreto', genre: 'Drama' }).expect(201);

    await http().post('/stories/orbita-baja/chapters').set('Authorization', `Bearer ${beto}`).send({ title: 'Intruso' }).expect(404);
    const ch1 = await http().post('/stories/orbita-baja/chapters').set('Authorization', `Bearer ${ana}`)
      .send({ title: 'Despegue', publish: true, content: [{ type: 'p', text: 'Tres, dos, uno.' }] }).expect(201);
    expect(ch1.body.n).toBe(1);
    await http().post('/stories/orbita-baja/chapters').set('Authorization', `Bearer ${ana}`).send({ title: 'Borrador' }).expect(201);
    await http().post('/stories/orbita-baja/chapters').set('Authorization', `Bearer ${ana}`)
      .send({ title: 'Roto', content: [{ type: 'desconocido' }] }).expect(400);

    const list = await http().get('/stories').expect(200);
    expect(list.body.items.map((s: { slug: string }) => s.slug).sort()).toEqual(['orbita-baja', 'orbita-baja-2']);
    const one = await http().get('/stories/orbita-baja').expect(200);
    expect(one.body).toMatchObject({ author: 'ana.lee', chapters: 1, votes: 0, tropes: ['Espacio'] });
    await http().get('/stories/borrador-secreto').expect(404);

    const chaps = await http().get('/stories/orbita-baja/chapters').expect(200);
    expect(chaps.body).toHaveLength(1);
    const read = await http().get('/stories/orbita-baja/chapters/1').expect(200);
    expect(read.body.content[0].text).toBe('Tres, dos, uno.');
    await http().get('/stories/orbita-baja/chapters/2').expect(404);
  });

  it('filtra y busca', async () => {
    const byGenre = await http().get('/stories').query({ genre: 'Drama' }).expect(200);
    expect(byGenre.body.items).toHaveLength(1);
    const byText = await http().get('/stories').query({ q: 'órbita' }).expect(200);
    expect(byText.body.items).toHaveLength(2);
    await http().get('/stories').query({ limit: 500 }).expect(400);
  });

  it('vota una sola vez por persona y permite quitar el voto', async () => {
    const path = '/stories/orbita-baja/chapters/1/vote';
    await http().put(path).expect(401);
    await http().put(path).set('Authorization', `Bearer ${beto}`).expect(200).expect({ voted: true, votes: 1 });
    await http().put(path).set('Authorization', `Bearer ${beto}`).expect(200).expect({ voted: true, votes: 1 });
    await http().put(path).set('Authorization', `Bearer ${ana}`).expect(200).expect({ voted: true, votes: 2 });
    expect((await http().get('/stories/orbita-baja')).body.votes).toBe(2);
    const top = await http().get('/stories').query({ sort: 'votos' }).expect(200);
    expect(top.body.items[0]).toMatchObject({ slug: 'orbita-baja', votes: 2 });
    for (const sort of ['recientes', 'lecturas']) await http().get('/stories').query({ sort }).expect(200);
    await http().delete(path).set('Authorization', `Bearer ${beto}`).expect(200).expect({ voted: false, votes: 1 });
  });

  it('guarda en la repisa, actualiza el progreso y quita', async () => {
    await http().put('/me/library/no-existe').set('Authorization', `Bearer ${beto}`).send({}).expect(404);
    await http().put('/me/library/orbita-baja').set('Authorization', `Bearer ${beto}`).send({}).expect(200);
    await http().put('/me/library/orbita-baja').set('Authorization', `Bearer ${beto}`).send({ chapter: 1 }).expect(200);
    const shelf = await http().get('/me/library').set('Authorization', `Bearer ${beto}`).expect(200);
    expect(shelf.body).toHaveLength(1);
    expect(shelf.body[0]).toMatchObject({ slug: 'orbita-baja', chapter: 1, author: 'ana.lee' });
    expect((await http().get('/me/library').set('Authorization', `Bearer ${ana}`)).body).toHaveLength(0);
    await http().delete('/me/library/orbita-baja').set('Authorization', `Bearer ${beto}`).expect(204);
    expect((await http().get('/me/library').set('Authorization', `Bearer ${beto}`)).body).toHaveLength(0);
  });

  it('muestra perfiles públicos y las historias propias, y publica la historia con su primer capítulo', async () => {
    const pub = await http().get('/profiles/ana.lee').expect(200);
    expect(pub.body).toMatchObject({ handle: 'ana.lee', name: 'Ana', bio: 'Leo de noche.' });
    await http().get('/profiles/nadie').expect(404);

    await http().get('/me/stories').expect(401);
    const mine = await http().get('/me/stories').set('Authorization', `Bearer ${ana}`).expect(200);
    expect(mine.body).toHaveLength(3);
    expect(mine.body.find((s: { slug: string }) => s.slug === 'borrador-secreto')).toMatchObject({ published: false, chapters: 0, totalChapters: 0 });
    expect(mine.body.find((s: { slug: string }) => s.slug === 'orbita-baja')).toMatchObject({ published: true, chapters: 1, totalChapters: 2 });
    expect((await http().get('/me/stories').set('Authorization', `Bearer ${beto}`)).body).toHaveLength(0);

    await http().post('/stories/borrador-secreto/chapters').set('Authorization', `Bearer ${ana}`).send({ title: 'Aún en borrador' }).expect(201);
    await http().get('/stories/borrador-secreto').expect(404);
    await http().post('/stories/borrador-secreto/chapters').set('Authorization', `Bearer ${ana}`).send({ title: 'Sale a la luz', publish: true }).expect(201);
    await http().get('/stories/borrador-secreto').expect(200);
  });

  describe('gestión de historias', () => {
    const auth = () => ({ Authorization: `Bearer ${ana}` });
    const other = () => ({ Authorization: `Bearer ${beto}` });
    const slugs = (body: { items: { slug: string }[] }) => body.items.map((s) => s.slug);
    let draftId: string;

    it('una historia publicada sin capítulos todavía no se ve', async () => {
      await http().post('/stories').set(auth()).send({ title: 'Vacía', genre: 'Humor', published: true }).expect(201);
      await http().get('/stories/vacia').expect(404);
      expect(slugs((await http().get('/stories')).body)).not.toContain('vacia');
    });

    it('una historia ajena responde igual que una que no existe (no confirma que existe)', async () => {
      const ajena = await http().get('/me/stories/vacia').set(other()).expect(404);
      const nada = await http().get('/me/stories/no-existe-nunca').set(other()).expect(404);
      expect(ajena.body.message).toBe(nada.body.message);
    });

    it('crear historia y capítulo con la misma clave no duplica, aunque lleguen a la vez', async () => {
      const body = { title: 'Doble clic', genre: 'Humor', requestId: randomUUID() };
      const twice = await Promise.all([1, 2].map(() => http().post('/stories').set(auth()).send(body).expect(201)));
      expect(twice.map((r) => r.body.slug)).toEqual(['doble-clic', 'doble-clic']);
      expect((await http().post('/stories').set(auth()).send(body).expect(201)).body.slug).toBe('doble-clic');
      // Otra clave es otro intento, y la clave de cada persona es solo suya.
      expect((await http().post('/stories').set(auth()).send({ ...body, requestId: randomUUID() }).expect(201)).body.slug).toBe('doble-clic-2');
      expect((await http().post('/stories').set(other()).send(body).expect(201)).body.slug).toBe('doble-clic-3');
      await http().post('/stories').set(auth()).send({ ...body, requestId: 'no-es-una-clave' }).expect(400);

      const url = '/stories/doble-clic/chapters';
      const key = randomUUID();
      const thrice = await Promise.all([1, 2, 3].map(() => http().post(url).set(auth()).send({ requestId: key }).expect(201)));
      expect(new Set(thrice.map((r) => r.body.id)).size).toBe(1);
      expect((await http().post(url).set(auth()).send({ requestId: randomUUID() }).expect(201)).body.n).toBe(2);
      // Sin clave, dos a la vez tampoco chocan: cada uno toma su número.
      await Promise.all([1, 2].map(() => http().post(url).set(auth()).send({}).expect(201)));
      const list = (await http().get('/me/stories/doble-clic').set(auth())).body.chapterList as { n: number }[];
      expect(list.map((c) => c.n)).toEqual([1, 2, 3, 4]);
    });

    it('crea con etiquetas por categoría y pide fandom a los fanfics', async () => {
      const bad = await http().post('/stories').set(auth()).send({ title: 'Sin fandom', genre: 'Romance', kind: 'Fanfic' }).expect(400);
      expect(bad.body.errors[0].campo).toBe('fandom');
      await http().post('/stories').set(auth()).send({ title: 'Género inventado', genre: 'Cosas' }).expect(400);
      await http().post('/stories').set(auth()).send({
        title: 'El coro', genre: 'Romance', subgenres: ['Drama', 'Romance'], kind: 'Fanfic', fandom: 'Música',
        relation: 'Irene / Dani', characters: ['Irene', 'Dani'], tropes: ['Slow burn', 'slow burn', 'Enemies to lovers'],
        warnings: ['Lenguaje fuerte'], tags: ['Orquesta'],
      }).expect(201);
      const view = await http().get('/me/stories/el-coro').set(auth()).expect(200);
      expect(view.body).toMatchObject({
        kind: 'Fanfic', fandom: 'Música', genre: 'Romance', subgenres: ['Drama'], tropes: ['Slow burn', 'Enemies to lovers'],
        characters: ['Irene', 'Dani'], tags: ['Orquesta'], published: false, chapterList: [], license: 'Todos los derechos reservados',
      });
      await http().get('/me/stories/el-coro').expect(401);
      await http().get('/me/stories/el-coro').set(other()).expect(404);
    });

    it('edita los detalles, unifica la forma de escribir una etiqueta y rechaza campos ajenos', async () => {
      await http().patch('/me/stories/el-coro').set(other()).send({ title: 'Robada' }).expect(404);
      await http().patch('/me/stories/el-coro').set(auth()).send({ slug: 'otro' }).expect(400);
      await http().patch('/me/stories/el-coro').set(auth()).send({ kind: 'Fanfic', fandom: '' }).expect(400);
      // Otra historia de Beto escribe la misma etiqueta de otra forma: queda con el nombre que ya existía.
      await http().post('/stories').set(other()).send({ title: 'Segunda', genre: 'Drama', tropes: ['SLOW  BURN'] }).expect(201);
      expect((await http().get('/me/stories/segunda').set(other())).body.tropes).toEqual(['Slow burn']);

      const edited = await http().patch('/me/stories/el-coro').set(auth())
        .send({ title: 'Lo que dijo el coro', status: 'En pausa', rating: '+13', kind: 'Original', tropes: ['Slow burn'], license: 'CC BY-NC' }).expect(200);
      // Al dejar de ser fanfic pierde el fandom; lo que no se mandó sigue igual.
      expect(edited.body).toMatchObject({
        slug: 'el-coro', title: 'Lo que dijo el coro', status: 'En pausa', rating: '+13', kind: 'Original', fandom: 'Original',
        tropes: ['Slow burn'], characters: ['Irene', 'Dani'], license: 'CC BY-NC',
      });
    });

    it('guarda borradores, los edita y no los muestra a nadie más', async () => {
      const draft = await http().post('/stories/el-coro/chapters').set(auth()).send({ title: '', content: [{ type: 'p', text: 'Uno dos tres' }] }).expect(201);
      expect(draft.body).toMatchObject({ n: 1, title: 'Sin título', state: 'borrador', words: 3 });
      draftId = draft.body.id;
      const saved = await http().patch(`/me/stories/el-coro/chapters/${draftId}`).set(auth())
        .send({ title: 'Ensayo', titleStyle: { face: 'maquina', ornament: 'moon' }, content: [{ type: 'p', text: 'Uno dos tres cuatro', align: 'center', marks: [[0, 3, 'b'], [4, 7, 'i']] }, { type: 'chat', title: 'Chat', messages: [{ who: 'Lau', text: 'hola a todos' }] }] })
        .expect(200);
      expect(saved.body).toMatchObject({ title: 'Ensayo', words: 7, state: 'borrador' });
      const full = await http().get(`/me/stories/el-coro/chapters/${draftId}`).set(auth()).expect(200);
      expect(full.body).toMatchObject({ titleStyle: { face: 'maquina', ornament: 'moon' } });
      expect(full.body.content).toHaveLength(2);
      expect(full.body.content[0]).toMatchObject({ align: 'center', marks: [[0, 3, 'b'], [4, 7, 'i']] });
      await http().patch(`/me/stories/el-coro/chapters/${draftId}`).set(auth()).send({ content: [{ type: 'p', text: 'x', marks: [[0, 1, 'tachado']] }] }).expect(400);
      await http().get(`/me/stories/el-coro/chapters/${draftId}`).set(other()).expect(404);
      await http().patch(`/me/stories/el-coro/chapters/${draftId}`).set(other()).send({ title: 'x' }).expect(404);
      await http().patch(`/me/stories/el-coro/chapters/${draftId}`).set(auth()).send({ publishedAt: '2020-01-01' }).expect(400);
      await http().get('/me/stories/el-coro/chapters/no-es-un-id').set(auth()).expect(400);
      await http().get('/stories/el-coro').expect(404);
    });

    it('guarda el texto tal cual: símbolos, emojis, formato y capítulos largos', async () => {
      const ch = await http().post('/stories/el-coro/chapters').set(auth()).send({ title: 'Fidelidad' }).expect(201);
      const url = `/me/stories/el-coro/chapters/${ch.body.id}`;
      const tricky = '«¿Qué?» — dijo… 😊👩🏽‍💻 ñ á é ü ¡€£©™ “comillas” ‘simples’  dos espacios\tun tab\nsalto';
      const content = [
        { type: 'p', text: tricky, align: 'justify', marks: [[0, 7, 'i'], [8, 12, 'b'], [8, 12, 'u'], [16, 20, 'i']] },
        { type: 'p', text: '', align: 'center' },
        { type: 'chat', title: 'Grupo', messages: [{ who: 'Lau', text: 'a: b', me: true }, { who: '', text: 'sin nombre: con dos puntos' }] },
        { type: 'ficha', name: 'Irene', tags: ['Libra', '17'], text: 'Faceclaim: alguien' },
      ];
      await http().patch(url).set(auth()).send({ content }).expect(200);
      expect((await http().get(url).set(auth())).body.content).toMatchObject(content);
      // Lo que la base no acepta (carácter nulo, media emoji) se cambia por algo del mismo largo: el formato no se corre.
      await http().patch(url).set(auth()).send({ content: [{ type: 'p', text: 'a\u0000b\ud83dc', marks: [[2, 3, 'b']] }] }).expect(200);
      expect((await http().get(url).set(auth())).body.content[0]).toEqual({ id: expect.any(String), type: 'p', text: 'a b\ufffdc', marks: [[2, 3, 'b']] });
      // Un capítulo largo (unas 60.000 palabras, más de 100 KB) se guarda entero.
      const long = Array.from({ length: 3000 }, (_, i) => ({ type: 'p', text: `Párrafo ${i}: ${'palabra '.repeat(20)}`, marks: [[0, 8, 'i']] }));
      await http().patch(url).set(auth()).send({ content: long }).expect(200);
      expect((await http().get(url).set(auth())).body.content).toHaveLength(3000);
      await http().delete(url).set(auth()).expect(204);
    });

    it('cada párrafo tiene un id estable, único y que sobrevive al guardar y restaurar', async () => {
      const ch = await http().post('/stories/el-coro/chapters').set(auth())
        .send({ title: 'Ids', content: [{ type: 'p', text: 'uno' }, { type: 'chat', title: 'Chat', messages: [{ who: 'Lau', text: 'hola' }] }] }).expect(201);
      const url = `/me/stories/el-coro/chapters/${ch.body.id}`;
      // Sin id, la API le da uno a cada bloque (párrafos y plantillas).
      const first = (await http().get(url).set(auth())).body.content as { id: string; text?: string }[];
      expect(first.every((b) => /^[A-Za-z0-9_-]+$/.test(b.id))).toBe(true);
      expect(new Set(first.map((b) => b.id)).size).toBe(2);
      // El id que manda el editor se respeta; uno repetido (al partir un párrafo) se cambia en el segundo.
      const [a, b] = first.map((x) => x.id);
      await http().patch(url).set(auth()).send({ content: [{ id: a, type: 'p', text: 'uno' }, { id: a, type: 'p', text: 'mitad' }, { id: b, type: 'p', text: 'dos' }] }).expect(200);
      const second = (await http().get(url).set(auth())).body.content as { id: string }[];
      expect(second[0].id).toBe(a);
      expect(second[1].id).not.toBe(a);
      expect(second[2].id).toBe(b);
      // Un id con caracteres raros o enorme no pasa.
      await http().patch(url).set(auth()).send({ content: [{ id: '<script>', type: 'p', text: 'x' }] }).expect(400);
      await http().patch(url).set(auth()).send({ content: [{ id: 'x'.repeat(40), type: 'p', text: 'x' }] }).expect(400);
      // Una copia vieja sin ids: al restaurarla, los párrafos iguales recuperan el id que tenían.
      const [version] = await db.insert(schema.chapterVersions)
        .values({ chapterId: ch.body.id, revision: 1, title: 'Ids', content: [{ type: 'p', text: 'uno' }, { type: 'p', text: 'nuevo' }], words: 2, reason: 'sesion' })
        .returning();
      const restored = (await http().post(`${url}/versions/${version.id}/restore`).set(auth()).expect(200)).body.content as { id: string }[];
      expect(restored[0].id).toBe(a);
      expect(restored[1].id).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(restored[1].id).not.toBe(a);
      await http().delete(url).set(auth()).expect(204);
    });

    it('no pisa lo guardado desde otro lado (revisión) y guarda historial', async () => {
      const ch = await http().post('/stories/el-coro/chapters').set(auth()).send({ title: 'Versiones', content: [{ type: 'p', text: 'uno' }] }).expect(201);
      const url = `/me/stories/el-coro/chapters/${ch.body.id}`;
      const start = (await http().get(url).set(auth())).body.revision;
      const a = await http().patch(url).set(auth()).send({ revision: start, content: [{ type: 'p', text: 'uno dos' }] }).expect(200);
      expect(a.body.revision).toBe(start + 1);
      // Otra pestaña guarda con la revisión vieja: no se pisa nada.
      const clash = await http().patch(url).set(auth()).send({ revision: start, content: [{ type: 'p', text: 'otra pestaña' }] }).expect(409);
      expect(clash.body.revision).toBe(start + 1);
      expect((await http().get(url).set(auth())).body.content[0].text).toBe('uno dos');
      // Guardar sin pisar a la otra pestaña: "quedarme con la mía" guarda copia de lo que reemplaza.
      await http().patch(url).set(auth()).send({ revision: start + 1, keepVersion: true, content: [{ type: 'p', text: 'la mía' }] }).expect(200);
      let list = (await http().get(`${url}/versions`).set(auth()).expect(200)).body;
      expect(list).toMatchObject([{ reason: 'conflicto', revision: start + 1 }]);

      // Sesión nueva (30 minutos sin guardar): se copia cómo estaba antes de empezar.
      await db.update(schema.chapters).set({ updatedAt: new Date(Date.now() - 31 * 60_000) }).where(eq(schema.chapters.id, ch.body.id));
      await http().patch(url).set(auth()).send({ content: [{ type: 'p', text: 'sesión nueva' }] }).expect(200);
      await http().patch(url).set(auth()).send({ content: [{ type: 'p', text: 'sesión nueva, sigo' }] }).expect(200);
      list = (await http().get(`${url}/versions`).set(auth())).body;
      expect(list.map((v: { reason: string }) => v.reason)).toEqual(['sesion', 'conflicto']);

      // Un borrado grande guarda copia antes, aunque sea en la misma sesión.
      const big = Array.from({ length: 60 }, (_, i) => `p${i}`).join(' ');
      await http().patch(url).set(auth()).send({ content: [{ type: 'p', text: big }] }).expect(200);
      await http().patch(url).set(auth()).send({ content: [{ type: 'p', text: 'casi nada' }] }).expect(200);
      list = (await http().get(`${url}/versions`).set(auth())).body;
      expect(list[0]).toMatchObject({ reason: 'recorte', words: 60 });

      // Restaurar vuelve a esa copia y antes guarda cómo estaba.
      const restored = await http().post(`${url}/versions/${list[0].id}/restore`).set(auth()).expect(200);
      expect(restored.body.content[0].text).toBe(big);
      list = (await http().get(`${url}/versions`).set(auth())).body;
      expect(list[0]).toMatchObject({ reason: 'restaurar' });
      const one = await http().get(`${url}/versions/${list[0].id}`).set(auth()).expect(200);
      expect(one.body.content[0].text).toBe('casi nada');

      // Guardar aparte la propia (conflicto, eligiendo la otra) no cambia el capítulo.
      await http().post(`${url}/versions`).set(auth()).send({ title: 'Mía', content: [{ type: 'p', text: 'copia aparte' }] }).expect(201);
      expect((await http().get(url).set(auth())).body.content[0].text).toBe(big);

      // Nadie más ve ni restaura el historial.
      await http().get(`${url}/versions`).set(other()).expect(404);
      await http().post(`${url}/versions/${list[0].id}/restore`).set(other()).expect(404);

      // Tope: nunca más de 10 por capítulo.
      for (let i = 0; i < 12; i++) await http().post(`${url}/versions`).set(auth()).send({ title: `c${i}`, content: [{ type: 'p', text: `c${i}` }] }).expect(201);
      expect((await http().get(`${url}/versions`).set(auth())).body).toHaveLength(10);
      await http().delete(url).set(auth()).expect(204);
    });

    it('publica, programa y vuelve a borrador; quien lee cuenta solo lo publicado', async () => {
      const second = await http().post('/stories/el-coro/chapters').set(auth()).send({ title: 'Segundo', content: [{ type: 'p', text: 'B' }] }).expect(201);
      const third = await http().post('/stories/el-coro/chapters').set(auth()).send({ title: 'Tercero', content: [{ type: 'p', text: 'C' }] }).expect(201);
      // Se publica el tercero: para el público es el capítulo 1, aunque haya dos borradores antes.
      const live = await http().post(`/me/stories/el-coro/chapters/${third.body.id}/publish`).set(auth()).send({}).expect(200);
      expect(live.body.state).toBe('publicado');
      expect((await http().get('/stories/el-coro').expect(200)).body.chapters).toBe(1);
      expect((await http().get('/stories/el-coro/chapters')).body).toMatchObject([{ n: 1, title: 'Tercero' }]);
      expect((await http().get('/stories/el-coro/chapters/1').expect(200)).body.title).toBe('Tercero');
      await http().get('/stories/el-coro/chapters/3').expect(404);

      await http().post(`/me/stories/el-coro/chapters/${second.body.id}/publish`).set(auth()).send({ at: '2020-01-01T00:00:00Z' }).expect(400);
      const later = new Date(Date.now() + 86_400_000).toISOString();
      const scheduled = await http().post(`/me/stories/el-coro/chapters/${second.body.id}/publish`).set(auth()).send({ at: later }).expect(200);
      expect(scheduled.body).toMatchObject({ state: 'programado', publishedAt: later });
      expect((await http().get('/stories/el-coro/chapters')).body).toHaveLength(1);

      const view = await http().get('/me/stories/el-coro').set(auth()).expect(200);
      expect(view.body.chapterList.map((c: { state: string }) => c.state)).toEqual(['borrador', 'programado', 'publicado']);
      expect(view.body).toMatchObject({ published: true, chapters: 1, totalChapters: 3 });

      const back = await http().post(`/me/stories/el-coro/chapters/${second.body.id}/unpublish`).set(auth()).expect(200);
      expect(back.body.state).toBe('borrador');
    });

    it('reordena y borra capítulos sin dejar huecos', async () => {
      const before = (await http().get('/me/stories/el-coro').set(auth())).body.chapterList as { id: string; title: string }[];
      const ids = before.map((c) => c.id);
      await http().put('/me/stories/el-coro/chapters/order').set(auth()).send({ ids: ids.slice(1) }).expect(400);
      await http().put('/me/stories/el-coro/chapters/order').set(other()).send({ ids }).expect(404);
      const moved = await http().put('/me/stories/el-coro/chapters/order').set(auth()).send({ ids: [ids[2], ids[0], ids[1]] }).expect(200);
      expect(moved.body.map((c: { n: number; title: string }) => `${c.n} ${c.title}`)).toEqual(['1 Tercero', '2 Ensayo', '3 Segundo']);
      await http().delete(`/me/stories/el-coro/chapters/${ids[0]}`).set(other()).expect(404);
      await http().delete(`/me/stories/el-coro/chapters/${ids[0]}`).set(auth()).expect(204);
      const after = (await http().get('/me/stories/el-coro').set(auth())).body.chapterList;
      expect(after.map((c: { n: number; title: string }) => `${c.n} ${c.title}`)).toEqual(['1 Tercero', '2 Segundo']);
    });

    it('importa un manuscrito: propone capítulos sin guardar y guarda por tandas sin duplicar', async () => {
      const epub = Buffer.from(zipSync({
        mimetype: strToU8('application/epub+zip'),
        'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>'),
        'content.opf': strToU8('<package><manifest><item id="a" href="a.xhtml"/></manifest><spine><itemref idref="a"/></spine></package>'),
        'a.xhtml': strToU8('<html><body><h1>Capítulo 1</h1><p>Uno <b>dos</b>.</p><h1>Capítulo 2</h1><p>Tres.</p><script>x()</script></body></html>'),
      }));
      const url = '/me/stories/el-coro/import';
      await http().post(`${url}/file`).set(other()).attach('file', epub, 'libro.epub').field('mode', 'manuscript').expect(404);
      await http().post(`${url}/file`).set(auth()).attach('file', Buffer.from('hola'), 'falso.docx').field('mode', 'manuscript').expect(422);
      const preview = await http().post(`${url}/file`).set(auth()).attach('file', epub, 'libro.epub').field('mode', 'manuscript').expect(201);
      expect(preview.body).toMatchObject({ source: 'epub', words: 3, detected: true });
      expect(preview.body.chapters.map((c: { title: string }) => c.title)).toEqual(['Capítulo 1', 'Capítulo 2']);
      // Leer no guarda nada.
      expect((await http().get('/me/stories/el-coro').set(auth())).body.totalChapters).toBe(2);

      const batch = { from: 3, chapters: preview.body.chapters.map((c: { title: string; content: unknown }) => ({ title: c.title, content: c.content })) };
      await http().post(`${url}/chapters`).set(other()).send(batch).expect(404);
      const saved = await http().post(`${url}/chapters`).set(auth()).send(batch).expect(201);
      expect(saved.body.map((c: { n: number; state: string }) => `${c.n} ${c.state}`)).toEqual(['3 borrador', '4 borrador']);
      // Reintentar la misma tanda (se cortó la conexión) no duplica: devuelve lo mismo.
      const again = await http().post(`${url}/chapters`).set(auth()).send(batch).expect(201);
      expect(again.body.map((c: { id: string }) => c.id)).toEqual(saved.body.map((c: { id: string }) => c.id));
      // Si el índice cambió mientras tanto, no se pisa nada.
      await http().post(`${url}/chapters`).set(auth()).send({ from: 3, chapters: [{ title: 'Otro', content: [] }] }).expect(409);
      const list = (await http().get('/me/stories/el-coro').set(auth())).body.chapterList;
      expect(list.map((c: { title: string }) => c.title)).toEqual(['Tercero', 'Segundo', 'Capítulo 1', 'Capítulo 2']);
      for (const c of saved.body) await http().delete(`/me/stories/el-coro/chapters/${c.id}`).set(auth()).expect(204);
    });

    it('guarda el tema y el estilo de los chats, por bloque y por historia', async () => {
      const chat = { type: 'chat', title: 'Las del 4B', theme: 'brillo', group: true, messages: [{ who: 'Lau', text: 'hola' }, { who: '', text: 'qué tal', me: true }] };
      const made = await http().post('/stories/el-coro/chapters').set(auth()).send({ title: 'Chat', content: [chat] }).expect(201);
      const full = await http().get(`/me/stories/el-coro/chapters/${made.body.id}`).set(auth()).expect(200);
      expect(full.body.content[0]).toMatchObject(chat);
      await http().post('/stories/el-coro/chapters').set(auth()).send({ title: 'Mal', content: [{ ...chat, theme: 'neon-falso' }] }).expect(400);

      expect((await http().get('/me/stories/el-coro').set(auth())).body.chatStyle).toBeNull();
      await http().patch('/me/stories/el-coro').set(auth()).send({ chatStyle: { theme: 'nada', group: true } }).expect(400);
      const saved = await http().patch('/me/stories/el-coro').set(auth()).send({ chatStyle: { theme: 'poster', group: false } }).expect(200);
      expect(saved.body.chatStyle).toEqual({ theme: 'poster', group: false });
      await http().delete(`/me/stories/el-coro/chapters/${made.body.id}`).set(auth()).expect(204);
    });

    it('posts de red social: de texto y con imagen, que tiene que ser de la historia', async () => {
      // Los posts de antes (solo usuario y texto) siguen valiendo.
      const old = { type: 'post', author: 'lau', text: 'hola' };
      const texto = { type: 'post', variant: 'texto', author: 'mina', name: 'Mina', date: 'hace 2 h', text: 'no puedo más', likes: 120, comments: [{ who: 'lau', text: 'jaja' }] };
      const art = await sharp({ create: { width: 1600, height: 900, channels: 3, background: '#2EC4B6' } }).jpeg().toBuffer();
      await http().post('/me/stories/el-coro/images').set(other()).attach('file', art, 'foto.jpg').expect(404);
      await http().post('/me/stories/el-coro/images').set(auth()).attach('file', Buffer.from('no soy imagen'), 'foto.jpg').expect(400);
      const up = await http().post('/me/stories/el-coro/images').set(auth()).attach('file', art, 'foto.jpg').expect(201);
      expect(await sharp(files.files.get(up.body.url.replace('https://archivos.prueba/', ''))!).metadata()).toMatchObject({ format: 'webp', width: 1080, height: 1080 });
      const imagen = { type: 'post', variant: 'imagen', author: 'lau', name: 'Lau', date: '14 de febrero', text: 'atardecer', image: up.body.url, alt: 'El sol sobre el mar', likedBy: ['mina', 'cris'], likes: 3, comments: [{ who: 'mina', text: 'qué foto' }] };
      const made = await http().post('/stories/el-coro/chapters').set(auth()).send({ title: 'Posts', content: [old, texto, imagen] }).expect(201);
      expect(made.body.words).toBe(1 + 3 + 1 + 1 + 2);
      const full = await http().get(`/me/stories/el-coro/chapters/${made.body.id}`).set(auth()).expect(200);
      expect(full.body.content).toMatchObject([old, texto, imagen]);

      // Una imagen de otro sitio o de otra historia no se acepta, ni al crear ni al guardar.
      const chapterUrl = `/me/stories/el-coro/chapters/${made.body.id}`;
      for (const image of ['https://otro.example/rastreo.png', 'https://archivos.prueba/posts/otra-historia/x.webp', 'https://archivos.prueba/covers/x.webp']) {
        await http().post('/stories/el-coro/chapters').set(auth()).send({ title: 'Mal', content: [{ ...imagen, image }] }).expect(400);
        await http().patch(chapterUrl).set(auth()).send({ content: [{ ...imagen, image }] }).expect(400);
      }
      await http().post('/stories/el-coro/chapters').set(auth()).send({ title: 'Mal', content: [{ ...texto, variant: 'video' }] }).expect(400);
      await http().post('/stories/el-coro/chapters').set(auth()).send({ title: 'Mal', content: [{ ...texto, likes: -1 }] }).expect(400);
      await http().delete(chapterUrl).set(auth()).expect(204);
      expect(files.files.size).toBe(1);
      files.files.clear();
    });

    it('busca sin tildes y por prefijo, e incluye y excluye etiquetas', async () => {
      expect(slugs((await http().get('/stories').query({ q: 'DIJO cor' })).body)).toEqual(['el-coro']);
      expect(slugs((await http().get('/stories').query({ q: 'slow' })).body)).toEqual(['el-coro']);
      expect(slugs((await http().get('/stories').query({ tags: 'slow-burn' })).body)).toEqual(['el-coro']);
      expect(slugs((await http().get('/stories').query({ tags: 'Slow burn,Irene' })).body)).toEqual(['el-coro']);
      expect(slugs((await http().get('/stories').query({ tags: 'slow-burn,espacio' })).body)).toEqual([]);
      expect(slugs((await http().get('/stories').query({ exclude: 'slow-burn' })).body)).not.toContain('el-coro');
      expect(slugs((await http().get('/stories').query({ genre: 'Drama', exclude: 'espacio' })).body)).toContain('el-coro');
      expect(slugs((await http().get('/stories').query({ status: 'En pausa', rating: '+13', kind: 'Original' })).body)).toEqual(['el-coro']);
    });

    it('autocompleta solo etiquetas de historias visibles', async () => {
      const found = await http().get('/tags').query({ q: 'bur' }).expect(200);
      // "Segunda", de Beto, también la usa, pero sigue en borrador: no cuenta.
      expect(found.body).toEqual([{ kind: 'tropo', name: 'Slow burn', slug: 'slow-burn', uses: 1 }]);
      expect((await http().get('/tags').query({ q: 'iren', kind: 'tropo' })).body).toEqual([]);
      expect((await http().get('/tags').query({ q: 'iren', kind: 'personaje' })).body).toHaveLength(1);
      expect((await http().get('/tags').query({ q: 'romance' })).body).toEqual([]);
      await http().get('/tags').query({ kind: 'genero' }).expect(400);
    });

    it('sube y quita la portada de la historia', async () => {
      const art = await sharp({ create: { width: 1000, height: 1000, channels: 3, background: '#B9A5F0' } }).jpeg().toBuffer();
      await http().put('/me/stories/el-coro/cover').set(other()).attach('file', art, 'tapa.jpg').expect(404);
      const res = await http().put('/me/stories/el-coro/cover').set(auth()).attach('file', art, 'tapa.jpg').expect(200);
      const meta = await sharp(files.files.get(res.body.cover.replace('https://archivos.prueba/', ''))!).metadata();
      expect(meta).toMatchObject({ format: 'webp', width: 800, height: 1200 });
      expect((await http().get('/stories/el-coro')).body.cover).toBe(res.body.cover);
      await http().delete('/me/stories/el-coro/cover').set(auth()).expect(200).expect({ cover: null });
      expect(files.files.size).toBe(0);
    });

    it('el lomo: estilo validado, imagen propia que se usa al subirla y vuelve al color al quitarla', async () => {
      await http().patch('/me/stories/el-coro').set(auth()).send({ spine: { source: 'portada', texture: 'tela', ornament: 'bandas' } }).expect(200);
      expect((await http().get('/stories/el-coro')).body.spine).toEqual({ source: 'portada', texture: 'tela', ornament: 'bandas' });
      await http().patch('/me/stories/el-coro').set(auth()).send({ spine: { source: 'color', texture: 'terciopelo', ornament: 'bandas' } }).expect(400);

      const art = await sharp({ create: { width: 300, height: 1200, channels: 3, background: '#4B3B8F' } }).png().toBuffer();
      await http().put('/me/stories/el-coro/spine').set(other()).attach('file', art, 'lomo.png').expect(404);
      const res = await http().put('/me/stories/el-coro/spine').set(auth()).attach('file', art, 'lomo.png').expect(200);
      expect(res.body.spine).toEqual({ source: 'imagen', texture: 'tela', ornament: 'bandas' });
      const meta = await sharp(files.files.get(res.body.spineImage.replace('https://archivos.prueba/', ''))!).metadata();
      expect(meta).toMatchObject({ format: 'webp', width: 200, height: 1000 });
      expect((await http().get('/stories/el-coro')).body.spineImage).toBe(res.body.spineImage);

      const off = await http().delete('/me/stories/el-coro/spine').set(auth()).expect(200);
      expect(off.body).toEqual({ spineImage: null, spine: { source: 'color', texture: 'tela', ornament: 'bandas' } });
      expect(files.files.size).toBe(0);
    });

    it('esconde la historia entera y la borra', async () => {
      await http().patch('/me/stories/el-coro').set(auth()).send({ published: false }).expect(200);
      await http().get('/stories/el-coro').expect(404);
      await http().get('/stories/el-coro/chapters/1').expect(404);
      expect((await http().get('/tags').query({ q: 'slow' })).body).toEqual([]);
      await http().patch('/me/stories/el-coro').set(auth()).send({ published: true }).expect(200);
      await http().get('/stories/el-coro').expect(200);

      await http().delete('/me/stories/el-coro').set(other()).expect(404);
      // Al borrar la historia se van también las imágenes de sus posts.
      const art = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#2EC4B6' } }).png().toBuffer();
      await http().post('/me/stories/el-coro/images').set(auth()).attach('file', art, 'foto.png').expect(201);
      expect([...files.files.keys()].some((k) => k.startsWith('posts/'))).toBe(true);
      await http().delete('/me/stories/el-coro').set(auth()).expect(204);
      expect([...files.files.keys()].some((k) => k.startsWith('posts/'))).toBe(false);
      await http().get('/me/stories/el-coro').set(auth()).expect(404);
      expect((await http().get('/tags').query({ q: 'slow' })).body).toEqual([]);
      await http().delete('/me/stories/vacia').set(auth()).expect(204);
      await http().delete('/me/stories/segunda').set(other()).expect(204);
    });
  });

  describe('cuentas', () => {
    it('crea el perfil con el nombre y la fecha que se eligieron al registrarse', async () => {
      const carla = await token(CARLA, 'carla@example.com', { meta: { handle: 'Carla.Escribe', birthdate: '2008-03-14' } });
      const me = await http().get('/me').set('Authorization', `Bearer ${carla}`).expect(200);
      expect(me.body).toMatchObject({ handle: 'carla.escribe', birthdate: '2008-03-14' });
    });

    it('nunca saca el nombre de usuario del correo, y no usa nombres reservados ni ocupados', async () => {
      const me = await http().get('/me').set('Authorization', `Bearer ${beto}`).expect(200);
      expect(me.body.handle).toMatch(/^lector\.\d{6}$/);
      const dani = await token(DANI, 'dani@example.com', { meta: { handle: 'soporte', birthdate: '2016-01-01' } });
      const d = await http().get('/me').set('Authorization', `Bearer ${dani}`).expect(200);
      expect(d.body.handle).toMatch(/^lector\.\d{6}$/);
      // Menor de 13: la fecha no se guarda y la cuenta tendrá que completarla.
      expect(d.body.birthdate).toBeNull();
    });

    it('crear el perfil es idempotente aunque lleguen varias peticiones a la vez', async () => {
      const id = '55555555-5555-4555-8555-555555555555';
      const t = await token(id, 'eli@example.com', { meta: { handle: 'eli', birthdate: '2000-01-01' } });
      const all = await Promise.all([1, 2, 3].map(() => http().get('/me').set('Authorization', `Bearer ${t}`)));
      expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(new Set(all.map((r) => r.body.handle))).toEqual(new Set(['eli']));
    });

    it('acepta la sesión en la cookie HttpOnly y frena peticiones de otros sitios (CSRF)', async () => {
      const jar = `otra=1; ink_at=${ana}`;
      const me = await http().get('/me').set('Cookie', jar).expect(200);
      expect(me.body.handle).toBe('ana.lee');
      // Cambiar datos con la cookie exige venir de un origen de Inkwell.
      await http().patch('/me').set('Cookie', jar).send({ bio: 'x' }).expect(403);
      await http().patch('/me').set('Cookie', jar).set('Origin', 'https://malicioso.example').send({ bio: 'x' }).expect(403);
      await http().patch('/me').set('Cookie', jar).set('Origin', 'http://localhost:3000').send({ bio: 'Leo de noche.' }).expect(200);
      // La app nativa manda la sesión en Authorization: ahí no hay cookie que robar y no aplica.
      await http().patch('/me').set('Authorization', `Bearer ${ana}`).send({ bio: 'Leo de noche.' }).expect(200);
      await http().get('/me').set('Cookie', 'ink_at=basura').expect(401);
    });

    it('elimina la cuenta con todo lo suyo, solo si se identificó hace poco', async () => {
      const id = '77777777-7777-4777-8777-777777777777';
      const viejo = await token(id, 'gabi@example.com', { meta: { handle: 'gabi', birthdate: '1999-09-09' }, authAgo: 3600 });
      const auth = { Authorization: `Bearer ${viejo}` };
      await http().post('/stories').set(auth).send({ title: 'De Gabi', genre: 'Drama', tropes: ['Solo de Gabi'] }).expect(201);
      await http().post('/stories/de-gabi/chapters').set(auth).send({ title: 'Uno', publish: true }).expect(201);
      const denied = await http().delete('/me').set(auth).expect(403);
      expect(denied.body.code).toBe('reauth');

      const fresco = await token(id, 'gabi@example.com', { authAgo: 30 });
      await http().delete('/me').set('Authorization', `Bearer ${fresco}`).expect(204);
      expect(deletedAccounts).toContain(id);
      await http().get('/profiles/gabi').expect(404);
      await http().get('/stories/de-gabi').expect(404);
      const tags = await http().get('/tags').query({ q: 'solo de' }).expect(200);
      expect(JSON.stringify(tags.body)).not.toContain('Solo de Gabi');
    });

    it('rechaza cuentas sin correo confirmado y anónimas', async () => {
      const id = '66666666-6666-4666-8666-666666666666';
      await http().get('/me').set('Authorization', `Bearer ${await token(id, 'f@example.com', { meta: { email_verified: false } })}`).expect(403);
      await http().get('/me').set('Authorization', `Bearer ${await token(id, 'f@example.com', { anonymous: true })}`).expect(403);
    });

    it('no deja tomar nombres reservados, tampoco disfrazados', async () => {
      for (const handle of ['admin', 'Inkwell', 'a.d.m.i.n', 'soporte_', 'koral.studio']) {
        await http().patch('/me').set('Authorization', `Bearer ${beto}`).send({ handle }).expect(400);
      }
    });

    it('dos personas pidiendo el mismo nombre a la vez: una lo obtiene y la otra recibe 409', async () => {
      const res = await Promise.all([beto, ana].map((t) => http().patch('/me').set('Authorization', `Bearer ${t}`).send({ handle: 'el.mismo' })));
      expect(res.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 409]);
      await http().patch('/me').set('Authorization', `Bearer ${ana}`).send({ handle: 'ana.lee' }).expect(200);
    });
  });

  describe('perfil completo', () => {
    const auth = () => ({ Authorization: `Bearer ${ana}` });

    it('devuelve el correo de la cuenta y los datos privados solo en /me', async () => {
      const me = await http().get('/me').set(auth()).expect(200);
      expect(me.body).toMatchObject({ email: 'ana.lee@example.com', link: null, avatarUrl: null, bannerUrl: null, birthdate: null });
      await http().patch('/me').set(auth()).send({ birthdate: '2001-05-09' }).expect(200);
      // Una vez puesta no cambia (salvo reenviar la misma, que no hace nada).
      await http().patch('/me').set(auth()).send({ birthdate: '2001-05-09' }).expect(200);
      const locked = await http().patch('/me').set(auth()).send({ birthdate: '1990-01-01' }).expect(409);
      expect(locked.body.errors[0]).toMatchObject({ campo: 'birthdate' });
      const pub = await http().get('/profiles/ana.lee').expect(200);
      expect(pub.body).not.toHaveProperty('email');
      expect(pub.body).not.toHaveProperty('birthdate');
      expect(pub.body).not.toHaveProperty('id');
    });

    it('valida y normaliza el enlace', async () => {
      const ok = await http().patch('/me').set(auth()).send({ link: '  instagram.com/ana.lee ' }).expect(200);
      expect(ok.body.link).toBe('https://instagram.com/ana.lee');
      for (const link of ['javascript:alert(1)', 'mailto:ana@example.com', 'ftp://x.com', 'no es un enlace', `https://x.com/${'a'.repeat(250)}`]) {
        await http().patch('/me').set(auth()).send({ link }).expect(400);
      }
      expect((await http().patch('/me').set(auth()).send({ link: '' }).expect(200)).body.link).toBeNull();
      expect((await http().get('/profiles/ana.lee')).body.link).toBeNull();
    });

    it('valida la fecha de nacimiento, el nombre y la descripción', async () => {
      for (const birthdate of ['2030-01-01', '2001-02-30', '2020-01-01', '1800-01-01', 'ayer', null]) {
        await http().patch('/me').set(auth()).send({ birthdate }).expect(400);
      }
      await http().patch('/me').set(auth()).send({ name: '   ' }).expect(400);
      await http().patch('/me').set(auth()).send({ bio: 'x'.repeat(301) }).expect(400);
      const trimmed = await http().patch('/me').set(auth()).send({ name: '  Ana Lee  ', bio: ' Leo de noche. ' }).expect(200);
      expect(trimmed.body).toMatchObject({ name: 'Ana Lee', bio: 'Leo de noche.' });
    });

    it('no deja escribir las imágenes ni otros campos a mano', async () => {
      await http().patch('/me').set(auth()).send({ avatarUrl: 'https://malicioso.example/x.png' }).expect(400);
      await http().patch('/me').set(auth()).send({ id: BETO }).expect(400);
    });

    it('sube, comprime, reemplaza y quita la foto de perfil', async () => {
      // Foto "de celular": grande, con ubicación GPS en los metadatos.
      const photo = await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#2EC4B6' } })
        .jpeg().withExif({ IFD0: { Make: 'Telefono' }, GPS: { GPSLatitudeRef: 'N' } }).toBuffer();
      await http().put('/me/avatar').attach('file', photo, 'foto.jpg').expect(401);

      const first = await http().put('/me/avatar').set(auth()).attach('file', photo, 'foto.jpg').expect(200);
      expect(first.body.avatarUrl).toMatch(/^https:\/\/archivos\.prueba\/avatars\/11111111-1111-4111-8111-111111111111\/.+\.webp$/);
      const stored = files.files.get(first.body.avatarUrl.replace('https://archivos.prueba/', ''))!;
      const meta = await sharp(stored).metadata();
      expect(meta).toMatchObject({ format: 'webp', width: 400, height: 400 });
      expect(meta.exif).toBeUndefined();
      expect((await http().get('/profiles/ana.lee')).body.avatarUrl).toBe(first.body.avatarUrl);

      const second = await http().put('/me/avatar').set(auth()).attach('file', photo, 'otra.jpg').expect(200);
      expect(second.body.avatarUrl).not.toBe(first.body.avatarUrl);
      expect(files.files.size).toBe(1); // la anterior se borró

      const gone = await http().delete('/me/avatar').set(auth()).expect(200);
      expect(gone.body.avatarUrl).toBeNull();
      expect(files.files.size).toBe(0);
    });

    it('sube la portada a 1500×500', async () => {
      const wide = await sharp({ create: { width: 3000, height: 2000, channels: 4, background: '#DD5D4F' } }).png().toBuffer();
      const res = await http().put('/me/banner').set(auth()).attach('file', wide, 'portada.png').expect(200);
      const meta = await sharp(files.files.get(res.body.bannerUrl.replace('https://archivos.prueba/', ''))!).metadata();
      expect(meta).toMatchObject({ format: 'webp', width: 1500, height: 500 });
      await http().delete('/me/banner').set(auth()).expect(200);
    });

    it('rechaza archivos que no son imágenes, vacíos o demasiado grandes', async () => {
      await http().put('/me/avatar').set(auth()).attach('file', Buffer.from('<svg onload="alert(1)"/>'), 'x.svg').expect(400);
      await http().put('/me/avatar').set(auth()).attach('file', Buffer.from('hola'), 'foto.jpg').expect(400);
      await http().put('/me/avatar').set(auth()).expect(400);
      const huge = await http().put('/me/avatar').set(auth()).attach('file', Buffer.alloc(9 * 1024 * 1024, 1), 'grande.jpg').expect(413);
      expect(huge.body.message).toMatch(/máximo es 8 MB/);
    });

    it('las variables de almacenamiento vacías en el .env no impiden arrancar', async () => {
      const { loadEnv } = await import('../src/config/env.js');
      const parsed = loadEnv({ ...env, STORAGE_ENDPOINT: '', STORAGE_PUBLIC_URL: '', STORAGE_BUCKET: '', STORAGE_REGION: '' } as never);
      expect(parsed.STORAGE_ENDPOINT).toBeUndefined();
      expect(parsed.STORAGE_REGION).toBe('auto');
    });

    it('sin almacenamiento configurado, la subida responde 503 y el resto sigue andando', async () => {
      const storage = new S3Storage(env);
      await expect(storage.put('x', Buffer.from('x'), 'image/webp')).rejects.toMatchObject({ status: 503 });
      await expect(storage.removeByUrl('https://otro.example/x')).resolves.toBeUndefined();
    });
  });
  describe('gestión de usuarios', () => {
    // Cuentas propias de este bloque: Carla es admin por ADMIN_EMAILS.
    const CARLA = '12121212-1212-4121-8121-121212121212';
    const DANI = '13131313-1313-4131-8131-131313131313';
    const EVA = '14141414-1414-4141-8141-141414141414';
    let carla: string;
    let dani: string;
    let eva: string;
    const as = (t: string) => ({ Authorization: `Bearer ${t}` });
    const slugs = (body: { items: { slug: string }[] }) => body.items.map((x) => x.slug);
    const uses = async (q: string) => ((await http().get('/tags').query({ q })).body as { uses: number }[])[0]?.uses ?? 0;

    beforeAll(async () => {
      carla = await token(CARLA, 'admin@example.com');
      dani = await token(DANI, 'dani.borra@example.com');
      eva = await token(EVA, 'eva@example.com');
      for (const [id, email] of [[ANA, 'ana.lee@example.com'], [BETO, 'beto@example.com'], [CARLA, 'admin@example.com'], [DANI, 'dani.borra@example.com'], [EVA, 'eva@example.com']]) {
        directory.emails.set(id, email);
      }
      // Una historia propia para moderar, con una etiqueta que no usa nadie más.
      await http().post('/stories').set(as(ana)).send({ title: 'Para moderar', genre: 'Drama', tropes: ['Tropo de moderación'] }).expect(201);
      await http().post('/stories/para-moderar/chapters').set(as(ana)).send({ title: 'Uno', publish: true, content: [{ type: 'p', text: 'Hola.' }] }).expect(201);
    });

    it('ADMIN_EMAILS da rol admin a su cuenta', async () => {
      expect((await http().get('/me').set(as(carla)).expect(200)).body).toMatchObject({ role: 'admin', suspendedAt: null });
      expect((await http().get('/me').set(as(ana))).body.role).toBe('lector');
    });

    it('el panel pide sesión y al menos rol moderador', async () => {
      await http().get('/admin/users').expect(401);
      await http().get('/admin/users').set(as(ana)).expect(403);
      await http().get('/admin/stories').set(as(ana)).expect(403);
    });

    it('admin cambia roles, pero no el propio', async () => {
      await http().patch(`/admin/users/${BETO}/role`).set(as(carla)).send({ role: 'jefa' }).expect(400);
      const res = await http().patch(`/admin/users/${BETO}/role`).set(as(carla)).send({ role: 'moderador' }).expect(200);
      expect(res.body).toMatchObject({ handle: expect.any(String), role: 'moderador', email: 'beto@example.com' });
      await http().patch(`/admin/users/${CARLA}/role`).set(as(carla)).send({ role: 'lector' }).expect(403);
      // Moderación no da roles.
      await http().patch(`/admin/users/${ANA}/role`).set(as(beto)).send({ role: 'moderador' }).expect(403);
    });

    it('lista cuentas con correo y busca por @, nombre o correo', async () => {
      const all = await http().get('/admin/users').set(as(beto)).expect(200);
      expect(all.body.total).toBeGreaterThanOrEqual(3);
      const byEmail = await http().get('/admin/users').query({ q: 'ana.lee@' }).set(as(beto)).expect(200);
      expect(byEmail.body.items).toEqual([expect.objectContaining({ id: ANA, email: 'ana.lee@example.com', stories: expect.any(Number) })]);
      const mods = await http().get('/admin/users').query({ role: 'moderador' }).set(as(beto)).expect(200);
      expect(mods.body.items.map((u: { id: string }) => u.id)).toEqual([BETO]);
    });

    it('suspender esconde perfil e historias, impide escribir y se puede revertir', async () => {
      expect(await uses('tropo-de-moderacion')).toBe(1);
      await http().post(`/admin/users/${ANA}/suspend`).set(as(beto)).send({}).expect(400);
      const res = await http().post(`/admin/users/${ANA}/suspend`).set(as(beto)).send({ reason: 'Spam en comentarios' }).expect(201);
      expect(res.body).toMatchObject({ id: ANA, suspendedReason: 'Spam en comentarios', suspendedAt: expect.any(String) });

      await http().get('/profiles/ana.lee').expect(404);
      await http().get('/stories/para-moderar').expect(404);
      await http().get('/stories/para-moderar/chapters/1').expect(404);
      expect(slugs((await http().get('/stories').query({ limit: 50 })).body)).not.toContain('para-moderar');
      expect(await uses('tropo-de-moderacion')).toBe(0);

      // Puede leer y ver su perfil, no escribir.
      expect((await http().get('/me').set(as(ana)).expect(200)).body.suspendedReason).toBe('Spam en comentarios');
      const blocked = await http().post('/stories').set(as(ana)).send({ title: 'No debería', genre: 'Drama' }).expect(403);
      expect(blocked.body.message).toMatch(/suspendida/);
      await http().patch('/me').set(as(ana)).send({ bio: 'x' }).expect(403);

      await http().post(`/admin/users/${ANA}/unsuspend`).set(as(beto)).expect(201);
      await http().get('/profiles/ana.lee').expect(200);
      await http().get('/stories/para-moderar').expect(200);
      expect(await uses('tropo-de-moderacion')).toBe(1);
    });

    it('solo se modera a quien tiene menos permisos, y nunca a una misma', async () => {
      await http().post(`/admin/users/${CARLA}/suspend`).set(as(beto)).send({ reason: 'Intento' }).expect(403);
      await http().post(`/admin/users/${BETO}/suspend`).set(as(beto)).send({ reason: 'Intento' }).expect(403);
      await http().post(`/admin/users/${CARLA}/suspend`).set(as(carla)).send({ reason: 'Intento' }).expect(403);
      await http().post('/admin/users/no-es-un-id/suspend').set(as(carla)).send({ reason: 'Intento' }).expect(400);
      await http().post('/admin/users/66666666-6666-4666-8666-666666666666/suspend').set(as(carla)).send({ reason: 'Intento' }).expect(404);
    });

    it('retirar una historia la esconde del público pero no de su autora', async () => {
      await http().post('/admin/stories/para-moderar/remove').set(as(beto)).send({ reason: 'Contenido sin advertencias' }).expect(201);
      await http().get('/stories/para-moderar').expect(404);
      expect(await uses('tropo-de-moderacion')).toBe(0);
      const mine = (await http().get('/me/stories').set(as(ana))).body.find((x: { slug: string }) => x.slug === 'para-moderar');
      expect(mine).toMatchObject({ removedReason: 'Contenido sin advertencias', removedAt: expect.any(String) });
      const retired = await http().get('/admin/stories').query({ estado: 'retiradas' }).set(as(beto)).expect(200);
      expect(slugs(retired.body)).toEqual(['para-moderar']);

      await http().post('/admin/stories/para-moderar/restore').set(as(beto)).expect(201);
      await http().get('/stories/para-moderar').expect(200);
      expect(await uses('tropo-de-moderacion')).toBe(1);
      await http().post('/admin/stories/no-existe/remove').set(as(beto)).send({ reason: 'Nada' }).expect(404);
    });

    it('todo queda en el registro, lo más nuevo primero', async () => {
      const log = await http().get('/admin/actions').set(as(beto)).expect(200);
      expect(log.body.map((a: { action: string }) => a.action).slice(0, 5)).toEqual(['restaurar', 'retirar', 'reactivar', 'suspender', 'rol']);
      expect(log.body[3]).toMatchObject({ actor: expect.stringMatching(/^@/), targetLabel: '@ana.lee', detail: 'Spam en comentarios' });
    });

    it('descarga una copia de todos tus datos', async () => {
      const res = await http().get('/me/export').set(as(ana)).expect(200);
      expect(res.headers['content-disposition']).toMatch(/inkwell-mis-datos\.json/);
      expect(res.body.cuenta).toEqual({ id: ANA, correo: 'ana.lee@example.com' });
      const story = res.body.historias.find((x: { slug: string }) => x.slug === 'para-moderar');
      expect(story.capitulos[0]).toMatchObject({ titulo: 'Uno', contenido: [{ type: 'p', text: 'Hola.' }] });
    });

    it('una cuenta suspendida igual puede borrarse, y su token ya no revive el perfil', async () => {
      const me = (await http().get('/me').set(as(dani)).expect(200)).body;
      await http().post('/stories').set(as(dani)).send({ title: 'De Dani', genre: 'Humor' }).expect(201);
      await http().post(`/admin/users/${DANI}/suspend`).set(as(carla)).send({ reason: 'Prueba' }).expect(201);
      await http().delete('/me').set(as(dani)).expect(204);
      expect(deletedAccounts).toContain(DANI);
      // El token sigue firmado una hora, pero la cuenta ya no existe: no vuelve a nacer el perfil.
      await http().get('/me').set(as(dani)).expect(401);
      await http().get(`/profiles/${me.handle}`).expect(404);
      expect((await http().get('/admin/users').query({ q: me.handle }).set(as(carla))).body.items).toEqual([]);
    });

    it('administración puede borrar cuentas; moderación no', async () => {
      await http().get('/me').set(as(eva)).expect(200);
      await http().delete(`/admin/users/${EVA}`).set(as(beto)).expect(403);
      await http().delete(`/admin/users/${CARLA}`).set(as(carla)).expect(403);
      await http().delete(`/admin/users/${EVA}`).set(as(carla)).expect(204);
      expect(deletedAccounts).toContain(EVA);
      expect((await http().get('/admin/actions').set(as(carla))).body[0]).toMatchObject({ action: 'borrar cuenta', targetKind: 'perfil' });
    });
  });
  describe('clasificación por edad', () => {
    const AUTORA = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
    const TEEN = 'b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2';
    const DIECISIETE = 'c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3';
    const ADULTA = 'd4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4';
    /** Fecha de nacimiento de alguien que cumplió `years` hace un mes. */
    const born = (years: number) => {
      const d = new Date();
      d.setUTCFullYear(d.getUTCFullYear() - years);
      d.setUTCMonth(d.getUTCMonth() - 1);
      return d.toISOString().slice(0, 10);
    };
    const as = (t: string) => ({ Authorization: `Bearer ${t}` });
    const SLUGS = { 'Todo público': 'edad-todo-publico', '+13': 'edad-mas-13', '+16': 'edad-mas-16', '+18': 'edad-mas-18' } as const;
    const listed = async (headers: Record<string, string> = {}) =>
      ((await http().get('/stories').query({ q: 'Edad', limit: 50 }).set(headers).expect(200)).body.items as { slug: string }[])
        .map((x) => x.slug).filter((x) => x.startsWith('edad-')).sort((a, b) => a.localeCompare(b));
    let autora: string;
    let teen: string;
    let diecisiete: string;
    let adulta: string;

    beforeAll(async () => {
      autora = await token(AUTORA, 'autora.edad@example.com', { meta: { handle: 'autora.edad', birthdate: born(30) } });
      teen = await token(TEEN, 'teen@example.com', { meta: { handle: 'lee.teen', birthdate: born(14) } });
      diecisiete = await token(DIECISIETE, 'diecisiete@example.com', { meta: { handle: 'lee.diecisiete', birthdate: born(17) } });
      adulta = await token(ADULTA, 'adulta@example.com', { meta: { handle: 'lee.adulta', birthdate: born(25) } });
      for (const t of [teen, diecisiete, adulta]) await http().get('/me').set(as(t)).expect(200);
      const titles = { 'Todo público': 'Edad todo publico', '+13': 'Edad mas 13', '+16': 'Edad mas 16', '+18': 'Edad mas 18' };
      for (const [rating, title] of Object.entries(titles)) {
        const res = await http().post('/stories').set(as(autora)).send({ title, genre: 'Drama', rating }).expect(201);
        expect(res.body.slug).toBe(SLUGS[rating as keyof typeof SLUGS]);
        await http().post(`/stories/${res.body.slug}/chapters`).set(as(autora)).send({ title: 'Uno', publish: true, content: [{ type: 'p', text: 'Hola.' }] }).expect(201);
      }
    });

    it('sin cuenta y de 13 a 15 años: todo público y +13', async () => {
      expect(await listed()).toEqual(['edad-mas-13', 'edad-todo-publico']);
      expect(await listed(as(teen))).toEqual(['edad-mas-13', 'edad-todo-publico']);
      for (const headers of [{}, as(teen)]) {
        await http().get('/stories/edad-mas-16').set(headers).expect(404);
        await http().get('/stories/edad-mas-16/chapters').set(headers).expect(404);
        await http().get('/stories/edad-mas-18/chapters/1').set(headers).expect(404);
      }
      await http().get('/stories/edad-mas-13/chapters/1').set(as(teen)).expect(200);
    });

    it('de 16 a 17 años: hasta +16, y no puede activar +18', async () => {
      expect(await listed(as(diecisiete))).toEqual(['edad-mas-13', 'edad-mas-16', 'edad-todo-publico']);
      await http().get('/stories/edad-mas-16/chapters/1').set(as(diecisiete)).expect(200);
      await http().get('/stories/edad-mas-18').set(as(diecisiete)).expect(404);
      const denied = await http().patch('/me').set(as(diecisiete)).send({ showMature: true }).expect(400);
      expect(denied.body.errors[0]).toMatchObject({ campo: 'showMature' });
    });

    it('mayor de edad: +18 solo si lo activa', async () => {
      expect(await listed(as(adulta))).toEqual(['edad-mas-13', 'edad-mas-16', 'edad-todo-publico']);
      expect((await http().patch('/me').set(as(adulta)).send({ showMature: true }).expect(200)).body.showMature).toBe(true);
      expect(await listed(as(adulta))).toEqual(['edad-mas-13', 'edad-mas-16', 'edad-mas-18', 'edad-todo-publico']);
      await http().get('/stories/edad-mas-18/chapters/1').set(as(adulta)).expect(200);
      await http().patch('/me').set(as(adulta)).send({ showMature: false }).expect(200);
      await http().get('/stories/edad-mas-18').set(as(adulta)).expect(404);
    });

    it('guarda los gustos de la bienvenida sin repetidos, son privados y rechaza los que no existen', async () => {
      const me = (await http().patch('/me').set(as(adulta)).send({ interests: ['Romance', 'Fanfic', 'Romance', 'Coming of age'] }).expect(200)).body;
      expect(me.interests).toEqual(['Romance', 'Fanfic', 'Coming of age']);
      expect((await http().get(`/profiles/${me.handle}`).expect(200)).body).not.toHaveProperty('interests');
      await http().patch('/me').set(as(adulta)).send({ interests: ['Vampiros'] }).expect(400);
    });

    it('la autora siempre ve lo suyo, aunque no le toque por edad', async () => {
      const joven = await token(TEEN, 'teen@example.com');
      await http().post('/stories').set(as(joven)).send({ title: 'Edad propia', genre: 'Drama', rating: '+18' }).expect(201);
      await http().post('/stories/edad-propia/chapters').set(as(joven)).send({ title: 'Uno', publish: true, content: [{ type: 'p', text: 'Mío.' }] }).expect(201);
      await http().get('/stories/edad-propia/chapters/1').set(as(joven)).expect(200);
      await http().get('/stories/edad-propia').expect(404);
    });

    it('los votos y la repisa solo aceptan lo que la persona puede ver', async () => {
      await http().put('/stories/edad-mas-16/chapters/1/vote').set(as(teen)).expect(404);
      await http().put('/me/library/edad-mas-16').set(as(teen)).send({}).expect(404);
      await http().put('/me/library/edad-mas-13').set(as(teen)).send({}).expect(200);
      await http().put('/me/library/edad-mas-16').set(as(diecisiete)).send({}).expect(200);
    });

    it('solo se cachea en público lo que se ve sin cuenta', async () => {
      const anon = await http().get('/stories/edad-mas-13').expect(200);
      expect(anon.headers['cache-control']).toMatch(/^public/);
      const mine = await http().get('/stories/edad-mas-13').set(as(teen)).expect(200);
      expect(mine.headers['cache-control']).toBe('private, no-store');
      expect((await http().get('/stories/edad-mas-13/chapters/1')).headers['cache-control']).toBe('no-store');
    });

    it('una sesión vencida no se trata como lectura sin cuenta', async () => {
      await http().get('/stories').set('Authorization', 'Bearer vencido').expect(401);
    });
  });
  describe('descubrir: búsqueda, filtros y etiquetas bloqueadas', () => {
    const ESCRITORA = 'e5e5e5e5-e5e5-4e5e-8e5e-e5e5e5e5e5e5';
    const LECTORA = 'f6f6f6f6-f6f6-4f6f-8f6f-f6f6f6f6f6f6';
    const as = (t: string) => ({ Authorization: `Bearer ${t}` });
    const slugs = (body: { items: { slug: string }[] }) => body.items.map((x) => x.slug).sort((a, b) => a.localeCompare(b));
    const find = async (query: Record<string, string | number>, headers: Record<string, string> = {}) =>
      slugs((await http().get('/stories').query({ q: 'Busca', limit: 50, ...query }).set(headers).expect(200)).body);
    let escritora: string;
    let lectora: string;

    beforeAll(async () => {
      escritora = await token(ESCRITORA, 'escritora@example.com', { meta: { handle: 'escritora.busca', birthdate: '1990-05-05' } });
      lectora = await token(LECTORA, 'lectora@example.com', { meta: { handle: 'lectora.busca', birthdate: '1995-05-05' } });
      const create = async (body: object) => {
        const res = await http().post('/stories').set(as(escritora)).send({ rating: 'Todo público', ...body }).expect(201);
        await http().post(`/stories/${res.body.slug}/chapters`).set(as(escritora)).send({ title: 'Uno', publish: true, content: [{ type: 'p', text: 'Hola.' }] }).expect(201);
        return res.body.slug as string;
      };
      await create({ title: 'Busca luna roja', genre: 'Fantasía', tropes: ['Enemies to lovers'], warnings: ['Muerte de personaje'], status: 'Completa', format: 'Redes sociales' });
      await create({ title: 'Busca sol', genre: 'Romance', tropes: ['Enemies to lovers'] });
      await create({ title: 'Busca fandom', genre: 'Aventura', kind: 'Fanfic', fandom: 'Genshin' });
      await http().get('/me').set(as(lectora)).expect(200);
      await http().put('/stories/busca-sol/chapters/1/vote').set(as(lectora)).expect(200);
    });

    it('busca texto completo y ordena por relevancia', async () => {
      expect(await find({ q: 'luna', sort: 'relevancia' })).toEqual(['busca-luna-roja']);
      expect(await find({ q: '@escritora.bus' })).toEqual(['busca-fandom', 'busca-luna-roja', 'busca-sol']);
      // Relevancia sin texto no falla: ordena por votos.
      await http().get('/stories').query({ sort: 'relevancia' }).expect(200);
    });

    it('incluye y excluye etiquetas, y combina filtros de varias opciones', async () => {
      expect(await find({ tags: 'enemies-to-lovers', exclude: 'muerte-de-personaje' })).toEqual(['busca-sol']);
      expect(await find({ genre: 'Fantasía,Romance' })).toEqual(['busca-luna-roja', 'busca-sol']);
      expect(await find({ fandom: 'genshin' })).toEqual(['busca-fandom']);
      expect(await find({ status: 'Completa', format: 'Redes sociales,Con fichas' })).toEqual(['busca-luna-roja']);
      expect(await find({ length: 'corta', updated: 'semana' })).toHaveLength(3);
      expect(await find({ length: 'larga' })).toEqual([]);
      await http().get('/stories').query({ rating: '+21' }).expect(400);
      await http().get('/stories').query({ cualquiera: 'x' }).expect(400);
    });

    it('pagina sin descargar todo', async () => {
      const first = await http().get('/stories').query({ q: 'Busca', limit: 2, sort: 'recientes' }).expect(200);
      expect(first.body).toMatchObject({ limit: 2, offset: 0, hasMore: true });
      expect(first.body.items).toHaveLength(2);
      const last = await http().get('/stories').query({ q: 'Busca', limit: 2, offset: 2, sort: 'recientes' }).expect(200);
      expect(last.body).toMatchObject({ hasMore: false });
      expect(last.body.items).toHaveLength(1);
    });

    it('populares cuenta los votos recientes, y hay secciones por etiqueta', async () => {
      const res = await http().get('/tags/enemies-to-lovers/sections').expect(200);
      expect(res.body.tag).toMatchObject({ kind: 'tropo', name: 'Enemies to lovers' });
      expect(res.body.populares[0].slug).toBe('busca-sol');
      expect(res.body.nuevas.map((x: { slug: string }) => x.slug).sort()).toEqual(['busca-luna-roja', 'busca-sol']);
      expect((await http().get('/tags/no-existe/sections').expect(200)).body).toEqual({ tag: null, nuevas: [], populares: [] });
    });

    it('autocompleta por categoría o en todas', async () => {
      const all = (await http().get('/tags').query({ q: 'gens' }).expect(200)).body;
      expect(all).toEqual([expect.objectContaining({ kind: 'fandom', slug: 'genshin' })]);
      expect((await http().get('/tags').query({ q: 'gens', kind: 'tropo' })).body).toEqual([]);
    });

    it('las etiquetas bloqueadas esconden historias de sus listas, no del enlace directo', async () => {
      await http().put('/me/blocked-tags').send({ kind: 'tropo', slug: 'enemies-to-lovers' }).expect(401);
      await http().put('/me/blocked-tags').set(as(lectora)).send({ kind: 'tropo', slug: 'no-existe' }).expect(404);
      const list = await http().put('/me/blocked-tags').set(as(lectora)).send({ kind: 'tropo', slug: 'enemies-to-lovers' }).expect(200);
      expect(list.body).toEqual([{ kind: 'tropo', slug: 'enemies-to-lovers', name: 'Enemies to lovers' }]);
      await http().put('/me/blocked-tags').set(as(lectora)).send({ kind: 'tropo', slug: 'enemies-to-lovers' }).expect(200);
      expect((await http().get('/me/blocked-tags').set(as(lectora))).body).toHaveLength(1);

      expect(await find({}, as(lectora))).toEqual(['busca-fandom']);
      expect((await http().get('/tags/enemies-to-lovers/sections').set(as(lectora))).body.nuevas).toEqual([]);
      await http().get('/stories/busca-sol').set(as(lectora)).expect(200);
      // Sin sesión, o para la autora, nada cambia.
      expect(await find({})).toHaveLength(3);
      expect(await find({}, as(escritora))).toHaveLength(3);

      await http().delete('/me/blocked-tags/tropo/enemies-to-lovers').set(as(lectora)).expect(204);
      expect(await find({}, as(lectora))).toHaveLength(3);
    });
  });
  describe('comentarios, listas, seguir autores y novedades', () => {
    const ESCRIBE = 'a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7';
    const LEE = 'b8b8b8b8-b8b8-4b8b-8b8b-b8b8b8b8b8b8';
    const MENOR = 'c9c9c9c9-c9c9-4c9c-8c9c-c9c9c9c9c9c9';
    const as = (t: string) => ({ Authorization: `Bearer ${t}` });
    /** Una fecha de nacimiento de hace `years` años. */
    const born = (years: number) => `${new Date().getUTCFullYear() - years}-01-01`;
    const comments = '/stories/hilo-de-prueba/chapters/1/comments';
    let escribe: string;
    let lee: string;
    let menor: string;
    /** El id del primer párrafo del capítulo (el ancla de los comentarios por párrafo). */
    let parrafo: string;

    beforeAll(async () => {
      escribe = await token(ESCRIBE, 'escribe.hilo@example.com', { meta: { handle: 'escribe.hilo', birthdate: '1990-02-02' } });
      lee = await token(LEE, 'lee.hilo@example.com', { meta: { handle: 'lee.hilo', birthdate: '1996-06-06' } });
      menor = await token(MENOR, 'menor.hilo@example.com', { meta: { handle: 'menor.hilo', birthdate: born(14) } });
      for (const t of [escribe, lee, menor]) await http().get('/me').set(as(t)).expect(200);
      for (const [title, rating] of [['Hilo de prueba', 'Todo público'], ['Hilo adulto', '+18']]) {
        const res = await http().post('/stories').set(as(escribe)).send({ title, genre: 'Drama', rating }).expect(201);
        await http().post(`/stories/${res.body.slug}/chapters`).set(as(escribe))
          .send({ title: 'Uno', publish: true, content: [{ type: 'p', text: 'Primer párrafo.' }, { type: 'p', text: 'Segundo párrafo.' }] }).expect(201);
      }
      const chapter = await http().get('/stories/hilo-de-prueba/chapters/1').expect(200);
      parrafo = chapter.body.content[0].id;
      expect(parrafo).toMatch(/^[A-Za-z0-9_-]+$/);
    });

    it('comentarios: leer sin cuenta, escribir con cuenta, y la etiqueta Autor/a también al editar', async () => {
      expect((await http().get(comments).expect(200)).body).toEqual({ total: 0, more: false, comments: [] });
      await http().post(comments).send({ body: 'Hola' }).expect(401);
      await http().post(comments).set(as(lee)).send({ body: 'Hola', extra: true }).expect(400);
      await http().post(comments).set(as(lee)).send({ body: '   ' }).expect(400);
      await http().post(comments).set(as(lee)).send({ body: 'x'.repeat(2001) }).expect(400);

      const root = await http().post(comments).set(as(lee)).send({ body: '¡Me encantó!' }).expect(201);
      expect(root.body).toMatchObject({ body: '¡Me encantó!', mine: true, deleted: false, author: { handle: 'lee.hilo', isStoryAuthor: false } });
      expect(root.body).not.toHaveProperty('authorId');

      const reply = await http().post(comments).set(as(escribe)).send({ body: 'Gracias', parentId: root.body.id }).expect(201);
      expect(reply.body.author).toMatchObject({ handle: 'escribe.hilo', isStoryAuthor: true });
      // Responder a una respuesta cuelga del mismo comentario principal (un solo nivel).
      const nested = await http().post(comments).set(as(lee)).send({ body: 'De nada', parentId: reply.body.id }).expect(201);
      const list = await http().get(comments).expect(200);
      expect(list.body.total).toBe(3);
      expect(list.body.comments).toHaveLength(1);
      expect(list.body.comments[0].replies.map((r: { id: string }) => r.id)).toEqual([reply.body.id, nested.body.id]);

      const edited = await http().patch(`/comments/${reply.body.id}`).set(as(escribe)).send({ body: 'Gracias por leer' }).expect(200);
      expect(edited.body).toMatchObject({ body: 'Gracias por leer', edited: true, author: { isStoryAuthor: true } });

      // Lo ajeno no se puede tocar, y no se confirma que exista.
      await http().patch(`/comments/${root.body.id}`).set(as(escribe)).send({ body: 'Cambio' }).expect(404);
      await http().delete(`/comments/${root.body.id}`).set(as(escribe)).expect(404);
      await http().patch('/comments/no-es-un-id').set(as(escribe)).send({ body: 'Cambio' }).expect(404);
    });

    it('comentarios por párrafo: se cuentan por párrafo y uno que no existe se rechaza', async () => {
      const made = await http().post(comments).set(as(lee)).send({ body: 'Qué frase', block: parrafo }).expect(201);
      expect(made.body.block).toBe(parrafo);
      await http().post(comments).set(as(lee)).send({ body: 'Otro', block: 'no-existe' }).expect(400);
      await http().get(comments).query({ block: 'con espacios' }).expect(400);
      const only = await http().get(comments).query({ block: parrafo }).expect(200);
      expect(only.body.comments.map((c: { id: string }) => c.id)).toEqual([made.body.id]);
      const counts = await http().get(`${comments}/counts`).expect(200);
      expect(counts.body.byBlock).toEqual({ [parrafo]: 1 });
    });

    it('borrar un comentario deja "eliminado" en su lugar, con o sin respuestas, y es idempotente', async () => {
      const before = (await http().get(comments).expect(200)).body;
      const root = before.comments.find((c: { replies: unknown[] }) => c.replies.length > 0);
      await http().delete(`/comments/${root.id}`).set(as(lee)).expect(204);
      await http().delete(`/comments/${root.id}`).set(as(lee)).expect(204);
      const after = (await http().get(comments).expect(200)).body;
      const gone = after.comments.find((c: { id: string }) => c.id === root.id);
      expect(gone).toMatchObject({ deleted: true, body: '', author: null, mine: false });
      expect(gone.replies).toHaveLength(2);
      expect(after.total).toBe(before.total - 1);
      // El texto se borra de la base, no solo de la respuesta.
      const [row] = await db.select().from(schema.comments).where(eq(schema.comments.id, root.id));
      expect(row.body).toBe('');
      // Lo borrado ya no se edita.
      await http().patch(`/comments/${root.id}`).set(as(lee)).send({ body: 'Vuelvo' }).expect(404);

      // Sin respuestas también se queda en su lugar, y deja de contar en el párrafo.
      const para = (await http().get(comments).query({ block: parrafo }).expect(200)).body.comments[0];
      await http().delete(`/comments/${para.id}`).set(as(lee)).expect(204);
      const still = (await http().get(comments).query({ block: parrafo }).expect(200)).body;
      expect(still.comments).toEqual([expect.objectContaining({ id: para.id, deleted: true, body: '', replies: [] })]);
      expect(still.total).toBe(0);
      expect((await http().get(`${comments}/counts`).expect(200)).body.byBlock).toEqual({});
    });

    it('comentarios: solo de lo que te toca leer por edad', async () => {
      await http().get('/stories/hilo-adulto/chapters/1/comments').set(as(menor)).expect(404);
      await http().get('/stories/hilo-adulto/chapters/1/comments').expect(404);
      await http().post('/stories/hilo-adulto/chapters/1/comments').set(as(menor)).send({ body: 'Hola' }).expect(404);
      await http().get(comments).set(as(menor)).expect(200);
    });

    it('listas de lectura: privadas por defecto, sin duplicados y solo lo que puedes ver', async () => {
      await http().post('/me/lists').send({ name: 'Para el verano' }).expect(401);
      await http().post('/me/lists').set(as(lee)).send({ name: 'Para el verano', color: 'rojo' }).expect(400);
      await http().post('/me/lists').set(as(lee)).send({ name: 'x'.repeat(61) }).expect(400);
      const made = await http().post('/me/lists').set(as(lee)).send({ name: 'Para el verano' }).expect(201);
      expect(made.body).toMatchObject({ name: 'Para el verano', isPublic: false, stories: 0 });
      const id = made.body.id as string;
      await http().post('/me/lists').set(as(lee)).send({ name: 'PARA EL VERANO' }).expect(409);

      await http().put(`/me/lists/${id}/stories/hilo-de-prueba`).set(as(lee)).expect(200);
      await http().put(`/me/lists/${id}/stories/hilo-de-prueba`).set(as(lee)).expect(200);
      await http().put(`/me/lists/${id}/stories/hilo-adulto`).set(as(lee)).expect(404);
      const mine = await http().get('/me/lists').query({ story: 'hilo-de-prueba' }).set(as(lee)).expect(200);
      expect(mine.body).toEqual([expect.objectContaining({ id, stories: 1, hasStory: true })]);

      // Privada: para nadie más existe.
      await http().get(`/lists/${id}`).expect(404);
      await http().get(`/lists/${id}`).set(as(escribe)).expect(404);
      expect((await http().get('/lists').query({ user: 'lee.hilo' }).expect(200)).body).toEqual([]);
      // Y nadie más la puede cambiar.
      await http().patch(`/me/lists/${id}`).set(as(escribe)).send({ isPublic: true }).expect(404);
      await http().put(`/me/lists/${id}/stories/hilo-de-prueba`).set(as(escribe)).expect(404);
      await http().delete(`/me/lists/${id}/stories/hilo-de-prueba`).set(as(escribe)).expect(404);

      await http().patch(`/me/lists/${id}`).set(as(lee)).send({}).expect(400);
      await http().patch(`/me/lists/${id}`).set(as(lee)).send({ isPublic: true }).expect(200);
      const shared = await http().get(`/lists/${id}`).expect(200);
      expect(shared.body).toMatchObject({ name: 'Para el verano', mine: false, owner: { handle: 'lee.hilo' } });
      expect(shared.body.stories.map((s: { slug: string }) => s.slug)).toEqual(['hilo-de-prueba']);
      expect(shared.body).not.toHaveProperty('userId');
      expect((await http().get('/lists').query({ user: 'lee.hilo' }).expect(200)).body).toEqual([expect.objectContaining({ id, stories: 1 })]);

      await http().delete(`/me/lists/${id}/stories/hilo-de-prueba`).set(as(lee)).expect(200);
      await http().delete(`/me/lists/${id}/stories/hilo-de-prueba`).set(as(lee)).expect(200);
      await http().delete(`/me/lists/${id}`).set(as(escribe)).expect(204);
      await http().get(`/me/lists/${id}`).set(as(lee)).expect(200);
      await http().delete(`/me/lists/${id}`).set(as(lee)).expect(204);
      await http().delete(`/me/lists/${id}`).set(as(lee)).expect(204);
      await http().get(`/me/lists/${id}`).set(as(lee)).expect(404);
    });

    it('seguir autores: idempotente, nunca a uno mismo', async () => {
      const anon = await http().get('/profiles/escribe.hilo/follow').expect(200);
      expect(anon.body).toEqual({ followers: 0, following: 0, isFollowing: null });
      await http().put('/profiles/escribe.hilo/follow').expect(401);
      await http().put('/profiles/escribe.hilo/follow').set(as(lee)).expect(200);
      const twice = await http().put('/profiles/escribe.hilo/follow').set(as(lee)).expect(200);
      expect(twice.body).toEqual({ followers: 1, following: 0, isFollowing: true });
      expect((await http().get('/profiles/lee.hilo/follow').expect(200)).body.following).toBe(1);
      await http().put('/profiles/escribe.hilo/follow').set(as(escribe)).expect(400);
      await http().put('/profiles/no-existe-nadie/follow').set(as(lee)).expect(404);

      await http().put('/profiles/escribe.hilo/follow').set(as(menor)).expect(200);
      await http().delete('/profiles/escribe.hilo/follow').set(as(menor)).expect(200);
      const back = await http().delete('/profiles/escribe.hilo/follow').set(as(menor)).expect(200);
      expect(back.body).toEqual({ followers: 1, following: 0, isFollowing: false });
    });

    it('novedades: capítulos de quien sigues, comentarios y seguidores, según los interruptores', async () => {
      await http().get('/me/notifications').expect(401);
      await http().post('/stories/hilo-de-prueba/chapters').set(as(escribe)).send({ title: 'Dos', publish: true, content: [{ type: 'p', text: 'Sigue.' }] }).expect(201);
      await http().post(comments).set(as(lee)).send({ body: 'Quiero más' }).expect(201);

      const feed = (await http().get('/me/notifications').set(as(lee)).expect(200)).body;
      expect(feed.prefs).toEqual({ chapters: true, replies: true, followers: false });
      const chapters = feed.items.filter((n: { kind: string }) => n.kind === 'capitulo');
      expect(chapters).toContainEqual(expect.objectContaining({ story: { slug: 'hilo-de-prueba', title: 'Hilo de prueba' }, chapter: { n: 2, title: 'Dos' }, unread: true }));
      // Las historias +18 no le llegan a quien no las ve.
      expect(chapters.some((n: { story: { slug: string } }) => n.story.slug === 'hilo-adulto')).toBe(false);
      // La autora le respondió (aunque después borró su comentario, la respuesta sigue).
      expect(feed.items).toContainEqual(expect.objectContaining({ kind: 'respuesta', actor: expect.objectContaining({ handle: 'escribe.hilo' }) }));

      const author = (await http().get('/me/notifications').set(as(escribe)).expect(200)).body;
      expect(author.items).toContainEqual(expect.objectContaining({ kind: 'comentario', comment: expect.objectContaining({ excerpt: 'Quiero más' }) }));
      // Los comentarios borrados no avisan, y los seguidores vienen apagados por defecto.
      expect(author.items.filter((n: { kind: string }) => n.kind === 'comentario')).toHaveLength(1);
      expect(author.items.some((n: { kind: string }) => n.kind === 'seguidor')).toBe(false);
      await http().put('/me/notification-prefs').set(as(escribe)).send({ chapters: true, replies: true, followers: true, extra: 1 }).expect(400);
      await http().put('/me/notification-prefs').set(as(escribe)).send({ chapters: true, replies: false, followers: true }).expect(200);
      const now = (await http().get('/me/notifications').set(as(escribe)).expect(200)).body;
      expect(now.items.map((n: { kind: string }) => n.kind)).toEqual(['seguidor']);
      expect(now.items[0].actor.handle).toBe('lee.hilo');
      expect((await http().get('/me/notification-prefs').set(as(escribe)).expect(200)).body).toEqual({ chapters: true, replies: false, followers: true });

      expect((await http().get('/me/notifications/unread').set(as(lee)).expect(200)).body.unread).toBeGreaterThan(0);
      await http().post('/me/notifications/read').set(as(lee)).expect(201);
      expect((await http().get('/me/notifications/unread').set(as(lee)).expect(200)).body).toEqual({ unread: 0 });
    });

    it('al eliminar una cuenta, sus comentarios se quedan como de "Usuario eliminado", con sus respuestas', async () => {
      const id = 'd0d0d0d0-d0d0-4d0d-8d0d-d0d0d0d0d0d0';
      const sale = await token(id, 'se.va@example.com', { meta: { handle: 'se.va', birthdate: '1993-03-03' } });
      await http().get('/me').set(as(sale)).expect(200);
      const root = await http().post(comments).set(as(sale)).send({ body: 'Me voy, pero qué buen capítulo' }).expect(201);
      const reply = await http().post(comments).set(as(lee)).send({ body: '¡Coincido!', parentId: root.body.id }).expect(201);

      await http().delete('/me').set(as(sale)).expect(204);

      const list = (await http().get(comments).expect(200)).body;
      const kept = list.comments.find((c: { id: string }) => c.id === root.body.id);
      expect(kept).toMatchObject({ body: 'Me voy, pero qué buen capítulo', deleted: false, accountDeleted: true, author: null, mine: false });
      expect(kept.replies).toEqual([expect.objectContaining({ id: reply.body.id, accountDeleted: false, author: expect.objectContaining({ handle: 'lee.hilo' }) })]);
      // En la base no queda nada que lleve a la cuenta borrada.
      const [row] = await db.select().from(schema.comments).where(eq(schema.comments.id, root.body.id));
      expect(row.authorId).toBeNull();
      // Nadie puede editarlo ni borrarlo, ni siquiera quien se llevó su cuenta.
      await http().patch(`/comments/${root.body.id}`).set(as(lee)).send({ body: 'Mío' }).expect(404);
      await http().delete(`/comments/${root.body.id}`).set(as(lee)).expect(404);
    });

    it('al eliminar la cuenta se puede elegir borrar también los comentarios', async () => {
      const id = 'e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1';
      const sale = await token(id, 'borra.todo@example.com', { meta: { handle: 'borra.todo', birthdate: '1992-04-04' } });
      await http().get('/me').set(as(sale)).expect(200);
      const root = await http().post(comments).set(as(sale)).send({ body: 'No quiero que esto se quede' }).expect(201);
      const reply = await http().post(comments).set(as(lee)).send({ body: 'Te leo', parentId: root.body.id }).expect(201);

      for (const bad of [{ comentarios: 'quizas' }, { comentarios: 'borrar', extra: 1 }]) {
        const res = await http().delete('/me').set(as(sale)).send(bad).expect(400);
        expect(res.body.errors[0].campo).toBeDefined();
      }
      expect(deletedAccounts).not.toContain(id);

      await http().delete('/me').set(as(sale)).send({ comentarios: 'borrar' }).expect(204);
      const kept = (await http().get(comments).expect(200)).body.comments.find((c: { id: string }) => c.id === root.body.id);
      expect(kept).toMatchObject({ deleted: true, accountDeleted: false, body: '', author: null });
      // Las respuestas de los demás se quedan.
      expect(kept.replies).toEqual([expect.objectContaining({ id: reply.body.id, body: 'Te leo' })]);
      const [row] = await db.select().from(schema.comments).where(eq(schema.comments.id, root.body.id));
      expect(row).toMatchObject({ body: '', authorId: null });
    });
  });
});
