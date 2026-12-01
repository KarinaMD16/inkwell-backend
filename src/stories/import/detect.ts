import type { Block } from '../../db/schema.js';
import { countWords } from '../stories.service.js';
import { SCENE_MARK, type RawBlock } from './html-blocks.js';

export type ImportMode = 'chapter' | 'manuscript';
export interface DetectedChapter { title: string; content: Block[]; words: number }

/** Límites del esquema de capítulos (stories.schemas.ts): el importador nunca arma algo que la API rechazaría. */
const MAX_TITLE = 120;
const MAX_TEXT = 50_000;
const MAX_BLOCKS = 20_000;
const MAX_CHAPTERS = 2_000;

/**
 * Cuando el archivo no usa estilos de título, se reconocen las líneas típicas de inicio de capítulo:
 * "Capítulo 3", "Capítulo tres: La mudanza", "Prólogo", "Epílogo", "Chapter 1", "Parte II"…
 */
const LOOKS_LIKE_HEADING = /^(cap[ií]tulo|chapter|pr[oó]logo|prologue|ep[ií]logo|epilogue|interludio|parte|part)\b[\s\dIVXLCivxlc.:—–-]*/i;


function asParagraph(b: RawBlock): Block | null {
  if (b.kind === 'doc') return null;
  // Un título que no corta capítulo (p. ej., un subtítulo) queda como párrafo en negrita y centrado.
  if (b.kind === 'h') return { type: 'p', text: b.text.slice(0, MAX_TEXT), align: 'center', marks: [[0, Math.min(b.text.length, MAX_TEXT), 'b']] };
  const text = b.text.slice(0, MAX_TEXT);
  const marks = b.marks?.map(([s, e, k]) => [s, Math.min(e, text.length), k] as [number, number, typeof k]).filter(([s, e]) => e > s);
  return { type: 'p', text, ...(b.align ? { align: b.align } : {}), ...(marks?.length ? { marks } : {}) };
}

/** Promueve a título las líneas cortas que parecen inicio de capítulo, si el archivo no trae títulos. */
function withGuessedHeadings(blocks: RawBlock[]): RawBlock[] {
  if (blocks.some((b) => b.kind === 'h')) return blocks;
  return blocks.map((b) => (b.kind === 'p' && b.text.length <= 80 && LOOKS_LIKE_HEADING.test(b.text) ? { kind: 'h', level: 1, text: b.text } : b));
}

/**
 * El nivel de título que marca capítulos es el que más se repite: en un libro con "Parte uno" (h1)
 * y sesenta capítulos (h2), se corta en h2 y "Parte uno" queda como texto al inicio de su capítulo.
 */
function chapterLevel(blocks: RawBlock[]): number | null {
  const counts = new Map<number, number>();
  for (const b of blocks) if (b.kind === 'h') counts.set(b.level, (counts.get(b.level) ?? 0) + 1);
  let best: number | null = null;
  for (const [level, n] of counts) if (best === null || n > counts.get(best)! || (n === counts.get(best) && level < best)) best = level;
  return best;
}

function chapter(title: string, raw: RawBlock[]): DetectedChapter {
  const content = raw.map(asParagraph).filter((b): b is Block => b !== null).slice(0, MAX_BLOCKS);
  return { title: title.slice(0, MAX_TITLE), content, words: countWords(content) };
}

/**
 * Corta lo leído en capítulos.
 * - `chapter`: todo es un solo capítulo. El título es el primer título del archivo si está antes del
 *   texto; si no, el nombre del archivo.
 * - `manuscript`: cada título del nivel de capítulo abre uno nuevo y se vuelve su título. Lo que haya
 *   antes del primero (dedicatoria, notas) queda como un capítulo sin título. Un EPUB sin títulos
 *   se corta por sus archivos internos.
 * Es solo una propuesta: quien escribe la revisa y la corrige antes de guardar.
 */
export function detectChapters(input: RawBlock[], mode: ImportMode, fileTitle: string): DetectedChapter[] {
  const blocks = withGuessedHeadings(input);
  if (mode === 'chapter') {
    const firstText = blocks.findIndex((b) => b.kind !== 'doc');
    const head = blocks[firstText];
    const title = head?.kind === 'h' ? head.text : fileTitle;
    return [chapter(title, head?.kind === 'h' ? blocks.slice(firstText + 1) : blocks)];
  }

  const level = chapterLevel(blocks);
  const splitByDocs = level === null && blocks.filter((b) => b.kind === 'doc').length > 1;
  const out: { title: string; raw: RawBlock[] }[] = [];
  let current: { title: string; raw: RawBlock[] } = { title: '', raw: [] };
  const hasText = (c: typeof current) => c.raw.some((b) => b.kind === 'p' && b.text !== SCENE_MARK);
  for (const b of blocks) {
    const opens = (b.kind === 'h' && b.level === level) || (splitByDocs && b.kind === 'doc');
    if (!opens) { current.raw.push(b); continue; }
    // Un título de nivel más alto justo antes ("Parte uno") se queda con este capítulo, no con el anterior.
    const carried: RawBlock[] = [];
    while (current.raw.at(-1)?.kind === 'h') carried.unshift(current.raw.pop()!);
    if (hasText(current) || current.title) out.push(current);
    current = { title: b.kind === 'h' ? b.text : '', raw: carried };
  }
  if (hasText(current) || current.title) out.push(current);
  if (out.length > MAX_CHAPTERS) {
    const rest = out.splice(MAX_CHAPTERS - 1);
    out.push({ title: rest[0].title, raw: rest.flatMap((c, i) => (i ? [{ kind: 'h', level: 1, text: c.title } as RawBlock, ...c.raw] : c.raw)) });
  }
  return out.map((c) => chapter(c.title, c.raw));
}
