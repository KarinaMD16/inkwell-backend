# Inkwell — flujo de escritura y modelo de datos (16 nov. 2026)

Decisiones tomadas al construir "crear, escribir, borradores y publicar". Complementa `docs/inkwell-contexto.md`.

## Flujo
1. **Escribir** en la navegación es un menú con dos caminos: *Mis historias* (`/escribir`) y *Nueva historia* (`/escribir/nueva`).
2. **Nueva historia** crea solo la carcasa del libro (título, gancho, sinopsis, tipo, géneros, etiquetas, clasificación, portada). Botón: "Crear borrador".
3. **Trabajar en la historia** (`/escribir/<slug>`): resumen (portada, título, sinopsis, género), estado (En curso / En pausa / Completa), capítulos con su estado y orden (arrastrar con la manija, o subir/bajar en "⋯"), nuevo capítulo, importar capítulos, y "Con cuidado" (esconder o eliminar la historia). Los detalles completos se editan en "Editar detalles".
4. **Editor** (`/editor/<slug>?cap=<id>`): una sola hoja tipo Word (TipTap). Negrita, cursiva, subrayado, alineación, deshacer/rehacer. Las plantillas (chat, post, ficha, interludio) se insertan como tarjetas donde está el cursor. Autoguardado en la cuenta cada 2 s para borradores; un capítulo publicado solo cambia con "Guardar cambios".
5. **Publicar**: por capítulo (ya o programado). La historia queda publicada al publicar su primer capítulo; despublicar un capítulo lo devuelve a borrador.

**Importar capítulos** (botón «Importar» en el índice): se elige si se trae un capítulo o el manuscrito entero, y desde dónde (Google Docs con el enlace público, Word .docx o EPUB). La API lee el archivo (`POST /me/stories/:slug/import/file` o `/import/google`), toma solo texto, negrita, cursiva, subrayado y alineación, y usa los títulos del archivo: en un capítulo, el primero es su título; en un manuscrito, el nivel de título que más se repite corta los capítulos (si no hay estilos de título, reconoce líneas como «Capítulo 3» o «Prólogo»; un EPUB sin títulos se corta por sus archivos). Nada se guarda hasta confirmar: el manuscrito se revisa en una pantalla completa con la vista previa entera, el índice de capítulos a la izquierda, una barra de desplazamiento con marcas por capítulo, títulos editables, «Cortar aquí» entre párrafos, «Unir con el anterior» e «Incluir». Se guarda como borradores, por tandas (`POST /import/chapters` con `from`, idempotente), con un panel de avance abajo.

**Posts de red social** (2 dic. 2026; «Insertar» → «Post con imagen» o «Post de texto»): bloque `post` con `variant` (`imagen` o `texto`; sin dato, texto, como los posts de antes), `author` (usuario sin «@»), `name`, `date` (texto libre: «hace 2 h», «14 de febrero»), `text` (en el de imagen, el pie de foto), `image` y `alt` (solo imagen), `likes` (total), `likedBy` (nombres, hasta 30) y `comments` (`{ who, text }`, hasta 300; en el de texto se llaman «respuestas»). La imagen se sube aparte (`POST /me/stories/:slug/images`, cuadrada 1080×1080 WebP, sin metadatos) y al guardar el capítulo la API solo acepta imágenes de `posts/<id de la historia>/` en nuestro almacenamiento. Las redes reales son referencia de estructura, no de diseño: el aspecto es de Inkwell (borde de tinta, la fecha como estampa, los me gusta como gotas de tinta, marcapáginas coral en el de imagen, la nota sobre arena con las respuestas unidas por la línea punteada de las fichas). En el lector, el de imagen muestra 2 comentarios y el de texto 3, con «Ver los N…» para el resto.

## Modelo de datos
- `stories`: `kind` (Original, Fanfic, Poesía, No ficción), `genre` + `subgenres` (hasta 2), `fandom` (solo fanfic), `relation`, `characters`, `tropes`, `warnings`, `free_tags`, `rating`, `status`, `license`, `language`, `search_text`.
- `tags` (catálogo por categoría: genero, fandom, personaje, relacion, tropo, advertencia, libre; `slug` sin tildes ni mayúsculas; `uses` = historias visibles que la usan) y `story_tags`. Las etiquetas se guardan dos veces a propósito: como texto en la historia (mostrar sin joins) y normalizadas (filtrar incluir/excluir, autocompletar). Las escribe solo `stories/tagging.ts`.
- Búsqueda: índice GIN sobre `to_tsvector('simple', search_text)`; sin tildes y por prefijo.
- `chapters`: `title_style`, `words`, `updated_at`; `published_at` null = borrador, futura = programado. Quien lee ve una numeración que cuenta solo lo publicado.
- Post: ver «Posts de red social» arriba.
- Párrafo: `{ type: "p", text, align?, marks? }` con `marks` = `[inicio, fin, "b"|"i"|"u"]`. El texto plano queda aparte del formato.
- Una historia es visible si `published` y tiene al menos un capítulo publicado.

## Pendiente
Sinónimos de etiquetas, conectar los filtros de Explorar a `tags`/`exclude` de la API, comentarios, estadísticas por capítulo.
