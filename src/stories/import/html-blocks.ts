import { Parser } from 'htmlparser2';

/** Formato que el importador sabe llevar al editor: negrita, cursiva y subrayado. */
export type MarkKind = 'b' | 'i' | 'u';
export type Align = 'left' | 'center' | 'right' | 'justify';

/** Lo que sale de leer un archivo, antes de cortarlo en capítulos. */
export type RawBlock =
  | { kind: 'h'; level: number; text: string }
  | { kind: 'p'; text: string; align?: Align; marks?: [number, number, MarkKind][] }
  /** Marca dónde empieza cada archivo interno de un EPUB (sirve para cortar si no hay títulos). */
  | { kind: 'doc' };

const BLOCK_TAGS = new Set(['p', 'div', 'li', 'blockquote', 'pre', 'section', 'article', 'td', 'th', 'dd', 'dt', 'figcaption', 'body']);
const HEADINGS: Record<string, number> = { h1: 1, h2: 2, h3: 3, h4: 4, h5: 5, h6: 6 };
const MARKS: Record<string, MarkKind> = { b: 'b', strong: 'b', i: 'i', em: 'i', cite: 'i', u: 'u', ins: 'u' };
const SKIP = new Set(['head', 'script', 'style', 'title', 'noscript', 'svg', 'math', 'nav']);
/** Separadores de escena habituales ("***", "* * *", "#", "~"): se dejan como un adorno centrado. */
const SCENE_BREAK = /^\s*([*#~•·✦◆◇❖✧-])(\s*\1){0,4}\s*$/u;
export const SCENE_MARK = '✦';

function alignOf(style: string | undefined, align: string | undefined): Align | undefined {
  const value = (/text-align\s*:\s*(left|center|right|justify)/i.exec(style ?? '')?.[1] ?? align ?? '').toLowerCase();
  return value === 'center' || value === 'right' || value === 'justify' ? value : undefined;
}

/**
 * Convierte HTML (el que sale de Word con mammoth o el XHTML de un EPUB) en bloques de texto.
 * Solo se toma texto y formato básico: nunca se guarda HTML, así que no hace falta sanearlo (regla 13).
 * Los títulos (h1–h6) se guardan aparte para poder cortar capítulos con ellos.
 */
export function htmlToBlocks(html: string): RawBlock[] {
  const out: RawBlock[] = [];
  let text = '';
  let marks: [number, number, MarkKind][] = [];
  let heading = 0;
  let align: Align | undefined;
  let skip = 0;
  const open: { tag: string; mark?: MarkKind; start: number; align?: Align }[] = [];

  const flush = () => {
    const raw = text.replace(/[ \t\r\f\v ]+/g, ' ');
    // Recorta los espacios del principio y del final sin descuadrar el formato.
    const lead = raw.length - raw.trimStart().length;
    const clean = raw.trim();
    if (clean) {
      if (heading) out.push({ kind: 'h', level: heading, text: clean.replace(/\s*\n\s*/g, ' ') });
      else if (SCENE_BREAK.test(clean)) out.push({ kind: 'p', text: SCENE_MARK, align: 'center' });
      else {
        const fixed = marks
          .map(([s, e, k]) => [Math.max(0, s - lead), Math.min(clean.length, e - lead), k] as [number, number, MarkKind])
          .filter(([s, e]) => e > s);
        out.push({ kind: 'p', text: clean, ...(align ? { align } : {}), ...(fixed.length ? { marks: fixed } : {}) });
      }
    }
    text = '';
    marks = [];
    // Un formato que sigue abierto continúa en el bloque siguiente.
    for (const o of open) o.start = 0;
  };

  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (SKIP.has(name)) { skip++; return; }
        if (skip) return;
        if (name in HEADINGS) { flush(); heading = HEADINGS[name]; open.push({ tag: name, start: 0 }); return; }
        if (BLOCK_TAGS.has(name)) {
          flush();
          const a = alignOf(attrs.style, attrs.align);
          open.push({ tag: name, start: 0, align });
          if (a) align = a;
          return;
        }
        if (name === 'br') { text += '\n'; return; }
        if (name === 'hr') { flush(); out.push({ kind: 'p', text: SCENE_MARK, align: 'center' }); return; }
        const mark = MARKS[name] ?? (name === 'span' && /font-weight\s*:\s*(bold|[6-9]00)/i.test(attrs.style ?? '') ? 'b'
          : name === 'span' && /font-style\s*:\s*italic/i.test(attrs.style ?? '') ? 'i' : undefined);
        open.push({ tag: name, mark, start: text.length });
      },
      ontext(chunk) {
        if (!skip) text += chunk.replace(/\n/g, ' ');
      },
      onclosetag(name) {
        if (SKIP.has(name)) { skip = Math.max(0, skip - 1); return; }
        if (skip) return;
        // Se cierra la etiqueta abierta más reciente con ese nombre (el HTML de los archivos no siempre está bien anidado).
        const at = open.map((o) => o.tag).lastIndexOf(name);
        if (at < 0) return;
        const [entry] = open.splice(at, 1);
        if (name in HEADINGS) { flush(); heading = 0; return; }
        if (BLOCK_TAGS.has(name)) { flush(); align = entry.align; return; }
        if (entry.mark && text.length > entry.start) marks.push([entry.start, text.length, entry.mark]);
      },
    },
    { decodeEntities: true, lowerCaseTags: true, recognizeSelfClosing: true },
  );
  parser.write(html);
  parser.end();
  flush();
  return out;
}
