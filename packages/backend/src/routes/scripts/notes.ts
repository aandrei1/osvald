import {
  idParamsSchema,
  lineNoteContentSchema,
  lineNoteListResponseSchema,
  lineParamsSchema,
  saveLineNoteResponseSchema,
} from '@osvald/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import { listLineNotes, saveLineNote } from '../../services/line-note.service.js';
import { errorResponses } from '../errors.js';

/** The caller's personal notes on a script's lines, mounted under `/scripts`. */
export const lineNoteRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', app.authenticate);

  app.get(
    '/:id/notes',
    {
      schema: {
        tags: ['scripts'],
        summary: 'Your own notes on the lines of a script',
        description: "Any member. Never includes anyone else's notes.",
        security: [{ bearerAuth: [] }],
        params: idParamsSchema,
        response: { 200: lineNoteListResponseSchema, ...errorResponses(400, 401, 404) },
      },
    },
    async (request) => listLineNotes(app.db, { userId: request.user.sub }, request.params.id),
  );

  app.put(
    '/:id/lines/:lineId/note',
    {
      schema: {
        tags: ['scripts'],
        summary: 'Save your note on a line',
        description:
          'Any member, in every stage. Replaces the whole note; with every field `null` it is deleted and the answer is `{ note: null }`. A reparse keeps notes on lines that come out identical.',
        security: [{ bearerAuth: [] }],
        params: lineParamsSchema,
        body: lineNoteContentSchema,
        response: { 200: saveLineNoteResponseSchema, ...errorResponses(400, 401, 404) },
      },
    },
    async (request) => ({
      note: await saveLineNote(
        app.db,
        { userId: request.user.sub },
        request.params.id,
        request.params.lineId,
        request.body,
      ),
    }),
  );
};
