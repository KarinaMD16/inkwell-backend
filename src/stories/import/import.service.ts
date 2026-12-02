import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { MyStoriesService } from '../my-stories.service.js';
import { detectChapters, type ImportMode } from './detect.js';
import { fetchGoogleDoc, readDocx, readEpub, sniff } from './files.js';

/** Nombre del archivo sin la extensión, como título de respaldo. multer lo entrega en latin1. */
function titleFromName(name: string | undefined): string {
  if (!name) return '';
  const utf8 = Buffer.from(name, 'latin1').toString('utf8');
  return utf8.replace(/\.(docx|epub)$/i, '').replace(/[_]+/g, ' ').trim().slice(0, 120);
}

/**
 * El importador: lee un archivo (Word, EPUB o Google Docs) y propone los capítulos. No guarda nada:
 * la web muestra la propuesta, quien escribe la corrige y después se guarda con importChapters.
 * Así la API no guarda estado entre una cosa y otra (procesos sin estado).
 */
@Injectable()
export class ImportService {
  constructor(@Inject(MyStoriesService) private readonly myStories: MyStoriesService) {}

  async fromFile(userId: string, slug: string, file: { buffer: Buffer; originalname?: string } | undefined, mode: ImportMode) {
    await this.myStories.owned(userId, slug);
    if (!file?.buffer?.length) throw new BadRequestException('Falta el archivo (campo "file")');
    const source = sniff(file.buffer);
    const raw = source === 'docx' ? await readDocx(file.buffer) : readEpub(file.buffer);
    return this.result(raw, mode, titleFromName(file.originalname), source);
  }

  async fromGoogle(userId: string, slug: string, url: string, mode: ImportMode) {
    await this.myStories.owned(userId, slug);
    const buffer = await fetchGoogleDoc(url);
    if (sniff(buffer) !== 'docx') throw new BadRequestException('Google Docs no entregó un documento válido.');
    return this.result(await readDocx(buffer), mode, '', 'gdocs');
  }

  private result(raw: Parameters<typeof detectChapters>[0], mode: ImportMode, fileTitle: string, source: 'docx' | 'epub' | 'gdocs') {
    const chapters = detectChapters(raw, mode, fileTitle);
    if (!chapters.some((c) => c.content.length)) {
      throw new BadRequestException('No encontramos texto en el archivo. Revisa que sea el documento correcto.');
    }
    const words = chapters.reduce((n, c) => n + c.words, 0);
    const detected = mode === 'manuscript' && raw.some((b) => b.kind === 'h');
    return { source, words, detected, chapters };
  }
}
