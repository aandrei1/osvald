import {
  createWorkspaceBodySchema,
  idParamsSchema,
  noContentSchema,
  renameWorkspaceBodySchema,
  transferEditorBodySchema,
  workspaceListResponseSchema,
  workspaceMemberListResponseSchema,
  workspaceMemberParamsSchema,
  workspaceSummarySchema,
} from '@osvald/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import { errorResponses } from '../errors.js';
import { workspaceInvitationRoutes } from './invitations.js';

/**
 * `/workspaces` routes: workspaces and their members. The invitations an
 * editor sends are in `./invitations.ts`.
 *
 * Thin like the script routes: each validates the request and calls one
 * command of `WorkspaceMembers` (`app.workspaces`), which checks the caller's
 * role on the server. A non-member gets 404, a member without the permission
 * 403.
 */
export const workspaceRoutes: FastifyPluginAsyncZod = async (app, _opts) => {
  app.addHook('preHandler', app.authenticate);

  app.get(
    '/',
    {
      schema: {
        tags: ['workspaces'],
        summary: "The caller's workspaces, with their role in each",
        security: [{ bearerAuth: [] }],
        response: { 200: workspaceListResponseSchema, ...errorResponses(401) },
      },
    },
    async (request) => ({ items: await app.workspaces.list({ userId: request.user.sub }) }),
  );

  app.post(
    '/',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Create a workspace',
        description: 'The caller becomes its editor.',
        security: [{ bearerAuth: [] }],
        body: createWorkspaceBodySchema,
        response: { 201: workspaceSummarySchema, ...errorResponses(400, 401) },
      },
    },
    async (request, reply) => {
      const workspace = await app.workspaces.create(
        { userId: request.user.sub },
        request.body.name,
      );
      return reply.status(201).send(workspace);
    },
  );

  app.patch(
    '/:id',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Rename a workspace',
        description: 'Editor only.',
        security: [{ bearerAuth: [] }],
        params: idParamsSchema,
        body: renameWorkspaceBodySchema,
        response: { 200: workspaceSummarySchema, ...errorResponses(400, 401, 403, 404) },
      },
    },
    async (request) =>
      app.workspaces.rename({ userId: request.user.sub }, request.params.id, request.body.name),
  );

  app.get(
    '/:id/members',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Members of a workspace, the editor first',
        security: [{ bearerAuth: [] }],
        params: idParamsSchema,
        response: { 200: workspaceMemberListResponseSchema, ...errorResponses(401, 404) },
      },
    },
    async (request) => ({
      items: await app.workspaces.listMembers({ userId: request.user.sub }, request.params.id),
    }),
  );

  app.delete(
    '/:id/members/:userId',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Remove a member',
        description:
          'Editor only. The editor cannot remove themselves; they transfer the role first.',
        security: [{ bearerAuth: [] }],
        params: workspaceMemberParamsSchema,
        response: { 204: noContentSchema, ...errorResponses(401, 403, 404, 409) },
      },
    },
    async (request, reply) => {
      await app.workspaces.removeMember(
        { userId: request.user.sub },
        request.params.id,
        request.params.userId,
      );
      return reply.status(204).send(null);
    },
  );

  app.post(
    '/:id/editor',
    {
      schema: {
        tags: ['workspaces'],
        summary: 'Hand the editor role to another member',
        description:
          'Editor only. Atomic: the caller becomes a member and the target the editor, in one transaction.',
        security: [{ bearerAuth: [] }],
        params: idParamsSchema,
        body: transferEditorBodySchema,
        response: { 200: workspaceMemberListResponseSchema, ...errorResponses(400, 401, 403, 404) },
      },
    },
    async (request) => ({
      items: await app.workspaces.transferEditor(
        { userId: request.user.sub },
        request.params.id,
        request.body.userId,
      ),
    }),
  );

  await app.register(workspaceInvitationRoutes);
};
