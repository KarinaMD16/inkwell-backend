import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { detectChapters } from './detect.js';
import { readDocx, readEpub, sniff } from './files.js';
import { htmlToBlocks, SCENE_MARK } from './html-blocks.js';

/** Un .docx mínimo, armado a mano: párrafos con estilo (`Heading1`) o sin él. */
function docx(paras: { style?: string; text: string; bold?: boolean }[]): Buffer {
  const body = paras.map((p) => `<w:p>${p.style ? `<w:pPr><w:pStyle w:val="${p.style}"/></w:pPr>` : ''}<w:r>${p.bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${p.text}</w:t></w:r></w:p>`).join('');
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  return Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/_rels/document.xml.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'),
    'word/styles.xml': strToU8(`<?xml version="1.0"?><w:styles xmlns:w="${W}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style></w:styles>`),
    'word/document.xml': strToU8(`<?xml version="1.0"?><w:document xmlns:w="${W}"><w:body>${body}</w:body></w:document>`),
  }));
}

describe('htmlToBlocks', () => {
  it('toma texto, títulos y formato, sin HTML', () => {
    const blocks = htmlToBlocks('<h1>Capítulo 1</h1><p>Hola <b>mundo</b> <em>bonito</em><script>alert(1)</script></p><p>* * *</p><p style="text-align:center">Fin</p>');
    expect(blocks).toEqual([
      { kind: 'h', level: 1, text: 'Capítulo 1' },
      { kind: 'p', text: 'Hola mundo bonito', marks: [[5, 10, 'b'], [11, 17, 'i']] },
      { kind: 'p', text: SCENE_MARK, align: 'center' },
      { kind: 'p', text: 'Fin', align: 'center' },
    ]);
  });
});

describe('detectChapters', () => {
  it('corta en el nivel de título que más se repite y deja "Parte" al inicio de su capítulo', () => {
    const chapters = detectChapters([
      { kind: 'p', text: 'Para mi abuela.' },
      { kind: 'h', level: 1, text: 'Parte uno' },
      { kind: 'h', level: 2, text: 'Capítulo 1' }, { kind: 'p', text: 'Uno dos tres.' },
      { kind: 'h', level: 2, text: 'Capítulo 2' }, { kind: 'p', text: 'Cuatro.' },
    ], 'manuscript', 'Libro');
    expect(chapters.map((c) => c.title)).toEqual(['', 'Capítulo 1', 'Capítulo 2']);
    expect(chapters[1].content[0]).toMatchObject({ text: 'Parte uno', align: 'center' });
    expect(chapters[1].words).toBe(5);
  });

  it('sin estilos de título, reconoce líneas como "Capítulo 3" o "Prólogo"', () => {
    const chapters = detectChapters([
      { kind: 'p', text: 'Prólogo' }, { kind: 'p', text: 'Había una vez.' },
      { kind: 'p', text: 'Capítulo 1: La mudanza' }, { kind: 'p', text: 'Llegamos tarde.' },
    ], 'manuscript', '');
    expect(chapters.map((c) => c.title)).toEqual(['Prólogo', 'Capítulo 1: La mudanza']);
  });

  it('en modo capítulo, el primer título es el título y lo demás es contenido', () => {
    const [only, ...rest] = detectChapters([
      { kind: 'h', level: 1, text: 'El 4B' }, { kind: 'p', text: 'Texto.' }, { kind: 'h', level: 2, text: 'Escena 2' }, { kind: 'p', text: 'Más.' },
    ], 'chapter', 'archivo');
    expect(rest).toHaveLength(0);
    expect(only.title).toBe('El 4B');
    expect(only.content).toHaveLength(3);
  });

  it('sin títulos en modo capítulo, usa el nombre del archivo', () => {
    expect(detectChapters([{ kind: 'p', text: 'Texto.' }], 'chapter', 'Mi capítulo')[0].title).toBe('Mi capítulo');
  });
});

describe('archivos', () => {
  it('lee los títulos de un .docx (estilo Heading 1)', async () => {
    const file = docx([
      { style: 'Heading1', text: 'Capítulo 1' }, { text: 'Primera línea.', bold: true },
      { style: 'Heading1', text: 'Capítulo 2' }, { text: 'Segunda.' },
    ]);
    expect(sniff(file)).toBe('docx');
    const chapters = detectChapters(await readDocx(file), 'manuscript', '');
    expect(chapters.map((c) => c.title)).toEqual(['Capítulo 1', 'Capítulo 2']);
    expect(chapters[0].content[0]).toEqual({ type: 'p', text: 'Primera línea.', marks: [[0, 14, 'b']] });
  });

  it('lee un EPUB en orden de lectura y, sin títulos, corta por archivo', () => {
    const file = Buffer.from(zipSync({
      mimetype: strToU8('application/epub+zip'),
      'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'),
      'OEBPS/content.opf': strToU8('<package><manifest><item id="a" href="Text/a.xhtml"/><item id="b" href="Text/b.xhtml"/></manifest><spine><itemref idref="b"/><itemref idref="a"/></spine></package>'),
      'OEBPS/Text/a.xhtml': strToU8('<html><head><title>x</title></head><body><p>Segundo archivo.</p></body></html>'),
      'OEBPS/Text/b.xhtml': strToU8('<html><body><p>Primer archivo.</p></body></html>'),
    }));
    expect(sniff(file)).toBe('epub');
    const chapters = detectChapters(readEpub(file), 'manuscript', '');
    expect(chapters.map((c) => (c.content[0] as { text: string }).text)).toEqual(['Primer archivo.', 'Segundo archivo.']);
  });

  it('rechaza lo que no es Word ni EPUB, aunque diga .docx', () => {
    expect(() => sniff(Buffer.from('%PDF-1.7 hola'))).toThrow(/no es un documento de Word/);
  });
});
