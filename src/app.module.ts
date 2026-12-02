import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AdminController } from './admin/admin.controller.js';
import { AdminService } from './admin/admin.service.js';
import { AuthModule } from './auth/auth.module.js';
import { ErrorsFilter } from './common/errors.filter.js';
import { ENV, type Env } from './config/env.js';
import { DbModule } from './db/db.module.js';
import { BlockedTagsController } from './discovery/blocked-tags.controller.js';
import { DiscoveryController } from './discovery/discovery.controller.js';
import { DiscoveryService } from './discovery/discovery.service.js';
import { TagsController } from './discovery/tags.controller.js';
import { HealthController } from './health/health.controller.js';
import { LibraryController } from './library/library.controller.js';
import { FollowsController } from './social/follows.controller.js';
import { FollowsService } from './social/follows.service.js';
import { ChapterCommentsController, CommentsController } from './reading/comments.controller.js';
import { CommentsService } from './reading/comments.service.js';
import { ListsController } from './reading/lists.controller.js';
import { NotificationsController } from './reading/notifications.controller.js';
import { NotificationsService } from './reading/notifications.service.js';
import { ListsService } from './reading/lists.service.js';
import { PublicListsController } from './reading/public-lists.controller.js';
import { ReadingPrefsController } from './reading/reading-prefs.controller.js';
import { ReadingPrefsService } from './reading/reading-prefs.service.js';
import { AccountsService } from './me/accounts.service.js';
import { MeController } from './me/me.controller.js';
import { MeService } from './me/me.service.js';
import { ProfilesController } from './me/profiles.controller.js';
import { MyStoriesController } from './stories/my-stories.controller.js';
import { ImportController } from './stories/import/import.controller.js';
import { ImportService } from './stories/import/import.service.js';
import { StoriesController } from './stories/stories.controller.js';
import { ChapterVersionsService } from './stories/chapter-versions.service.js';
import { ChaptersService } from './stories/chapters.service.js';
import { MyStoriesService } from './stories/my-stories.service.js';
import { StoriesService } from './stories/stories.service.js';
import { StoryImagesService } from './stories/story-images.service.js';
import { S3Storage, STORAGE } from './storage/storage.js';

@Module({
  imports: [
    DbModule,
    AuthModule,
    // Límite de peticiones por IP (regla 8). Vive en la memoria de cada proceso: con varias
    // instancias, cada una cuenta por su lado. Si crece, se pasa a Redis sin tocar los controladores.
    ThrottlerModule.forRootAsync({
      inject: [ENV],
      useFactory: (env: Env) => ({
        throttlers: [{ ttl: 60_000, limit: env.RATE_LIMIT_PER_MINUTE }],
        // Las pruebas automáticas hacen cientos de peticiones seguidas desde la misma IP.
        skipIf: () => process.env.NODE_ENV === 'test',
      }),
    }),
  ],
  controllers: [HealthController, MeController, BlockedTagsController, ProfilesController, DiscoveryController, StoriesController, MyStoriesController, ImportController, TagsController, LibraryController, ReadingPrefsController, ListsController, PublicListsController, FollowsController, ChapterCommentsController, CommentsController, NotificationsController, AdminController],
  providers: [
    MeService,
    ReadingPrefsService,
    ListsService,
    FollowsService,
    CommentsService,
    NotificationsService,
    StoriesService,
    MyStoriesService,
    StoryImagesService,
    ChaptersService,
    ImportService,
    ChapterVersionsService,
    DiscoveryService,
    AccountsService,
    AdminService,
    { provide: STORAGE, useClass: S3Storage },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_FILTER, useClass: ErrorsFilter },
  ],
})
export class AppModule {}
