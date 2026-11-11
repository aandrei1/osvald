import { z } from 'zod';

import { idSchema, isoDateTimeSchema } from './common.js';
import { workspaceRoleSchema } from './workspace-roles.js';

/* -------------------------------------------------------------------------- */
/* Entities                                                                   */
/* -------------------------------------------------------------------------- */

export const workspaceNameSchema = z.string().trim().min(1).max(120);

export const workspaceSchema = z.object({
  id: idSchema,
  name: workspaceNameSchema,
  createdAt: isoDateTimeSchema,
  updatedAt: isoDateTimeSchema,
});
export type Workspace = z.infer<typeof workspaceSchema>;

/** A workspace as one of its members sees it in their list. */
export const workspaceSummarySchema = workspaceSchema.extend({
  /** The caller's role here. */
  role: workspaceRoleSchema,
  memberCount: z.number().int().positive(),
});
export type WorkspaceSummary = z.infer<typeof workspaceSummarySchema>;

export const workspaceMemberSchema = z.object({
  userId: idSchema,
  email: z.email(),
  displayName: z.string().nullable(),
  role: workspaceRoleSchema,
  joinedAt: isoDateTimeSchema,
});
export type WorkspaceMember = z.infer<typeof workspaceMemberSchema>;

/* -------------------------------------------------------------------------- */
/* Route payloads                                                             */
/* -------------------------------------------------------------------------- */

/** `?workspaceId=` on routes that act inside one workspace, such as the upload. */
export const workspaceIdQuerySchema = z.object({
  workspaceId: idSchema,
});
export type WorkspaceIdQuery = z.infer<typeof workspaceIdQuerySchema>;

export const workspaceListResponseSchema = z.object({
  items: z.array(workspaceSummarySchema),
});
export type WorkspaceListResponse = z.infer<typeof workspaceListResponseSchema>;

export const createWorkspaceBodySchema = z.object({
  name: workspaceNameSchema,
});
export type CreateWorkspaceBody = z.infer<typeof createWorkspaceBodySchema>;

export const renameWorkspaceBodySchema = z.object({
  name: workspaceNameSchema,
});
export type RenameWorkspaceBody = z.infer<typeof renameWorkspaceBodySchema>;

export const workspaceMemberListResponseSchema = z.object({
  items: z.array(workspaceMemberSchema),
});
export type WorkspaceMemberListResponse = z.infer<typeof workspaceMemberListResponseSchema>;

export const workspaceMemberParamsSchema = z.object({
  id: idSchema,
  userId: idSchema,
});
export type WorkspaceMemberParams = z.infer<typeof workspaceMemberParamsSchema>;

/** Body of `POST /workspaces/:id/editor`: the member who becomes the editor. */
export const transferEditorBodySchema = z.object({
  userId: idSchema,
});
export type TransferEditorBody = z.infer<typeof transferEditorBodySchema>;
