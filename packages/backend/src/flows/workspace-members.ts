import type { WorkspaceMember, WorkspaceSummary } from '@osvald/shared';
import { and, eq } from 'drizzle-orm';

import type { Database, Executor } from '../db/client.js';
import { workspaceMembers, workspaces } from '../db/schema/workspaces.js';
import { BadRequestError, ConflictError, NotFoundError } from '../lib/errors.js';
import type { Clock } from '../ports/clock.js';
import {
  createWorkspace,
  getWorkspaceSummary,
  listMembers,
  listWorkspaceSummaries,
} from '../services/workspace.service.js';
import { authorizeWorkspace, type Actor } from './authorization.js';

export interface WorkspaceMembersDeps {
  db: Database;
  clock: Clock;
}

/**
 * Workspaces and who is in them.
 *
 * Every command authorizes the actor against the permission matrix in
 * `@osvald/shared`, reading the role from the database. Each workspace has
 * exactly one editor: a partial unique index allows at most one, and the
 * commands below never leave it without one (the editor cannot be removed,
 * only replaced through `transferEditor`). Invitations live in
 * `WorkspaceInvitations`.
 */
export class WorkspaceMembers {
  private readonly db: Database;
  private readonly clock: Clock;

  constructor(deps: WorkspaceMembersDeps) {
    this.db = deps.db;
    this.clock = deps.clock;
  }

  async list(actor: Actor): Promise<WorkspaceSummary[]> {
    return listWorkspaceSummaries(this.db, actor.userId);
  }

  /** Anyone may create a workspace; they become its editor. */
  async create(actor: Actor, name: string): Promise<WorkspaceSummary> {
    return this.db.transaction(async (tx) => {
      const row = await createWorkspace(tx, {
        name,
        editorId: actor.userId,
        now: this.clock.now(),
      });
      return getWorkspaceSummary(tx, actor.userId, row.id);
    });
  }

  async rename(actor: Actor, workspaceId: string, name: string): Promise<WorkspaceSummary> {
    await authorizeWorkspace(this.db, actor, workspaceId, 'workspace:rename');

    await this.db
      .update(workspaces)
      .set({ name, updatedAt: this.clock.now() })
      .where(eq(workspaces.id, workspaceId));

    return getWorkspaceSummary(this.db, actor.userId, workspaceId);
  }

  async listMembers(actor: Actor, workspaceId: string): Promise<WorkspaceMember[]> {
    await authorizeWorkspace(this.db, actor, workspaceId, 'workspace:read');
    return listMembers(this.db, workspaceId);
  }

  /** The editor removes a member. The editor cannot remove themselves: they transfer the role first. */
  async removeMember(actor: Actor, workspaceId: string, userId: string): Promise<void> {
    await authorizeWorkspace(this.db, actor, workspaceId, 'workspace:remove_member');

    if (userId === actor.userId) {
      throw new ConflictError('The editor cannot leave; transfer the editor role first');
    }

    const removed = await this.db
      .delete(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, workspaceId),
          eq(workspaceMembers.userId, userId),
          eq(workspaceMembers.role, 'member'),
        ),
      )
      .returning({ userId: workspaceMembers.userId });

    if (removed.length === 0) {
      throw new NotFoundError('Member', userId);
    }
  }

  /**
   * Hands the editor role to another member, atomically.
   *
   * The workspace row is locked first, so two transfers (the editor on two
   * devices) run one after the other: the second finds its actor demoted and
   * gets a 403. The demotion runs before the promotion because the partial
   * unique index allows one editor at any instant, not only at commit.
   */
  async transferEditor(
    actor: Actor,
    workspaceId: string,
    toUserId: string,
  ): Promise<WorkspaceMember[]> {
    return this.db.transaction(async (tx) => {
      await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .for('update');

      await authorizeWorkspace(tx, actor, workspaceId, 'workspace:transfer_editor');

      if (toUserId === actor.userId) {
        throw new BadRequestError('You are already the editor');
      }

      const [target] = await tx
        .select({ userId: workspaceMembers.userId })
        .from(workspaceMembers)
        .where(
          and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, toUserId)),
        );

      if (target === undefined) {
        throw new NotFoundError('Member', toUserId);
      }

      await setRole(tx, workspaceId, actor.userId, 'member');
      await setRole(tx, workspaceId, toUserId, 'editor');

      return listMembers(tx, workspaceId);
    });
  }
}

async function setRole(
  tx: Executor,
  workspaceId: string,
  userId: string,
  role: 'editor' | 'member',
): Promise<void> {
  await tx
    .update(workspaceMembers)
    .set({ role })
    .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)));
}
