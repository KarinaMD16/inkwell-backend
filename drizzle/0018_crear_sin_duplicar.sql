ALTER TABLE "chapters" ADD COLUMN "request_id" uuid;--> statement-breakpoint
ALTER TABLE "stories" ADD COLUMN "request_id" uuid;--> statement-breakpoint
CREATE UNIQUE INDEX "chapters_story_request" ON "chapters" USING btree ("story_id","request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stories_author_request" ON "stories" USING btree ("author_id","request_id");