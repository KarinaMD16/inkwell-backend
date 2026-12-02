import { BadRequestException } from '@nestjs/common';
import type { Block } from '../db/schema.js';
import type { FileStorage } from '../storage/storage.js';

/** Donde viven las imágenes de los posts de red social de una historia. */
export const postImagesPrefix = (storyId: string) => `posts/${storyId}/`;

/**
 * Las imágenes de los posts de un capítulo tienen que ser nuestras y de esta historia (subidas con
 * StoryImagesService.addPostImage). Así nadie mete una imagen de otro sitio (que podría rastrear a
 * quien lee) ni una de otra historia.
 */
export function checkPostImages(storage: FileStorage, storyId: string, content: Block[] | undefined) {
  for (const b of content ?? []) {
    if (b.type !== 'post' || !b.image) continue;
    if (!storage.keyOf(b.image)?.startsWith(postImagesPrefix(storyId))) {
      throw new BadRequestException('La imagen de un post tiene que subirse desde el editor de esta historia. Quítala y vuelve a subirla.');
    }
  }
}
