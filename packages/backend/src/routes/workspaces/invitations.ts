import {
  createInvitationBodySchema,
  idParamsSchema,
  invitationListResponseSchema,
  invitationParamsSchema,
  invitationSentResponseSchema,
  noContentSchema,
} from '@osvald/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import { errorResponses } from '../errors.js';

/**
 * The invitations an editor sends, under `/workspaces/:id/invitations`. They
 * call `WorkspaceInvitations` (`app.invitations`). The link the invitee opens
 * is in `../invitations`.
 *
 * Registered inside `workspaceRoutes`, so the bearer-token guard already applies.
 */
export const workspaceInvitationRoutes: FastifyPluginAsyncZod = async (app, _opts) => {
  app.get(
    '/:id/invitations',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Open invitations (pending or expired)',
        description: 'Editor only.',
        security: [{ bearerAuth: [] }],
        params: idParamsSchema,
        response: { 200: invitationListResponseSchema, ...errorResponses(401, 403, 404) },
      },
    },
    async (request) => ({
      items: await app.invitations.list({ userId: request.user.sub }, request.params.id),
    }),
  );

  app.post(
    '/:id/invitations',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Invite an e-mail address',
        description:
          'Editor only. Replaces any open invitation to the same address. The invitation is saved even when the e-mail fails (`emailSent: false`).',
        security: [{ bearerAuth: [] }],
        params: idParamsSchema,
        body: createInvitationBodySchema,
        response: { 201: invitationSentResponseSchema, ...errorResponses(400, 401, 403, 404, 409) },
      },
    },
    async (request, reply) => {
      const sent = await app.invitations.invite(
        { userId: request.user.sub },
        request.params.id,
        request.body.email,
      );
      return reply.status(201).send(sent);
    },
  );

  app.post(
    '/:id/invitations/:invitationId/resend',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Send an open invitation again, with a fresh link',
        description: 'Editor only. The previous link stops working.',
        security: [{ bearerAuth: [] }],
        params: invitationParamsSchema,
        response: { 201: invitationSentResponseSchema, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (request, reply) => {
      const sent = await app.invitations.resend(
        { userId: request.user.sub },
        request.params.id,
        request.params.invitationId,
      );
      return reply.status(201).send(sent);
    },
  );

  app.delete(
    '/:id/invitations/:invitationId',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Revoke an open invitation',
        description: 'Editor only. Its link stops working at once.',
        security: [{ bearerAuth: [] }],
        params: invitationParamsSchema,
        response: { 204: noContentSchema, ...errorResponses(401, 403, 404) },
      },
    },
    async (request, reply) => {
      await app.invitations.revoke(
        { userId: request.user.sub },
        request.params.id,
        request.params.invitationId,
      );
      return reply.status(204).send(null);
    },
  );
};
