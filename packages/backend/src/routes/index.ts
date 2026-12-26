import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import { authRoutes } from './auth/index.js';
import { healthRoutes } from './health.js';
import { invitationRoutes } from './invitations/index.js';
import { scriptRoutes } from './scripts/index.js';
import { lineNoteRoutes } from './scripts/notes.js';
import { ttsRoutes } from './tts/index.js';
import { workspaceRoutes } from './workspaces/index.js';

/**
 * Route tree. One module per resource, each mounted under its own prefix so
 * the route files can stay relative.
 *
 * TODO(cheatsheets): add `cheatsheetsRoutes` under `/cheatsheets` — the whole
 * cheatsheet domain (shared schema, table, routes, Pinia store) is deferred.
 */
export const registerRoutes: FastifyPluginAsyncZod = async (app) => {
  await app.register(healthRoutes);
  await app.register(scriptRoutes, { prefix: '/scripts' });
  await app.register(lineNoteRoutes, { prefix: '/scripts' });
  await app.register(authRoutes, { prefix: '/auth' });
  await app.register(workspaceRoutes, { prefix: '/workspaces' });
  await app.register(invitationRoutes, { prefix: '/invitations' });
  await app.register(ttsRoutes, { prefix: '/tts' });
};
