# Inkwell — Pendientes por bloque

> Hallazgos de las revisiones del frontend y del backend (23–24 nov. 2026) que quedaron fuera del bloque de cuentas y seguridad. Se corrigen cuando se trabaje cada bloque. Al cerrar uno, se borra de aquí.

## Permisos y contenido (bloque siguiente)
- **Contenido +18 por edad (regla 17):** la API no filtra por clasificación; las historias +18 le llegan a cualquiera. Filtrar en el servidor según la edad de la cuenta (sin cuenta y 13–15: todo público y +13; 16–17: +16; +18 solo mayores que lo activen) en lista, ficha, índice y capítulo. El interruptor "Mostrar +16 y +18" de Ajustes debe guardarse en el perfil (hoy vive en el navegador y nada lo usa). El front solo puede cachear públicamente lo apto para todos.
- **Repisa:** `PUT /me/library/:slug` acepta historias no publicadas o escondidas, y la repisa muestra su título y portada. Solo debe aceptar historias visibles.
- **403 → 404:** gestionar una historia ajena responde 403 y confirma que existe; debe ser 404.
- **Idempotencia al crear:** un doble clic o un reintento en "crear historia" o "nuevo capítulo" crea `titulo-2` o un capítulo duplicado. Dos capítulos agregados a la vez chocan con el índice único (ahora el filtro de errores responde 409, pero el capítulo no se crea).
- **Transacción:** guardar un capítulo actualiza el capítulo y la fecha de la historia en dos pasos.
- **Ordenar el código:** `LibraryController` y `ProfilesController` consultan la base sin servicio; `StoriesService` (378 líneas) mezcla lectura pública, gestión, portadas y capítulos; `forget()` está copiado en `MeService` y `StoriesService`.

## Moderación (después)
- Regla 18: reportes, bloqueos entre usuarios y registro de acciones de moderación.

## Cuentas (después)
- Verificación en dos pasos (2FA) con app de autenticación, opcional en Ajustes.

## Lectura y lector
- **Votar, compartir y repisa (listo):** el voto trae su estado real (`GET /stories/:slug/chapters/:n/vote`), muestra espera y avisa si falla; compartir copia el enlace y avisa "Enlace copiado" donde no hay menú del sistema (`inkwell/src/lib/share.ts`); el botón de la repisa muestra espera y explica el motivo del error.
- **Repisa (decidido):** abrir un capítulo ya no guarda la historia en la repisa. A la repisa solo se entra con el botón "Poner en mi repisa"; el lector solo actualiza el capítulo por el que vas si la historia ya estaba guardada (`PATCH /me/library/:slug`).

## Comentarios
- **Id por párrafo (listo, punto de contacto con comentarios):** cada bloque del capítulo (párrafo o plantilla) trae `id`, único dentro del capítulo y estable al editar, mover, deshacer y restaurar versiones (ver `inkwell-backend/src/stories/block-ids.ts` y `inkwell/src/lib/editorSchema.ts`). Los comentarios por párrafo se anclan a `(chapter_id, block_id)`. Si el párrafo se borra, el id desaparece del capítulo: decidir qué pasa con sus comentarios (p. ej., mostrarlos como "comentarios del capítulo"). El contador `comments` del tipo `Block` en la web no viene de la API: debe salir de la tabla de comentarios.
- "Comentar" y el contador de comentarios por párrafo mandan a `/registro` aunque ya tengas sesión. Se arregla cuando existan los comentarios.

## Explorar y búsqueda
- Explorar descarga todas las historias y filtra en el navegador: no escala. Conectar los filtros a `tags`/`exclude` de la API con paginación.
- **Etiquetas bloqueadas** (Ajustes) dice "no aparecen en tus resultados", pero ningún filtro las usa. Además solo vive en el navegador.

## Notificaciones
- Los interruptores de Ajustes se guardan en el navegador, pero nada los lee.
- La pantalla Novedades se quedó sin contenido de ejemplo: mostrar un estado vacío real hasta que la API tenga notificaciones.

## Biblioteca y listas
- Las listas de lectura no existen todavía en la API (se quitó la lista de ejemplo).

## Importar capítulos
- Las imágenes del archivo no se importan (solo texto y formato básico).
- Google Docs solo funciona con documentos compartidos como «Cualquier persona con el enlace»; no hay inicio de sesión con Google para documentos privados.
- Formatos sin soporte: .doc antiguo, .odt, .pdf, .txt.
- La vista previa pinta el manuscrito entero de una vez: con manuscritos muy largos (más de ~300 000 palabras) puede tardar en abrir; si pasa, virtualizar la lista.
- Al arrastrar un capítulo en el índice, la lista no se desplaza sola al llegar al borde de la pantalla.

## Plantilla de post de red social
- Las imágenes de los posts se borran al eliminar la historia o la cuenta (todo `posts/<historia>/`), pero no al quitarlas de un capítulo (pueden seguir en el historial de versiones). Falta una limpieza que borre las que ya no use ningún capítulo ni versión.
- Las imágenes de los posts todavía no entran al flujo de reportes.
- Los avatares de los usuarios del post son la inicial con color; si se quiere, se podría tomar la foto del personaje cuando exista el reparto con fichas.

## Moodboard musical
- "Abrir en Lyric Island" está deshabilitado sin explicar por qué ni cuándo estará.

## Interfaz en general
- **Errores:** no hay ningún `error.tsx`; si la API se cae, la página muestra el error genérico de Next, en inglés y sin el diseño de Inkwell.
- **Errores en inglés:** `ProfileEditor` y `ImageCropper` muestran `err.message` tal cual cuando no hay conexión ("Failed to fetch"). (`api.ts` ya da mensajes en español por código HTTP.)
- **Estado de espera:** `Btn` no tiene variante de "cargando"; cada pantalla lo resuelve a su manera.
- **DRY:** ya existe `FieldMsg` compartido en `ui.tsx` (lo usan ProfileEditor, la bienvenida y Ajustes), pero `Field` de AuthForm y `NewChapterButton` siguen con su propia versión. Unificar.
