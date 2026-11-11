import { z } from 'zod';

import { idSchema, isoDateTimeSchema } from './common.js';
import { workspaceNameSchema, workspaceSummarySchema } from './workspace.js';

/**
 * `pending` until someone accepts it; `revoked` by the editor, or replaced by
 * a newer invitation to the same address; `expired` once `expiresAt` passes.
 */
export const INVITATION_STATUSES = ['pending', 'accepted', 'revoked', 'expired'] as const;
export const invitationStatusSchema = z.enum(INVITATION_STATUSES);
export type InvitationStatus = z.infer<typeof invitationStatusSchema>;

/** An invitation as the editor sees it. The token never leaves the e-mail. */
export const invitationSchema = z.object({
  id: idSchema,
  workspaceId: idSchema,
  email: z.email(),
  status: invitationStatusSchema,
  expiresAt: isoDateTimeSchema,
  createdAt: isoDateTimeSchema,
});
export type Invitation = z.infer<typeof invitationSchema>;

/** What the link in the e-mail shows before the invitee accepts. */
export const invitationPreviewSchema = z.object({
  workspaceName: workspaceNameSchema,
  /** Display name or e-mail of the editor who sent it. */
  invitedBy: z.string(),
  email: z.email(),
  status: invitationStatusSchema,
  expiresAt: isoDateTimeSchema,
});
export type InvitationPreview = z.infer<typeof invitationPreviewSchema>;

export const createInvitationBodySchema = z.object({
  email: z.email(),
});
export type CreateInvitationBody = z.infer<typeof createInvitationBodySchema>;

/**
 * The invitation is saved even when the e-mail could not be sent; the editor
 * can then send it again.
 */
export const invitationSentResponseSchema = z.object({
  invitation: invitationSchema,
  emailSent: z.boolean(),
});
export type InvitationSentResponse = z.infer<typeof invitationSentResponseSchema>;

export const invitationListResponseSchema = z.object({
  items: z.array(invitationSchema),
});
export type InvitationListResponse = z.infer<typeof invitationListResponseSchema>;

export const invitationParamsSchema = z.object({
  id: idSchema,
  invitationId: idSchema,
});
export type InvitationParams = z.infer<typeof invitationParamsSchema>;

/** The secret from the e-mail link: 32 random bytes, base64url. */
export const invitationTokenSchema = z
  .string()
  .min(32)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

export const invitationTokenParamsSchema = z.object({
  token: invitationTokenSchema,
});
export type InvitationTokenParams = z.infer<typeof invitationTokenParamsSchema>;

export const acceptInvitationResponseSchema = z.object({
  workspace: workspaceSummarySchema,
});
export type AcceptInvitationResponse = z.infer<typeof acceptInvitationResponseSchema>;
