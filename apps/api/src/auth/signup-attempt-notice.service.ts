// Notice mailed to a verified account's address when someone signs up with it, at most once per 24h (atomic stamp). The sign-up is answered like
// a new one, so this mail is how the owner learns of the attempt. Nothing from the attempt goes into it: the submitter controls all of that.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SendEmailCommand, SESClient } from '@aws-sdk/client-ses';
import { SES_CLIENT } from '../aws/aws.module.js';
import type { EnvConfig } from '../common/env.config.js';
import { emailFingerprint } from '../common/email-fingerprint.js';
import { UsersRepository } from '../dynamo/users.repository.js';
import { AuthEventsRepository } from '../dynamo/auth-events.repository.js';
import type { UserRow } from '../dynamo/types.js';
import { formatMailSource } from './mail-source.js';

const SIGNUP_NOTICE_WINDOW_SEC = 24 * 60 * 60;
const SUBJECT = 'Someone tried to sign up with your email address';

@Injectable()
export class SignupAttemptNoticeService {
  private readonly logger = new Logger(SignupAttemptNoticeService.name);
  private readonly fromAddress: string;
  private readonly sesEnabled: boolean;

  constructor(
    @Inject(SES_CLIENT) private readonly ses: SESClient,
    private readonly users: UsersRepository,
    private readonly auth: AuthEventsRepository,
    config: ConfigService<EnvConfig, true>,
  ) {
    this.fromAddress = config.get('SES_FROM_ADDRESS', { infer: true });
    const node = config.get('NODE_ENV', { infer: true });
    this.sesEnabled = node === 'production' || !!config.get('SES_ENDPOINT', { infer: true });
  }

  /** The send is awaited: one still in flight when the Lambda answers can be frozen and lost. */
  async notify(user: UserRow, ip?: string | null, userAgent?: string | null): Promise<void> {
    const stamped = await this.users.stampSignupNotice(user.userId, SIGNUP_NOTICE_WINDOW_SEC);
    if (!stamped) return;
    await this.auth.record({
      userId: user.userId,
      eventType: 'signup_attempt_notice_sent',
      ip,
      userAgent,
    });
    try {
      await this.dispatchMail(user.email);
    } catch (err) {
      this.logger.warn(
        {
          userId: user.userId,
          emailFingerprint: emailFingerprint(user.email),
          // Error class only, never `err.message`: an SES rejection embeds the recipient address.
          reason: err instanceof Error ? err.name : 'unknown',
        },
        'Sign-up attempt notice dispatch failed',
      );
    }
  }

  private async dispatchMail(toAddress: string): Promise<void> {
    if (!this.sesEnabled) {
      this.logger.log('signup_attempt_notice_dev_mode_sent');
      return;
    }
    await this.ses.send(
      new SendEmailCommand({
        Source: formatMailSource(this.fromAddress),
        Destination: { ToAddresses: [toAddress] },
        Message: {
          Subject: { Data: SUBJECT },
          Body: {
            Text: {
              Data:
                `Someone tried to sign up for Retivo with this email address. It already has an account, ` +
                `and nothing on that account changed.\n\n` +
                `If that was you, sign in instead. If you have forgotten your password, choose ` +
                `"Forgot your password?" on the sign-in page.\n\n` +
                `If it wasn't you, you can ignore this.\n\n` +
                `We send this at most once a day.`,
            },
            Html: {
              Data:
                `<p>Someone tried to sign up for Retivo with this email address. It already has an account, ` +
                `and nothing on that account changed.</p>` +
                `<p>If that was you, sign in instead. If you have forgotten your password, choose ` +
                `"Forgot your password?" on the sign-in page.</p>` +
                `<p>If it wasn't you, you can ignore this.</p>` +
                `<p>We send this at most once a day.</p>`,
            },
          },
        },
      }),
    );
  }
}
