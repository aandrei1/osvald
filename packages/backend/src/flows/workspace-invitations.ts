import { createHash, randomBytes } from 'node:crypto';

import type {
  Invitation,
  InvitationPreview,
  InvitationSentResponse,
  WorkspaceSummary,
} from '@osvald/shared';
import { and, desc, eq, isNull } from 'drizzle-orm';

import type { Database, Executor } from '../db/client.js';
import { users } from '../db/schema/users.js';
import {
  invitations,
  type InvitationRow,
  workspaceMembers,
  workspaces,
} from '../db/schema/workspaces.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../lib/errors.js';
import type { Clock } from '../ports/clock.js';
import { normalizeEmail } from '../services/user.service.js';
import {
  getWorkspaceSummary,
  invitationStatus,
  mapInvitationRow,
} from '../services/workspace.service.js';
import { authorizeWorkspace, type Actor } from './authorization.js';
import type { InvitationMailer } from './invitation-mailer.js';

export interface WorkspaceInvitationsDeps {
  db: Database;
  mailer: InvitationMailer;
  clock: Clock;
  invitationTtlMs: number;
  /** Token generator; tests pin it. */
  newToken?: () => string;
}

/** 32 random bytes, base64url: what `invitationTokenSchema` accepts. */
function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Only the hash is stored, so a database leak does not hand out working links. */
export function hashInvitationToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * The editor invites people by e-mail; the invited account joins as a member.
 *
 * A link works once, only for the invited address, and only until it expires
 * or the editor withdraws it. Only the token's hash is stored.
 */
export class WorkspaceInvitations {
  private readonly db: Database;
  private readonly mailer: InvitationMailer;
  private readonly clock: Clock;
  private readonly invitationTtlMs: number;
  private readonly newToken: () => string;

  constructor(deps: WorkspaceInvitationsDeps) {
    this.db = deps.db;
    this.mailer = deps.mailer;
    this.clock = deps.clock;
    this.invitationTtlMs = deps.invitationTtlMs;
    this.newToken = deps.newToken ?? randomToken;
  }

  /** Open invitations (pending or expired), newest first. */
  async list(actor: Actor, workspaceId: string): Promise<Invitation[]> {
    await authorizeWorkspace(this.db, actor, workspaceId, 'workspace:invite');

    const rows = await this.db
      .select()
      .from(invitations)
      .where(
        and(
          eq(invitations.workspaceId, workspaceId),
          isNull(invitations.acceptedAt),
          isNull(invitations.revokedAt),
        ),
      )
      .orderBy(desc(invitations.createdAt));

    const now = this.clock.now();
    return rows.map((row) => mapInvitationRow(row, now));
  }

