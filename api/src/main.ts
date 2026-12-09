import 'reflect-metadata';
import 'dotenv/config';
import {
  BadRequestException, Body, CanActivate, Controller, ExecutionContext, ForbiddenException, Get, HttpCode, Inject,
  Injectable, Logger, Module, Param, Patch, Post, Req, Res, UnauthorizedException, UploadedFiles, UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FilesInterceptor } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { categories, folders, reportMetadataPolicy, routing } from './domain';
import { Documents, maxFileSize, type Upload } from './documents';
import { highlightDebugEvent } from './evidence';
import { docxText, extractionDebugEnabled } from './extractor';
import { authRequired, supabase } from './store';

type StaffRequest = Request & { actor: string };

@Injectable()
class StaffGuard implements CanActivate {
  async canActivate(context: ExecutionContext) {
    const http = context.switchToHttp();
    const request = http.getRequest<StaffRequest>();
    http.getResponse<Response>().setHeader('Cache-Control', 'private, no-store');
    const token = request.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
    if (!authRequired() && !token) {
      request.actor = 'Local receptionist';
      return true;
    }
    if (!token || !supabase) throw new UnauthorizedException('Sign in to open the practice workspace.');
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data.user) throw new UnauthorizedException('Sign in again to access the workspace.');
    if (!['receptionist', 'admin'].includes(data.user.app_metadata.samantha_role)) {
      throw new ForbiddenException('Your account does not have filing workspace access.');
    }
    request.actor = data.user.email ?? data.user.id;
    return true;
  }
}

function validate<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestException(result.error.issues[0].message);
  return result.data;
}

const id = z.string().uuid();
const ids = z.array(id).min(1).max(100);
const folder = z.enum(folders);
const batch = z.object({ ids });

@Controller()
class HealthController {
  @Get('health')
  health() { return { status: 'ok' }; }
}

@UseGuards(StaffGuard)
@Controller('api')
class WorkspaceController {
  constructor(@Inject(Documents) private readonly documents: Documents) {}

  @Get('workspace')
  async workspace() {
    await this.documents.refreshHosted();
    return {
      ...this.documents.directory(), folders,
      categories: categories.map(name => ({ name, ...routing(name)!, reportMetadata: reportMetadataPolicy(name) })),
      extractionAvailable: Boolean(process.env.OPENAI_API_KEY),
      highlightDebug: extractionDebugEnabled(),
    };
  }

  @Get('documents')
  async list() {
    await this.documents.refreshHosted();
    return this.documents.list();
  }

  @Post('documents/upload')
  @UseInterceptors(FilesInterceptor('files', 8, { limits: { fileSize: maxFileSize, fields: 1 } }))
  upload(@UploadedFiles() files: Upload[], @Body('folder') value: unknown, @Req() request: StaffRequest) {
    return this.documents.upload(files ?? [], request.actor, validate(folder.optional(), value));
  }

  @Post('documents/file')
  file(@Body() body: unknown, @Req() request: StaffRequest) {
    return this.documents.bulkFile(validate(batch, body).ids, request.actor);
  }

  @Post('documents/auto-bulk-import')
  autoBulkImport(@Req() request: StaffRequest) {
    return this.documents.autoBulkImport(request.actor);
  }

  @Patch('documents/folder')
  async setFolder(@Body() body: unknown, @Req() request: StaffRequest) {
    const fields = validate(batch.extend({ folder }), body);
    await this.documents.setFolder(fields.ids, fields.folder, request.actor);
    return { updated: true };
  }

  @Post('documents/merge')
  async merge(@Body() body: unknown, @Req() request: StaffRequest) {
    return { id: await this.documents.merge(validate(batch, body).ids, request.actor) };
  }

  @Get('documents/:id/content')
  async content(@Param('id') key: string, @Res() response: Response) {
    const { document, content } = await this.documents.file(validate(id, key));
    response.set({
      'Content-Type': document.mime,
      'Content-Disposition': "inline; filename*=UTF-8''" + encodeURIComponent(document.name),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    }).send(content);
  }

  @Get('documents/:id/text')
  async text(@Param('id') key: string) {
    const { document, content } = await this.documents.file(validate(id, key));
    if (!document.mime.includes('wordprocessingml')) throw new BadRequestException('Text preview is available for DOCX documents.');
    return { text: (await docxText(content)).slice(0, 150_000) };
  }

  @Get('documents/:id/identity-highlights')
  highlights(@Param('id') key: string) { return this.documents.highlights(validate(id, key)); }

  @Post('documents/:id/highlight-debug')
  @HttpCode(204)
  highlightDebug(@Param('id') key: string, @Body() body: unknown) {
    if (extractionDebugEnabled()) this.documents.logHighlight(validate(id, key), validate(highlightDebugEvent, body));
  }

  @Post('documents/:id/approve')
  approve(@Param('id') key: string, @Body() body: unknown, @Req() request: StaffRequest) {
    const fields = validate(z.object({ revision: z.number().int().nonnegative(), fields: z.unknown(), importNow: z.boolean().optional() }), body);
    return this.documents.approve(validate(id, key), fields.fields, fields.revision, request.actor, fields.importNow);
  }

  @Post('documents/:id/retry')
  async retry(@Param('id') key: string, @Req() request: StaffRequest) {
    await this.documents.retry(validate(id, key), request.actor);
    return { queued: true };
  }

  @Post('documents/:id/trash')
  async trash(@Param('id') key: string, @Req() request: StaffRequest) {
    await this.documents.recycle(validate(id, key), request.actor);
    return { recycled: true };
  }

  @Post('documents/:id/restore')
  async restore(@Param('id') key: string, @Req() request: StaffRequest) {
    await this.documents.restore(validate(id, key), request.actor);
    return { restored: true };
  }

  @Post('documents/:id/split')
  split(@Param('id') key: string, @Body() body: unknown, @Req() request: StaffRequest) {
    const ranges = validate(z.object({ ranges: z.string().max(400) }), body).ranges;
    return this.documents.split(validate(id, key), ranges, request.actor);
  }
}

@Module({
  controllers: [HealthController, WorkspaceController],
  providers: [Documents, StaffGuard],
})
class AppModule {}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const origins = (process.env.UI_ORIGINS ?? 'http://localhost:3000,http://127.0.0.1:3000').split(',').map(origin => origin.trim());
  app.enableCors({ origin: origins, methods: ['GET', 'POST', 'PATCH'], allowedHeaders: ['Content-Type', 'Authorization'] });
  app.enableShutdownHooks();
  await app.listen(Number(process.env.PORT ?? 4000), process.env.SAMANTHA_BIND_HOST ?? '127.0.0.1');
  if (extractionDebugEnabled()) Logger.log('Local logging is enabled for the eight filing fields and source highlight results.', 'Extraction');
}

void bootstrap();
