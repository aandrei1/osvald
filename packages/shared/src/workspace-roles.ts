import { z } from 'zod';

/**
 * Workspaces group the people who rehearse the same scripts.
 *
 * Each workspace has exactly one `editor` (the coordinator), who imports and
 * prepares scripts and manages the members. Everyone else is a `member` who
 * reads and rehearses. The editor role moves only through an atomic transfer.
 */
export const WORKSPACE_ROLES = ['editor', 'member'] as const;
export const workspaceRoleSchema = z.enum(WORKSPACE_ROLES);
export type WorkspaceRole = z.infer<typeof workspaceRoleSchema>;

/* -------------------------------------------------------------------------- */
/* Permissions                                                                */
/* -------------------------------------------------------------------------- */

export const WORKSPACE_PERMISSIONS = [
  'workspace:read',
  'workspace:rename',
  'workspace:invite',
  'workspace:remove_member',
  'workspace:transfer_editor',
  'script:read',
  'script:import',
  'script:reparse',
  'script:delete',
  'script:edit',
  'script:synthesize',
] as const;
export type WorkspacePermission = (typeof WORKSPACE_PERMISSIONS)[number];

/**
 * The permission matrix, defined once for the backend (which enforces it on
 * every command) and the frontend (which only uses it to hide buttons).
 *
 * Members do not change voices or text: a changed Azure voice means the audio
 * has to be generated again.
 *
 * `script:synthesize` covers estimate, submit, stop, resume and Azure previews:
 * they spend the shared monthly quota.
 */
export const ROLE_PERMISSIONS = {
  editor: WORKSPACE_PERMISSIONS,
  member: ['workspace:read', 'script:read'],
} as const satisfies Record<WorkspaceRole, readonly WorkspacePermission[]>;

/** Whether `role` grants `permission`. */
export function can(role: WorkspaceRole, permission: WorkspacePermission): boolean {
  return (ROLE_PERMISSIONS[role] as readonly WorkspacePermission[]).includes(permission);
}
