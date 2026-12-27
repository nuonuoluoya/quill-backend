import 'reflect-metadata';
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  Module,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  type INestApplication,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiTags,
  DocumentBuilder,
  SwaggerModule,
} from '@nestjs/swagger';
import express, { type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { Database } from './db.js';
import { AuthService, signedIn } from './auth.js';
import { BooksService, equal, sign } from './books.js';
import { ProgressService } from './progress.js';
import { FavoritesService, favoriteRequest } from './favorites.js';
import { Fault } from './errors.js';
import { Storage, byteRange } from './storage.js';
import { AudioRendererBusy, ClipCache, renderSentence, type Segment } from './audio-renderer.js';
import { config, production } from './config.js';
import { contentTypes } from '../contracts/src/index.js';
import { completeContract } from './api-contract.js';
export class Services {
  auth: AuthService;
  books: BooksService;
  progress: ProgressService;
  favorites: FavoritesService;
  constructor(
    public db: Database,
    public storage: Storage,
  ) {
    this.auth = new AuthService(db);
    this.books = new BooksService(db);
    this.progress = new ProgressService(db);
    this.favorites = new FavoritesService(db);
  }
}
const bodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['code'],
  properties: { code: { type: 'string', maxLength: 512 } },
};
@ApiTags('Pidan Vocal v1')
@ApiBearerAuth()
@Controller('v1')
class ApiController {
  constructor(@Inject(Services) private s: Services) {}
  @Post('auth/wechat')
  @ApiBody({ schema: bodySchema })
  @ApiOperation({ summary: '微信 code 换业务会话' })
  async login(@Body() body: unknown) {
    const p = z
      .object({ code: z.string().min(1).max(512) })
      .strict()
      .safeParse(body);
    if (!p.success) throw new Fault(400, 'LOGIN_CODE_INVALID', '登录凭证无效');
    return this.s.auth.login(p.data.code);
  }
  @Delete('auth/session') async logout(@Headers('authorization') h: string) {
    signedIn(await this.s.auth.identity(h));
    return this.s.auth.logout(h);
  }
  @Get('me') async me(@Headers('authorization') h?: string) {
    return { id: signedIn(await this.s.auth.identity(h)) };
  }
  @Get('books') async list(
    @Headers('authorization') h: string | undefined,
    @Query() q: Record<string, string>,
    @Headers('x-quill-capabilities') capabilities?: string,
  ) {
    const parsed = z
      .object({
        audience: z.enum(['sample', 'member']).default('sample'),
        contentType: z.enum(contentTypes).optional(),
        limit: z.coerce.number().int().min(1).max(50).default(20),
        cursor: z.string().max(2048).optional(),
      })
      .strict()
      .safeParse(q);
    if (!parsed.success) throw new Fault(400, 'INVALID_REQUEST', '书架查询参数无效');
    return this.s.books.list(
      await this.s.auth.identity(h),
      parsed.data.audience,
      parsed.data.limit,
      parsed.data.cursor,
      parsed.data.contentType,
      supportsReviewAudio(capabilities),
    );
  }
  @Get('books/:bookId') async book(
    @Headers('authorization') h: string | undefined,
    @Param('bookId') b: string,
    @Headers('x-quill-capabilities') capabilities?: string,
  ) {
    return this.s.books.current(b, await this.s.auth.identity(h), supportsReviewAudio(capabilities));
  }
  @Get('books/:bookId/builds/:buildId') async snapshot(
    @Headers('authorization') h: string | undefined,
    @Param() p: any,
    @Headers('x-quill-capabilities') capabilities?: string,
  ) {
    return this.s.books.snapshot(p.bookId, p.buildId, await this.s.auth.identity(h), supportsReviewAudio(capabilities));
  }
  @Get('books/:bookId/builds/:buildId/chapters/:chapterId') async chapter(
    @Headers('authorization') h: string | undefined,
    @Param() p: any,
    @Headers('x-quill-capabilities') capabilities?: string,
  ) {
    return this.s.books.chapter(p.bookId, p.buildId, p.chapterId, await this.s.auth.identity(h), supportsReviewAudio(capabilities));
  }
  @Post('books/:bookId/builds/:buildId/sentences/:sentenceId/playback') async sentencePlay(
    @Headers('authorization') h: string | undefined,
    @Param() p: any,
  ) {
    return this.s.books.playback(
      p.bookId,
      p.buildId,
      p.sentenceId,
      'sentence',
      await this.s.auth.identity(h),
    );
  }
  @Post('books/:bookId/builds/:buildId/chapters/:chapterId/playback') async chapterPlay(
    @Headers('authorization') h: string | undefined,
    @Param() p: any,
  ) {
    return this.s.books.playback(
      p.bookId,
      p.buildId,
      p.chapterId,
      'chapter',
      await this.s.auth.identity(h),
    );
  }
  @Get('me/progress/:bookId') async getProgress(
    @Headers('authorization') h: string,
    @Param('bookId') b: string,
    @Query('textRevision') r: string,
  ) {
    if (!r || r.length > 512) throw new Fault(400, 'INVALID_REQUEST', '正文版本无效');
    return this.s.progress.get(signedIn(await this.s.auth.identity(h)), b, r);
  }
  @Put('me/progress/:bookId') async put(
    @Headers('authorization') h: string,
    @Param('bookId') b: string,
    @Body() body: unknown,
  ) {
    return this.s.progress.mutate(signedIn(await this.s.auth.identity(h)), b, body);
  }
  @Post('me/progress/:bookId/reset') async reset(
    @Headers('authorization') h: string,
    @Param('bookId') b: string,
    @Body() body: unknown,
  ) {
    return this.s.progress.mutate(signedIn(await this.s.auth.identity(h)), b, body, true);
  }
  private favorite<T>(h:string|undefined,work:(user:string)=>Promise<T>) {
    return favoriteRequest(async()=>work(signedIn(await this.s.auth.identity(h))));
  }
  @Get('me/favorites') async favorites(@Headers('authorization') h:string|undefined,@Query() q:Record<string,string>,@Headers('x-quill-capabilities') capabilities?:string) {
    return this.favorite(h,user=>this.s.favorites.list(user,q,supportsReviewAudio(capabilities)));
  }
  @Get('me/favorites/:favoriteId') async favoriteItem(@Headers('authorization') h:string|undefined,@Param('favoriteId') id:string,@Headers('x-quill-capabilities') capabilities?:string) {
    return this.favorite(h,user=>this.s.favorites.get(user,id,supportsReviewAudio(capabilities)));
  }
  @Put('me/favorites') async addFavorite(@Headers('authorization') h:string|undefined,@Body() body:unknown) {
    return this.favorite(h,user=>this.s.favorites.put(user,body));
  }
  @Delete('me/favorites/:favoriteId') async removeFavorite(@Headers('authorization') h:string|undefined,@Param('favoriteId') id:string,@Body() body:unknown) {
    return this.favorite(h,user=>this.s.favorites.delete(user,id,body));
  }
  @Post('me/favorites/status') @HttpCode(200) async favoriteStatus(@Headers('authorization') h:string|undefined,@Body() body:unknown) {
    return this.favorite(h,user=>this.s.favorites.status(user,body));
  }
  @Get('health/live') live() {
    return { status: 'ok' };
  }
  @Get('health/ready') async ready(@Headers('authorization') h: string) {
    if (production && (!process.env.READY_TOKEN || h !== `Bearer ${process.env.READY_TOKEN}`))
      throw new Fault(403, 'BOOK_FORBIDDEN', '禁止访问');
    try {
      // Even an existing standalone sentence now resolves through the mixed
      // playback query. Check both relations with the runtime role before traffic.
      await this.s.db.query(
        `SELECT s.audio_id, s.sentence_id, s.start_seconds, s.end_seconds, s.duration,
                s.leading_silence, s.trailing_silence, a.object_key, a.bytes, a.hash
         FROM audio_segments s JOIN audio_sources a USING (book_id,build_id,chapter_id) LIMIT 0`,
      );
    } catch {
      throw new Fault(503, 'SERVICE_UNAVAILABLE', '服务未就绪');
    }
    return { status: 'ready' };
  }
}
function supportsReviewAudio(value?: string) {
  return typeof value === 'string' && value.split(',').some(token => token.trim() === 'review-audio-v1');
}

