import type { InvitationRow } from '../db/schema/workspaces.js';
import type { Logger } from '../lib/logger.js';
import type { EmailSender } from '../ports/email-sender.js';

export interface InvitationMailerDeps {
  emailSender: EmailSender;
  logger: Logger;
  /** Where the app is served; the e-mail links to `<appBaseUrl>/invitations/<token>`. */
  appBaseUrl: string;
}

/** The e-mail that carries an invitation link. */
export class InvitationMailer {
  private readonly emailSender: EmailSender;
  private readonly logger: Logger;
  private readonly appBaseUrl: string;

  constructor(deps: InvitationMailerDeps) {
    this.emailSender = deps.emailSender;
    this.logger = deps.logger;
    this.appBaseUrl = deps.appBaseUrl.replace(/\/+$/, '');
  }

  /**
   * Sends the link. A failure is logged, not thrown: the invitation is already
   * saved, and the editor can send it again. Resolves to whether it went out.
   */
  async send(
    row: InvitationRow,
    token: string,
    context: { workspaceName: string; invitedBy: string },
  ): Promise<boolean> {
    const { workspaceName, invitedBy } = context;
    const link = `${this.appBaseUrl}/invitations/${token}`;
    const expires = row.expiresAt.toISOString().slice(0, 10);

    try {
      await this.emailSender.send({
        to: row.email,
        subject: `${invitedBy} invited you to "${workspaceName}" on Osvald`,
        text: [
          `${invitedBy} invited you to rehearse with "${workspaceName}" on Osvald.`,
          '',
          `Open this link to join (sign in or create an account with ${row.email}):`,
          link,
          '',
          `The link works once and expires on ${expires}.`,
        ].join('\n'),
      });
      return true;
    } catch (error) {
      this.logger.warn(
        `could not e-mail invitation ${row.id}; the editor can send it again`,
        error,
      );
      return false;
    }
  }
}
