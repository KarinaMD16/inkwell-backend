import { Inject, Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { DB, type Db } from '../db/db.module.js';
import { stories } from '../db/schema.js';
import { processImage } from '../storage/images.js';
import { removeQuietly, STORAGE, type FileStorage } from '../storage/storage.js';
import { MyStoriesService } from './my-stories.service.js';

/** Portada y lomo de una historia, para quien la escribe. */
@Injectable()
export class StoryImagesService {
  private readonly log = new Logger(StoryImagesService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(STORAGE) private readonly storage: FileStorage,
    @Inject(MyStoriesService) private readonly myStories: MyStoriesService,
  ) {}

  /** Sube una portada nueva (queda en 800×1200 WebP) y borra la anterior. */
  async setCover(userId: string, slug: string, file: Buffer) {
    const story = await this.myStories.owned(userId, slug);
    const url = await this.store(story.id, 'cover', file);
    await this.db.update(stories).set({ coverUrl: url, updatedAt: new Date() }).where(eq(stories.id, story.id));
    await removeQuietly(this.storage, this.log, story.coverUrl);
    return { cover: url };
  }

  async removeCover(userId: string, slug: string) {
    const story = await this.myStories.owned(userId, slug);
    await this.db.update(stories).set({ coverUrl: null, updatedAt: new Date() }).where(eq(stories.id, story.id));
    await removeQuietly(this.storage, this.log, story.coverUrl);
    return { cover: null };
  }

  /** Imagen propia del lomo: al subirla, el lomo pasa a usarla. */
  async setSpine(userId: string, slug: string, file: Buffer) {
    const story = await this.myStories.owned(userId, slug);
    const url = await this.store(story.id, 'spine', file);
    const spine = { ...story.spine, source: 'imagen' as const };
    await this.db.update(stories).set({ spineUrl: url, spine, updatedAt: new Date() }).where(eq(stories.id, story.id));
    await removeQuietly(this.storage, this.log, story.spineUrl);
    return { spineImage: url, spine };
  }

  /** Quitar la imagen del lomo: si la estaba usando, vuelve al color. */
  async removeSpine(userId: string, slug: string) {
    const story = await this.myStories.owned(userId, slug);
    const spine = story.spine.source === 'imagen' ? { ...story.spine, source: 'color' as const } : story.spine;
    await this.db.update(stories).set({ spineUrl: null, spine, updatedAt: new Date() }).where(eq(stories.id, story.id));
    await removeQuietly(this.storage, this.log, story.spineUrl);
    return { spineImage: null, spine };
  }

  /** Procesa la imagen (ver processImage) y la guarda con un nombre propio, nunca el del archivo. */
  private async store(storyId: string, kind: 'cover' | 'spine', file: Buffer) {
    const webp = await processImage(file, kind);
    const key = `${kind === 'cover' ? 'covers' : 'spines'}/${storyId}/${Date.now().toString(36)}-${randomBytes(4).toString('hex')}.webp`;
    return this.storage.put(key, webp, 'image/webp');
  }
}
