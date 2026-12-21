import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { MultipartFile } from '@fastify/multipart';
import {
  apiErrorSchema,
  castVoiceBodySchema,
  characterListResponseSchema,
  characterParamsSchema,
  characterSchema,
  expectedStageSchema,
  idParamsSchema,
  lineParamsSchema,
  lineSchema,
  lossSummarySchema,
  noContentSchema,
  previewVoiceBodySchema,
  reviseLineBodySchema,
  scriptDetailSchema,
  scriptListQuerySchema,
  scriptListResponseSchema,
  stageChangedResponseSchema,
  synthesisEstimateSchema,
  updateCharacterBodySchema,
  workspaceIdQuerySchema,
  type Script,
} from '@osvald/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import { env } from '../../config/env.js';
import { BadRequestError } from '../../lib/errors.js';
import { getScriptDetail, listScripts } from '../../services/script.service.js';

/**
 * `/scripts` routes.
 *
 * Every route requires a bearer token. A script belongs to a workspace: its
 * members read it, its editor prepares it, and the role is checked on the
 * server by every command (403 for a member, 404 outside the workspace).
 * The routes are thin: they validate the request and call one command of
 * `ScriptProductionFlow` (`app.scriptFlow`), which answers with the new stage.
 * Uploading streams the PDF to disk first; extraction happens on the worker,
 * never on the request.
 */

interface StoredUpload {
  fileName: string;
  storedPath: string;
}

function titleFromFileName(fileName: string): string {
  const withoutExtension = basename(fileName, extname(fileName)).replace(/[-_]+/g, ' ').trim();
  return withoutExtension.length > 0 ? withoutExtension : 'Untitled script';
}

/**
 * Streams one multipart file part to `uploadDir`, which must already exist.
 *
 * Answers `null` when the plugin abandons the file because a later part broke a
 * limit (a second file): the next step of the caller's loop throws the reason.
 * Nothing may be awaited before the file is piped.
 *
 * TODO(scripts): sniff the `%PDF-` magic bytes, scan for malware, and store in
 * object storage (S3/R2) instead of the local disk. Oversized uploads are
 * rejected by @fastify/multipart (`UPLOAD_MAX_BYTES`) with a 413.
 */
async function storeUpload(part: MultipartFile, uploadDir: string): Promise<StoredUpload | null> {
  const fileName = part.filename.length > 0 ? part.filename : 'script.pdf';
  const looksLikePdf =
    part.mimetype === 'application/pdf' || fileName.toLowerCase().endsWith('.pdf');

  if (!looksLikePdf) {
    part.file.resume();
    throw new BadRequestError(
      `Only PDF files are supported (field "${part.fieldname}", type "${part.mimetype}")`,
    );
  }

  const storedPath = join(uploadDir, `${randomUUID()}.pdf`);

  // `pipeline` on the plugin's own stream can wait for ever once the plugin has
  // destroyed it (all data read, `end` never emitted), so it runs on streams of
  // ours and that case fails them.
  const content = new PassThrough();
  let abandoned = false;
  part.file.once('close', () => {
    if (!part.file.readableEnded) {
      abandoned = true;
      content.destroy(new Error('The upload was abandoned'));
    }
  });
  part.file.pipe(content);

  try {
    await pipeline(content, createWriteStream(storedPath));
  } catch (error) {
    part.file.resume();
    await rm(storedPath, { force: true });
    if (abandoned) {
      return null;
    }
    throw error;
  }

  return { fileName, storedPath };
}

