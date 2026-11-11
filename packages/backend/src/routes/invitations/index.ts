import {
  acceptInvitationResponseSchema,
  invitationPreviewSchema,
  invitationTokenParamsSchema,
} from '@osvald/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import { errorResponses } from '../errors.js';

/**
 * `/invitations/:token` routes: what the link in the e-mail opens.
 *
 * The preview needs no account, so someone without one can see what they were
 * invited to before signing up. Accepting needs the account whose e-mail
 * address was invited.
 */
export const invitationRoutes: FastifyPluginAsyncZod = async (app, _opts) => {
  app.get(
    '/:token',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'What an invitation link is for',
        params: invitationTokenParamsSchema,
        response: { 200: invitationPreviewSchema, ...errorResponses(400, 404) },
      },
    },
    async (request) => app.invitations.preview(request.params.token),
  );

  app.post(
    '/:token/accept',
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ['workspaces'],
        summary: 'Join the workspace as a member',
        description:
          'Only the account with the invited e-mail address may accept (403 otherwise). A link works once: an accepted, revoked or expired invitation answers 409.',
        security: [{ bearerAuth: [] }],
        params: invitationTokenParamsSchema,
        response: {
          200: acceptInvitationResponseSchema,
          ...errorResponses(400, 401, 403, 404, 409),
        },
      },
    },
    async (request) => ({
      workspace: await app.invitations.accept({ userId: request.user.sub }, request.params.token),
    }),
  );
};