export async function createApp(db = new Database(), storage = new Storage(), migrate = !production) {
  if (migrate) await db.migrate();
  const services = new Services(db, storage);
  @Module({ controllers: [ApiController], providers: [{ provide: Services, useValue: services }] })
  class AppModule {}
  const app = await NestFactory.create(AppModule, { logger: false, bodyParser: false });
  if (config.trustedProxy) app.getHttpAdapter().getInstance().set('trust proxy', config.trustedProxy);
  app.enableCors({ origin: config.corsOrigin, credentials: false });
  app.use((req: Request, res: Response, next: () => void) => {
    const start = Date.now();
    res.locals.requestId = randomUUID();
    res.setHeader('X-Request-Id', res.locals.requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    if (req.path.toLowerCase().startsWith('/v1/books') || req.path.toLowerCase().startsWith('/v1/me/favorites')) res.vary('X-Quill-Capabilities');
    if (process.env.REQUEST_LOG === '1')
      res.on('finish', () =>
        console.log(
          JSON.stringify({
            requestId: res.locals.requestId,
            method: req.method,
            route: req.route?.path || 'unmatched',
            status: res.statusCode,
            durationMs: Date.now() - start,
          }),
        ),
      );
    next();
  });
  const buckets = new Map<string, { until: number; n: number }>();
  app.use((req: Request, res: Response, next: () => void) => {
    const t = Date.now();
    for (const [k, v] of buckets) if (v.until < t) buckets.delete(k);
    // Express routes are case-insensitive and accept one trailing slash.
    const path = req.path.toLowerCase().replace(/\/$/, '');
    if ((req.method === 'GET' || req.method === 'HEAD') &&
      (path === '/v1/health/live' || path === '/v1/health/ready')) return next();
    const category = path === '/v1/auth/wechat'
        ? 'login'
        : path.startsWith('/media/')
          ? 'media'
          : 'api',
      cap = category === 'login' ? 20 : category === 'media' ? 1800 : 600;
    const key = `${req.ip}:${category}`,
      b = buckets.get(key) || { until: t + 60000, n: 0 };
    b.n++;
    buckets.set(key, b);
    if (b.n > cap) {
      res.setHeader('Retry-After', Math.ceil((b.until - t) / 1000));
      res.status(429).json({
        error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后重试', details: {} },
        requestId: res.locals.requestId,
      });
      return;
    }
    next();
  });
  app.use('/v1/me/progress', express.json({ limit: '4kb' }));
  app.use(express.json({ limit: '64kb' }));
  const http = app.getHttpAdapter().getInstance();
  const clips = new ClipCache();
  http.all('/media/:audioId', async (req: Request, res: Response) => {
    const error = (status: number, code: string, message: string) =>
      res
        .status(status)
        .json({ error: { code, message, details: {} }, requestId: res.locals.requestId });
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        return error(405, 'INVALID_REQUEST', '请求方法不支持');
      }
      const id = String(req.params.audioId),
        exp = Number(req.query.exp),
        sig = String(req.query.sig || '');
      if (
        !/^[a-f0-9]{64}$/.test(id) ||
        !Number.isSafeInteger(exp) ||
        exp <= Date.now() / 1000 ||
        !equal(sig, sign(`media:${id}:${exp}`))
      )
        return error(403, 'MEDIA_FORBIDDEN', '音频链接已失效');
      // A private source never gets its own public route. Resolve only signed,
      // immutable audio IDs, including on a cache hit or a HEAD.
      const asset = (await db.query(
        'SELECT object_key,bytes FROM audio_assets WHERE audio_id=$1', [id])).rows[0];
      let clip: Buffer | undefined;
      if (!asset) {
        const source = (await db.query<Segment & { object_key: string; bytes: string; hash: string; shared: boolean }>(
          `SELECT s.start_seconds,s.end_seconds,s.leading_silence,s.trailing_silence,
                  a.object_key,a.bytes,a.hash,
                  EXISTS (SELECT 1 FROM audio_assets x WHERE x.object_key=a.object_key
                    AND x.kind='chapter' AND x.book_id=a.book_id AND x.build_id=a.build_id
                    AND x.chapter_id=a.chapter_id) AS shared
           FROM audio_segments s
           JOIN audio_sources a USING (book_id,build_id,chapter_id) WHERE s.audio_id=$1`, [id])).rows[0];
        if (!source) return error(404, 'MEDIA_NOT_FOUND', '音频不存在');
        clip = await clips.get(id, () =>
          storage.withSource(source.object_key, Number(source.bytes), source.hash,
            path => renderSentence(path, source, source.shared ? source.hash : undefined)));
      } else if ((await storage.size(asset.object_key)) !== Number(asset.bytes))
        return error(503, 'SERVICE_UNAVAILABLE', '音频暂不可用');
      const size = clip?.length ?? Number(asset.bytes);
      const range =
        req.method === 'HEAD' ? { status: 200 as const } : byteRange(req.headers.range, size);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', 'audio/mpeg');
      if (range.status === 416) {
        res.setHeader('Content-Range', `bytes */${size}`);
        return res.status(416).end();
      }
      if (range.status === 400) return error(400, 'INVALID_REQUEST', '无效字节区间');
      const partial = range.status === 206;
      res.status(range.status);
      res.setHeader('Content-Length', partial ? range.end! - range.start! + 1 : size);
      if (partial) res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
      if (req.method === 'HEAD') return res.end();
      if (clip) {
        res.end(partial ? clip.subarray(range.start!, range.end! + 1) : clip);
        return;
      }
      await pipeline(
        await storage.stream(
          asset.object_key,
          partial ? { start: range.start!, end: range.end! } : undefined,
        ),
        res,
      );
    } catch (cause) {
      if (!res.headersSent) {
        res.removeHeader('Content-Length');
        if (cause instanceof AudioRendererBusy) res.setHeader('Retry-After', '1');
        return error(503, 'SERVICE_UNAVAILABLE', '音频读取失败');
      }
      res.destroy();
    }
  });
  // Keep middleware/parser errors in the same public envelope; never echo raw URL or stack.
  http.use((err: any, _req: Request, res: Response, _next: any) =>
    res.status(err.status === 413 ? 413 : 400).json({
      error: { code: 'INVALID_REQUEST', message: '请求体无效或过大', details: {} },
      requestId: res.locals.requestId,
    }),
  );
  app.useGlobalFilters({
    catch(error: any, host) {
      const res = host.switchToHttp().getResponse<Response>();
      const status =
        error instanceof Fault
          ? error.getStatus()
          : typeof error.getStatus === 'function'
            ? error.getStatus()
            : 500;
      res.status(status).json({
        error: {
          code:
            error instanceof Fault
              ? error.code
              : status === 404
                ? 'NOT_FOUND'
                : 'SERVICE_UNAVAILABLE',
          message: error instanceof Fault ? error.message : '服务暂不可用',
          details: error instanceof Fault ? error.details : {},
        },
        requestId: res.locals.requestId,
      });
    },
  });
  // Response envelope needs the per-request identifier, not a process global.
  app.useGlobalInterceptors({
    intercept(ctx, next) {
      const res = ctx.switchToHttp().getResponse<Response>();
      return next.handle().pipe(map((data) => ({ data, requestId: res.locals.requestId })));
    },
  });
  const document = completeContract(
    SwaggerModule.createDocument(
      app,
      new DocumentBuilder().setTitle('Pidan Vocal API').setVersion('1.3.0').addBearerAuth().build(),
    ),
  );
  if (!production) SwaggerModule.setup('docs', app, document);
  await app.init();
  return { app, db, services, document };
}
import { map } from 'rxjs/operators';