  /**
   * Invites an address and e-mails it a link.
   *
   * An open invitation to the same address is revoked, so only the newest link
   * works. The invitation is saved even when the e-mail fails; the answer then
   * says `emailSent: false` and the editor can send it again.
   */
  async invite(actor: Actor, workspaceId: string, email: string): Promise<InvitationSentResponse> {
    await authorizeWorkspace(this.db, actor, workspaceId, 'workspace:invite');

    const address = normalizeEmail(email);
    const token = this.newToken();
    const now = this.clock.now();

    const { row, context } = await this.db.transaction(async (tx) => {
      // Two invites to the same address would race for the "one open
      // invitation" index; the lock makes the second one revoke the first.
      await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .for('update');

      const [existingMember] = await tx
        .select({ userId: workspaceMembers.userId })
        .from(workspaceMembers)
        .innerJoin(users, eq(users.id, workspaceMembers.userId))
        .where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(users.email, address)));

      if (existingMember !== undefined) {
        throw new ConflictError(`${address} is already a member of this workspace`);
      }

      await tx
        .update(invitations)
        .set({ revokedAt: now })
        .where(
          and(
            eq(invitations.workspaceId, workspaceId),
            eq(invitations.email, address),
            isNull(invitations.acceptedAt),
            isNull(invitations.revokedAt),
          ),
        );

      const [inserted] = await tx
        .insert(invitations)
        .values({
          workspaceId,
          email: address,
          tokenHash: hashInvitationToken(token),
          invitedBy: actor.userId,
          expiresAt: new Date(now.getTime() + this.invitationTtlMs),
          createdAt: now,
        })
        .returning();

      if (inserted === undefined) {
        throw new Error('Insert into "invitations" returned no row');
      }

      return { row: inserted, context: await invitationContext(tx, workspaceId, actor.userId) };
    });

    const emailSent = await this.mailer.send(row, token, context);
    return { invitation: mapInvitationRow(row, now), emailSent };
  }

  /** A fresh link for an open invitation. The token is not stored, so the old link cannot be re-sent. */
  async resend(
    actor: Actor,
    workspaceId: string,
    invitationId: string,
  ): Promise<InvitationSentResponse> {
    await authorizeWorkspace(this.db, actor, workspaceId, 'workspace:invite');

    const [row] = await this.db
      .select()
      .from(invitations)
      .where(and(eq(invitations.id, invitationId), eq(invitations.workspaceId, workspaceId)));

    if (row === undefined || row.acceptedAt !== null || row.revokedAt !== null) {
      throw new NotFoundError('Invitation', invitationId);
    }

    return this.invite(actor, workspaceId, row.email);
  }

  async revoke(actor: Actor, workspaceId: string, invitationId: string): Promise<void> {
    await authorizeWorkspace(this.db, actor, workspaceId, 'workspace:invite');

    const revoked = await this.db
      .update(invitations)
      .set({ revokedAt: this.clock.now() })
      .where(
        and(
          eq(invitations.id, invitationId),
          eq(invitations.workspaceId, workspaceId),
          isNull(invitations.acceptedAt),
          isNull(invitations.revokedAt),
        ),
      )
      .returning({ id: invitations.id });

    if (revoked.length === 0) {
      throw new NotFoundError('Invitation', invitationId);
    }
  }

  /** What the e-mail link shows. Needs no account: the token is the secret. */
  async preview(token: string): Promise<InvitationPreview> {
    const row = await invitationByToken(this.db, token);
    const { workspaceName, invitedBy } = await invitationContext(
      this.db,
      row.workspaceId,
      row.invitedBy,
    );

    return {
      workspaceName,
      invitedBy,
      email: row.email,
      status: invitationStatus(row, this.clock.now()),
      expiresAt: row.expiresAt.toISOString(),
    };
  }

  /**
   * Joins the workspace as a member.
   *
   * Only the account with the invited address may accept, so a forwarded link
   * gives nobody else access. The invitation row is locked, so two accepts of
   * the same link cannot both succeed; an accepted, revoked or expired one is
   * refused.
   */
  async accept(actor: Actor, token: string): Promise<WorkspaceSummary> {
    return this.db.transaction(async (tx) => {
      const row = await invitationByToken(tx, token, { lock: true });
      const now = this.clock.now();

      const status = invitationStatus(row, now);
      if (status !== 'pending') {
        throw new ConflictError(
          `This invitation was ${status === 'accepted' ? 'already used' : status}`,
        );
      }

      const [user] = await tx
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, actor.userId));

      if (user === undefined || user.email !== row.email) {
        throw new ForbiddenError(`This invitation is for ${row.email}; sign in with that address`);
      }

      await tx
        .update(invitations)
        .set({ acceptedAt: now, acceptedBy: actor.userId })
        .where(eq(invitations.id, row.id));

      // Someone already in the workspace keeps their role.
      await tx
        .insert(workspaceMembers)
        .values({
          workspaceId: row.workspaceId,
          userId: actor.userId,
          role: 'member',
          joinedAt: now,
        })
        .onConflictDoNothing();

      return getWorkspaceSummary(tx, actor.userId, row.workspaceId);
    });
  }
}

async function invitationByToken(
  executor: Executor,
  token: string,
  options: { lock?: boolean } = {},
): Promise<InvitationRow> {
  const query = executor
    .select()
    .from(invitations)
    .where(eq(invitations.tokenHash, hashInvitationToken(token)));
  const [row] = options.lock === true ? await query.for('update') : await query;

  if (row === undefined) {
    // The token is not echoed back: it is a secret.
    throw new NotFoundError('Invitation', 'from this link');
  }

  return row;
}

/** The names the e-mail and the preview show. */
async function invitationContext(
  executor: Executor,
  workspaceId: string,
  inviterId: string | null,
): Promise<{ workspaceName: string; invitedBy: string }> {
  const [workspace] = await executor
    .select({ name: workspaces.name })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));

  const [inviter] =
    inviterId === null
      ? []
      : await executor
          .select({ email: users.email, displayName: users.displayName })
          .from(users)
          .where(eq(users.id, inviterId));

  return {
    workspaceName: workspace?.name ?? 'a workspace',
    invitedBy: inviter?.displayName ?? inviter?.email ?? 'The editor',
  };
}
