-- Al eliminar una cuenta, sus comentarios se quedan como de "Usuario eliminado" (autor vacío)
-- en lugar de borrarse con sus respuestas. Solo cambia la columna author_id de comments.
ALTER TABLE "comments" DROP CONSTRAINT "comments_author_id_profiles_id_fk";
--> statement-breakpoint
ALTER TABLE "comments" ALTER COLUMN "author_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "comments" ADD CONSTRAINT "comments_author_id_profiles_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;