import { Body, Controller, Inject, Param, Post, UploadedFile, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AuthGuard, CurrentUser } from '../../auth/auth.guard.js';
import type { AuthUser } from '../../auth/auth.service.js';
import { ZodPipe } from '../../common/zod.pipe.js';
import { uploadDocument, type UploadedDocument } from '../../storage/upload.js';
import {
  importChaptersSchema, importGoogleSchema, importModeSchema, type ImportChapters, type ImportGoogle,
} from '../stories.schemas.js';
import { ChaptersService } from '../chapters.service.js';
import { MAX_IMPORT_BYTES } from './files.js';
import { ImportService } from './import.service.js';

/**
 * Importar capítulos desde un archivo. Dos pasos:
 * 1. `import/file` o `import/google` leen el archivo y devuelven la propuesta de capítulos (no guardan nada);
 * 2. `import/chapters` guarda, por tandas, los capítulos ya revisados como borradores.
 * Solo la autora de la historia puede usarlo.
 */
@Controller('me/stories')
@UseGuards(AuthGuard)
export class ImportController {
  constructor(
    @Inject(ImportService) private readonly importer: ImportService,
    @Inject(ChaptersService) private readonly chapters: ChaptersService,
  ) {}

  /** multipart/form-data con `file` (.docx o .epub) y `mode` ("chapter" o "manuscript"). */
  @Post(':slug/import/file')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @uploadDocument(MAX_IMPORT_BYTES)
  fromFile(
    @CurrentUser() user: AuthUser, @Param('slug') slug: string,
    @UploadedFile() file: UploadedDocument | undefined, @Body('mode', new ZodPipe(importModeSchema)) mode: 'chapter' | 'manuscript',
  ) {
    return this.importer.fromFile(user.id, slug, file, mode);
  }

  /** Un documento de Google Docs compartido como "Cualquier persona con el enlace". */
  @Post(':slug/import/google')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  fromGoogle(@CurrentUser() user: AuthUser, @Param('slug') slug: string, @Body(new ZodPipe(importGoogleSchema)) body: ImportGoogle) {
    return this.importer.fromGoogle(user.id, slug, body.url, body.mode);
  }

  @Post(':slug/import/chapters')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  save(@CurrentUser() user: AuthUser, @Param('slug') slug: string, @Body(new ZodPipe(importChaptersSchema)) body: ImportChapters) {
    return this.chapters.importChapters(user.id, slug, body);
  }
}
