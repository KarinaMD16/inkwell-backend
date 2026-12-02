import { DeleteObjectCommand, DeleteObjectsCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Inject, Injectable, ServiceUnavailableException, type Logger } from '@nestjs/common';
import { ENV, type Env } from '../config/env.js';

/** Dónde se guardan los archivos subidos. Las pruebas lo reemplazan por uno en memoria. */
export interface FileStorage {
  /** Guarda el archivo y devuelve su URL pública. */
  put(key: string, body: Buffer, contentType: string): Promise<string>;
  /** Borra un archivo a partir de su URL pública. Ignora URLs que no son de este almacenamiento. */
  removeByUrl(url: string): Promise<void>;
  /** Borra todos los archivos cuya clave empieza con `prefix` (p. ej., las imágenes de posts de una historia). */
  removePrefix(prefix: string): Promise<void>;
  /** La clave de un archivo a partir de su URL pública, o null si la URL no es de este almacenamiento. */
  keyOf(url: string): string | null;
}
export const STORAGE = Symbol('STORAGE');

/**
 * Borra archivos viejos (una portada reemplazada, la foto de una cuenta eliminada). Es limpieza:
 * lo importante ya quedó guardado, así que si falla no se rompe nada y solo se avisa en el log.
 */
export async function removeQuietly(storage: FileStorage, log: Logger, ...urls: (string | null | undefined)[]) {
  for (const url of urls) {
    if (!url) continue;
    try {
      await storage.removeByUrl(url);
    } catch (err) {
      log.warn(`No se pudo borrar ${url}: ${(err as Error).message}`);
    }
  }
}

/**
 * Almacenamiento compatible con S3. Funciona igual con Supabase Storage y con Cloudflare R2:
 * para mudarse basta cambiar las variables STORAGE_* y copiar los archivos.
 */
@Injectable()
export class S3Storage implements FileStorage {
  private readonly client: S3Client | null;
  private readonly bucket: string;
  private readonly publicUrl: string;

  constructor(@Inject(ENV) env: Env) {
    const ready = env.STORAGE_ENDPOINT && env.STORAGE_BUCKET && env.STORAGE_ACCESS_KEY_ID && env.STORAGE_SECRET_ACCESS_KEY && env.STORAGE_PUBLIC_URL;
    this.bucket = env.STORAGE_BUCKET ?? '';
    this.publicUrl = (env.STORAGE_PUBLIC_URL ?? '').replace(/\/$/, '');
    this.client = ready
      ? new S3Client({
          endpoint: env.STORAGE_ENDPOINT,
          region: env.STORAGE_REGION,
          forcePathStyle: true,
          credentials: { accessKeyId: env.STORAGE_ACCESS_KEY_ID!, secretAccessKey: env.STORAGE_SECRET_ACCESS_KEY! },
        })
      : null;
  }

  private s3(): S3Client {
    if (!this.client) throw new ServiceUnavailableException('La subida de imágenes todavía no está configurada en el servidor');
    return this.client;
  }

  async put(key: string, body: Buffer, contentType: string): Promise<string> {
    await this.s3().send(new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: body, ContentType: contentType,
      // Cada subida usa un nombre nuevo, así que el archivo nunca cambia: se puede cachear para siempre.
      CacheControl: 'public, max-age=31536000, immutable',
    }));
    return `${this.publicUrl}/${key}`;
  }

  async removeByUrl(url: string): Promise<void> {
    const key = this.keyOf(url);
    if (!this.client || !key) return;
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async removePrefix(prefix: string): Promise<void> {
    if (!this.client) return;
    // De a 1000 (el máximo de S3 por llamada) hasta que no quede ninguno.
    for (;;) {
      const list = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, MaxKeys: 1000 }));
      const keys = (list.Contents ?? []).flatMap((o) => (o.Key ? [{ Key: o.Key }] : []));
      if (!keys.length) return;
      await this.client.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: keys, Quiet: true } }));
      if (!list.IsTruncated) return;
    }
  }

  keyOf(url: string): string | null {
    if (!this.publicUrl || !url.startsWith(`${this.publicUrl}/`)) return null;
    try {
      return decodeURIComponent(url.slice(this.publicUrl.length + 1));
    } catch {
      return null;
    }
  }
}
