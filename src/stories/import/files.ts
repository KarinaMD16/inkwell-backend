import { BadRequestException, PayloadTooLargeException, UnprocessableEntityException } from '@nestjs/common';
import { strFromU8, unzipSync, type Unzipped } from 'fflate';
import mammoth from 'mammoth';
import { htmlToBlocks, type RawBlock } from './html-blocks.js';

/** Peso máximo del archivo que se sube. Un manuscrito largo en Word o EPUB rara vez pasa de 10 MB. */
export const MAX_IMPORT_BYTES = 20 * 1024 * 1024;
/** Lo que puede ocupar descomprimido: frena los "zip bomb" (archivos pequeños que se inflan a gigas). */
const MAX_UNZIPPED_BYTES = 200 * 1024 * 1024;

export type Source = 'docx' | 'epub';

/** Mira qué hay adentro del .zip (no confía en la extensión, regla 10) sin descomprimir nada todavía. */
export function sniff(buffer: Buffer): Source {
  // Word y EPUB son .zip: empiezan con "PK\x03\x04".
  if (buffer.length < 4 || buffer.readUInt32LE(0) !== 0x04034b50) {
    throw new UnprocessableEntityException('Ese archivo no es un documento de Word (.docx) ni un EPUB. Si es un .doc antiguo, ábrelo en Word y guárdalo como .docx.');
  }
  let total = 0;
  const names: string[] = [];
  try {
    unzipSync(buffer, { filter: (f) => { total += f.originalSize; names.push(f.name); return false; } });
  } catch {
    throw new UnprocessableEntityException('No pudimos abrir el archivo: parece dañado. Prueba a guardarlo de nuevo y súbelo otra vez.');
  }
  if (total > MAX_UNZIPPED_BYTES) throw new PayloadTooLargeException('El archivo es demasiado grande para importarlo de una vez. Prueba dividiéndolo en partes.');
  if (names.includes('word/document.xml')) return 'docx';
  if (names.includes('META-INF/container.xml')) return 'epub';
  throw new UnprocessableEntityException('Ese archivo no es un documento de Word (.docx) ni un EPUB.');
}

// Word marca los títulos con estilos. mammoth ya reconoce "Heading 1…6"; esto suma "Title" y los
// nombres en español que a veces quedan en documentos creados con Word en español.
const STYLE_MAP = [
  "p[style-name='Title'] => h1:fresh",
  "p[style-name='Título'] => h1:fresh",
  "p[style-name='Titulo'] => h1:fresh",
  ...[1, 2, 3].flatMap((n) => [`p[style-name='Título ${n}'] => h${n}:fresh`, `p[style-name='Titulo ${n}'] => h${n}:fresh`]),
  "p[style-name='Subtitle'] => p:fresh",
];

export async function readDocx(buffer: Buffer): Promise<RawBlock[]> {
  try {
    const { value } = await mammoth.convertToHtml({ buffer }, { styleMap: STYLE_MAP, ignoreEmptyParagraphs: true, convertImage: mammoth.images.imgElement(() => Promise.resolve({ src: '' })) });
    return htmlToBlocks(value);
  } catch {
    throw new UnprocessableEntityException('No pudimos leer el documento de Word. Ábrelo en Word o Google Docs, guárdalo de nuevo como .docx y vuelve a intentarlo.');
  }
}

const attr = (xml: string, tag: string, name: string) => new RegExp(`<${tag}\\b[^>]*\\b${name}="([^"]+)"`, 'i').exec(xml)?.[1];

/** Resuelve una ruta relativa dentro del .zip ("../Text/cap1.xhtml" desde "OEBPS/content.opf"). */
function join(base: string, rel: string): string {
  const parts = base.split('/').slice(0, -1);
  for (const seg of decodeURIComponent(rel.split('#')[0]).split('/')) {
    if (seg === '..') parts.pop();
    else if (seg && seg !== '.') parts.push(seg);
  }
  return parts.join('/');
}

/** Lee un EPUB en el orden de lectura (el "spine" del libro), archivo por archivo. */
export function readEpub(buffer: Buffer): RawBlock[] {
  let files: Unzipped;
  try {
    files = unzipSync(buffer, { filter: (f) => /\.(xml|opf|x?html?)$/i.test(f.name) });
  } catch {
    throw new UnprocessableEntityException('No pudimos abrir el EPUB: parece dañado.');
  }
  const text = (path: string) => (files[path] ? strFromU8(files[path]) : '');
  const opfPath = attr(text('META-INF/container.xml'), 'rootfile', 'full-path');
  const opf = opfPath ? text(opfPath) : '';
  if (!opfPath || !opf) throw new UnprocessableEntityException('Ese EPUB no tiene índice de contenido. Prueba a exportarlo de nuevo.');

  const manifest = new Map<string, string>();
  for (const m of opf.matchAll(/<item\b[^>]*>/gi)) {
    const id = attr(m[0], 'item', 'id');
    const href = attr(m[0], 'item', 'href');
    if (id && href) manifest.set(id, join(opfPath, href));
  }
  const order = [...opf.matchAll(/<itemref\b[^>]*\bidref="([^"]+)"[^>]*>/gi)]
    .filter((m) => !/linear="no"/i.test(m[0]))
    .map((m) => manifest.get(m[1]))
    .filter((p): p is string => Boolean(p));

  const out: RawBlock[] = [];
  for (const path of order) {
    const html = text(path);
    if (!html) continue;
    out.push({ kind: 'doc' }, ...htmlToBlocks(html));
  }
  return out;
}

const GOOGLE_DOC = /^https:\/\/docs\.google\.com\/document\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{20,100})(?:[/?#].*)?$/;

/**
 * Trae un documento de Google Docs como .docx. Solo funciona con documentos compartidos como
 * "Cualquier persona con el enlace": la API no entra a la cuenta de Google de nadie.
 * Solo se descarga de docs.google.com (nunca de una dirección que mande el cliente).
 */
export async function fetchGoogleDoc(url: string): Promise<Buffer> {
  const id = GOOGLE_DOC.exec(url.trim())?.[1];
  if (!id) throw new BadRequestException('Ese enlace no es de un documento de Google Docs. Cópialo desde la barra de direcciones del documento.');
  let res: Response;
  try {
    res = await fetch(`https://docs.google.com/document/d/${id}/export?format=docx`, { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new UnprocessableEntityException('Google Docs no respondió a tiempo. Intenta de nuevo en un momento.');
  }
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || type.includes('text/html')) {
    throw new UnprocessableEntityException('No pudimos abrir el documento porque no es público. En Google Docs, toca «Compartir» y elige «Cualquier persona con el enlace»; después vuelve a intentarlo.');
  }
  if (Number(res.headers.get('content-length') ?? 0) > MAX_IMPORT_BYTES) {
    throw new PayloadTooLargeException(`El documento pesa demasiado: el máximo es ${MAX_IMPORT_BYTES / 1024 / 1024} MB.`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > MAX_IMPORT_BYTES) throw new PayloadTooLargeException(`El documento pesa demasiado: el máximo es ${MAX_IMPORT_BYTES / 1024 / 1024} MB.`);
  return buffer;
}