export const scriptRoutes: FastifyPluginAsyncZod = async (app, _opts) => {
  // Every route below needs an identified caller, so the guard is registered
  // once for the whole prefix instead of per route.
  app.addHook('preHandler', app.authenticate);

  app.get(
    '/',
    {
      schema: {
        tags: ['scripts'],
        summary: 'List scripts',
        description: "One workspace's library, newest first. Any member may read it.",
        security: [{ bearerAuth: [] }],
        querystring: scriptListQuerySchema,
        response: {
          200: scriptListResponseSchema,
          401: apiErrorSchema,
          404: apiErrorSchema,
        },
      },
    },
    async (request) => {
      const { limit, offset, workspaceId } = request.query;
      return listScripts(app.db, { limit, offset, workspaceId, userId: request.user.sub });
    },
  );

  app.get(
    '/:id',
    {
      schema: {
        tags: ['scripts'],
        summary: 'Get one script with its scenes, lines and characters',
        security: [{ bearerAuth: [] }],
        params: idParamsSchema,
        response: {
          200: scriptDetailSchema,
          401: apiErrorSchema,
          404: apiErrorSchema,
        },
      },
    },
    async (request) => getScriptDetail(app.db, request.params.id, request.user.sub),
  );

  app.get(
    '/:id/characters',
    {
      schema: {
        tags: ['scripts'],
        summary: 'Cast of one script',
        security: [{ bearerAuth: [] }],
        params: idParamsSchema,
        response: {
          200: characterListResponseSchema,
          401: apiErrorSchema,
          404: apiErrorSchema,
        },
      },
    },
    async (request) => {
      const script = await getScriptDetail(app.db, request.params.id, request.user.sub);
      return { items: script.characters };
    },
  );

  app.patch(
    '/:id/characters/:characterId',
    {
      schema: {
        tags: ['scripts'],
        summary: "Correct a character's gender",
        description:
          'Editor only, while the script is in review or ready. Overrides the detected gender. The value is kept when the script is parsed again.',
        security: [{ bearerAuth: [] }],
        params: characterParamsSchema,
        body: updateCharacterBodySchema,
        response: {
          200: characterSchema,
          400: apiErrorSchema,
          401: apiErrorSchema,
          403: apiErrorSchema,
          404: apiErrorSchema,
          409: apiErrorSchema,
        },
      },
    },
    async (request) => {
      const { character } = await app.scriptFlow.confirmGender(
        { userId: request.user.sub },
        request.params.id,
        request.params.characterId,
        request.body.gender,
        request.body.expectedStage,
      );
      return character;
    },
  );

  app.put(
    '/:id/characters/:characterId/voice',
    {
      schema: {
        tags: ['scripts'],
        summary: "Cast a character's voice",
        description:
          'Editor only, while the script is in review or ready. The voice must be one `GET /tts/voices` lists; `null` clears the casting. Rehearsal on every device then reads the role with it.',
        security: [{ bearerAuth: [] }],
        params: characterParamsSchema,
        body: castVoiceBodySchema,
        response: {
          200: characterSchema,
          400: apiErrorSchema,
          401: apiErrorSchema,
          403: apiErrorSchema,
          404: apiErrorSchema,
          409: apiErrorSchema,
          503: apiErrorSchema,
        },
      },
    },
    async (request) => {
      const { character } = await app.scriptFlow.castVoice(
        { userId: request.user.sub },
        request.params.id,
        request.params.characterId,
        request.body.voiceId,
        request.body.expectedStage,
      );
      return character;
    },
  );

  app.get(
    '/:id/lines/:lineId/audio',
    {
      schema: {
        tags: ['scripts'],
        summary: 'The stored audio of a line',
        description:
          'Any member. Returns WAV for a line whose audio is up to date; 404 for a line without stored audio (or one whose audio went stale), which the rehearsal reads with an offline voice.',
        security: [{ bearerAuth: [] }],
        params: lineParamsSchema,
        // No `response` schemas: a success is audio.
        produces: ['audio/wav', 'application/json'],
      },
    },
    async (request, reply) => {
      const audio = await app.scriptFlow.readLineAudio(
        { userId: request.user.sub },
        request.params.id,
        request.params.lineId,
      );
      // `no-cache`: the same line gets other audio when its text or voice changes.
      return reply.type('audio/wav').header('cache-control', 'private, no-cache').send(audio);
    },
  );

  app.patch(
    '/:id/lines/:lineId',
    {
      schema: {
        tags: ['scripts'],
        summary: 'Correct the text of a line',
        description:
          'Editor only, while the script is in review or ready. The extracted text is kept as `originalText` while the revision differs from it. A reparse replaces revised text.',
        security: [{ bearerAuth: [] }],
        params: lineParamsSchema,
        body: reviseLineBodySchema,
        response: {
          200: lineSchema,
          400: apiErrorSchema,
          401: apiErrorSchema,
          403: apiErrorSchema,
          404: apiErrorSchema,
          409: apiErrorSchema,
        },
      },
    },
    async (request) => {
      const { line } = await app.scriptFlow.reviseLine(
        { userId: request.user.sub },
        request.params.id,
        request.params.lineId,
        request.body.text,
        request.body.expectedStage,
      );
      return line;
    },
  );

  app.post(
    '/upload',
    {
      schema: {
        tags: ['scripts'],
        summary: 'Upload a script PDF',
        description:
          'Editor only. Accepts a single multipart/form-data PDF plus optional `title`, `author` and `description` fields, into the workspace named by `workspaceId`. Stores the file and starts the import: the script answers in `extracting` while the worker reads it.',
        consumes: ['multipart/form-data'],
        security: [{ bearerAuth: [] }],
        querystring: workspaceIdQuerySchema,
        response: {
          201: stageChangedResponseSchema,
          400: apiErrorSchema,
          401: apiErrorSchema,
          403: apiErrorSchema,
          404: apiErrorSchema,
          413: apiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const actor = { userId: request.user.sub };
      const { workspaceId } = request.query;
      // Before the body is read, so someone who may not import writes nothing to disk.
      await app.scriptFlow.assertCanImport(actor, workspaceId);

      const fields = new Map<string, string>();
      let upload: StoredUpload | undefined;
      let script: Script;

      const uploadDir = resolve(env.UPLOAD_DIR);
      await mkdir(uploadDir, { recursive: true });

      try {
        for await (const part of request.parts()) {
          if (part.type === 'field') {
            const value = part.value;
            fields.set(
              part.fieldname,
              typeof value === 'string'
                ? value
                : Buffer.isBuffer(value)
                  ? value.toString('utf8')
                  : String(value),
            );
            continue;
          }

          // Already given up on by the plugin; the next step of this loop says why.
          if (part.file.destroyed) {
            continue;
          }

          if (upload !== undefined) {
            part.file.resume();
            throw new BadRequestError('Upload exactly one file per request');
          }

          const stored = await storeUpload(part, uploadDir);
          if (stored !== null) {
            upload = stored;
          }
        }

        if (upload === undefined) {
          throw new BadRequestError('A PDF file is required in the "file" field');
        }

        const requestedTitle = fields.get('title')?.trim();

        ({ script } = await app.scriptFlow.startImport(actor, workspaceId, {
          fileName: upload.fileName,
          storedPath: upload.storedPath,
          title:
            requestedTitle !== undefined && requestedTitle.length > 0
              ? requestedTitle
              : titleFromFileName(upload.fileName),
          author: fields.get('author') ?? null,
          description: fields.get('description') ?? null,
        }));
      } catch (error) {
        // The plugin stops reading at a broken limit, and a client still sending
        // never sees the answer: the rest of the body has to be drained.
        request.raw.resume();
        // Only on failure: after a successful import the worker reads this file.
        if (upload !== undefined) {
          await rm(upload.storedPath, { force: true });
        }
        throw error;
      }

      return reply.status(201).send({ script });
    },
  );

  app.get(
    '/:id/reparse-preview',
    {
      schema: {
        tags: ['scripts'],
        summary: 'What a reparse would replace',
        description: 'Shown to the editor before they confirm a reparse.',
        security: [{ bearerAuth: [] }],
        params: idParamsSchema,
        response: {
          200: lossSummarySchema,
          401: apiErrorSchema,
          403: apiErrorSchema,
          404: apiErrorSchema,
        },
      },
    },
    async (request) =>
      app.scriptFlow.previewReparse({ userId: request.user.sub }, request.params.id),
  );

  app.post(
    '/:id/reparse',
    {
      schema: {
        tags: ['scripts'],
        summary: 'Extract the stored PDF again',
        description:
          'Editor only. Allowed in every stage, under a new run. The current scenes, characters and lines are replaced once the new extraction completes; text corrected by hand is lost, manual genders are kept.',
        security: [{ bearerAuth: [] }],
        params: idParamsSchema,
        body: expectedStageSchema,
        response: {
          202: stageChangedResponseSchema,
          400: apiErrorSchema,
          401: apiErrorSchema,
          403: apiErrorSchema,
          404: apiErrorSchema,
          409: apiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      const { script } = await app.scriptFlow.reparse(
        { userId: request.user.sub },
        request.params.id,
        request.body.expectedStage,
      );
      return reply.status(202).send({ script });
    },
  );

  app.get(
    '/:id/delete-preview',
    {
      schema: {
        tags: ['scripts'],
        summary: 'What deleting the script would remove',
        description: 'Shown to the editor before they confirm a delete.',
        security: [{ bearerAuth: [] }],
        params: idParamsSchema,
        response: {
          200: lossSummarySchema,
          401: apiErrorSchema,
          403: apiErrorSchema,
          404: apiErrorSchema,
        },
      },
    },
    async (request) =>
      app.scriptFlow.previewDelete({ userId: request.user.sub }, request.params.id),
  );

  app.delete(
    '/:id',
    {
      schema: {
        tags: ['scripts'],
        summary: 'Delete a script and everything parsed from it',
        description:
          'Editor only. `expectedStage` is the stage the client last saw; 409 when the script has moved on.',
        security: [{ bearerAuth: [] }],
        params: idParamsSchema,
        querystring: expectedStageSchema,
        response: {
          204: noContentSchema,
          401: apiErrorSchema,
          403: apiErrorSchema,
          404: apiErrorSchema,
          409: apiErrorSchema,
        },
      },
    },
    async (request, reply) => {
      await app.scriptFlow.delete(
        { userId: request.user.sub },
        request.params.id,
        request.query.expectedStage,
      );
      return reply.status(204).send(null);
    },
  );

  app.get(
    '/:id/synthesis-estimate',
    {
      schema: {
        tags: ['scripts'],
        summary: 'What generating the audio would spend',
        description:
          "Editor only. Characters of the Azure-voiced lines that have no audio or a stale one, against what is left of this month's budget.",
        security: [{ bearerAuth: [] }],
        params: idParamsSchema,
        response: {
          200: synthesisEstimateSchema,
          401: apiErrorSchema,
          403: apiErrorSchema,
          404: apiErrorSchema,
        },
      },
    },
    async (request) =>
      app.scriptFlow.estimateSynthesis({ userId: request.user.sub }, request.params.id),
  );

  app.post(
    '/:id/preview-voice',
    {
      schema: {
        tags: ['scripts'],
        summary: 'Listen to an Azure voice',
        description:
          "Editor only. Returns WAV. The characters count against the month's budget. Offline voices use `/tts/speak`.",
        security: [{ bearerAuth: [] }],
        params: idParamsSchema,
        body: previewVoiceBodySchema,
        // No `response` schemas: a success is audio (see `/tts/speak`).
        produces: ['audio/wav', 'application/json'],
      },
    },
    async (request, reply) => {
      const speech = await app.scriptFlow.previewVoice(
        { userId: request.user.sub },
        request.params.id,
        request.body.text,
        request.body.voiceId,
      );
      return reply
        .type(speech.contentType)
        .header('cache-control', 'private, max-age=604800, immutable')
        .send(speech.audio);
    },
  );

  const synthesisCommandResponses = {
    202: stageChangedResponseSchema,
    400: apiErrorSchema,
    401: apiErrorSchema,
    403: apiErrorSchema,
    404: apiErrorSchema,
    409: apiErrorSchema,
  };

  app.post(
    '/:id/synthesis',
    {
      schema: {
        tags: ['scripts'],
        summary: 'Generate the audio of the Azure-voiced lines',
        description:
          'Editor only, from `in_review` or `ready`. Runs in the background; the script moves to `synthesizing`. 409 when no line needs audio.',
        security: [{ bearerAuth: [] }],
        params: idParamsSchema,
        body: expectedStageSchema,
        response: synthesisCommandResponses,
      },
    },
    async (request, reply) => {
      const { script } = await app.scriptFlow.submitForSynthesis(
        { userId: request.user.sub },
        request.params.id,
        request.body.expectedStage,
      );
      return reply.status(202).send({ script });
    },
  );

  app.post(
    '/:id/synthesis/stop',
    {
      schema: {
        tags: ['scripts'],
        summary: 'Stop generating audio',
        description:
          'Editor only. Audio already generated is kept; the script returns to `in_review`.',
        security: [{ bearerAuth: [] }],
        params: idParamsSchema,
        body: expectedStageSchema,
        response: synthesisCommandResponses,
      },
    },
    async (request, reply) => {
      const { script } = await app.scriptFlow.stopSynthesis(
        { userId: request.user.sub },
        request.params.id,
        request.body.expectedStage,
      );
      return reply.status(202).send({ script });
    },
  );

  app.post(
    '/:id/synthesis/resume',
    {
      schema: {
        tags: ['scripts'],
        summary: 'Continue a synthesis that paused for the budget',
        description: 'Editor only, from `paused_budget`.',
        security: [{ bearerAuth: [] }],
        params: idParamsSchema,
        body: expectedStageSchema,
        response: synthesisCommandResponses,
      },
    },
    async (request, reply) => {
      const { script } = await app.scriptFlow.resumeSynthesis(
        { userId: request.user.sub },
        request.params.id,
        request.body.expectedStage,
      );
      return reply.status(202).send({ script });
    },
  );

  /*
   * TODO(scripts):
   *   POST   /scripts              create an empty script (manual entry)
   *   PATCH  /scripts/:id          title/author/description
   *   GET    /scripts/:id/progress  live extraction progress from the BullMQ job
   */
};
