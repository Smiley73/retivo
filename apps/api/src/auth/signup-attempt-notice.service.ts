// Notice mailed to a taken address when someone signs up with it, at most once per 24h (atomic stamp): one wording for a verified account, one for
// a sign-up still waiting for verification. The sign-up is answered like a new one, so this mail is how the owner learns of the attempt. Nothing
// from the attempt goes into it: the submitter controls all of that.
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SendEmailCommand, SESClient, type Message } from '@aws-sdk/client-ses';
import { SES_CLIENT } from '../aws/aws.module.js';
import type { EnvConfig } from '../common/env.config.js';
import { emailFingerprint } from '../common/email-fingerprint.js';
import { UsersRepository } from '../dynamo/users.repository.js';
import { AuthEventsRepository } from '../dynamo/auth-events.repository.js';
import type { UserRow } from '../dynamo/types.js';
import { escapeHtml } from '../common/escape-html.js';
import { formatUtcTimestamp } from './login-guessing-notice-mail.js';
import { formatMailSource } from './mail-source.js';

const SIGNUP_NOTICE_WINDOW_SEC = 24 * 60 * 60;

const VERIFIED_ACCOUNT_MESSAGE: Message = {
  Subject: { Data: 'Someone tried to sign up with your email address' },
  Body: {
    Text: {
      Data:
        `Someone tried to sign up for Retivo with this email address. It already has an account, ` +
        `and nothing on that account changed.\n\n` +
        `If that was you, sign in instead. If you have forgotten your password, choose ` +
        `"Forgot password?" on the sign-in page.\n\n` +
        `If it wasn't you, you can ignore this.\n\n` +
        `We send this at most once a day.`,
    },
    Html: {
      Data:
        `<p>Someone tried to sign up for Retivo with this email address. It already has an account, ` +
        `and nothing on that account changed.</p>` +
        `<p>If that was you, sign in instead. If you have forgotten your password, choose ` +
        `"Forgot password?" on the sign-in page.</p>` +
        `<p>If it wasn't you, you can ignore this.</p>` +
        `<p>We send this at most once a day.</p>`,
    },
  },
};

function waitingSignupMessage(createdAt: string): Message {
  const when = formatUtcTimestamp(new Date(createdAt));
  return {
    Subject: { Data: 'A sign-up with your email address is already waiting' },
    Body: {
      Text: {
        Data:
          `Someone tried to sign up for Retivo with this email address. An earlier sign-up for it, made on ${when}, ` +
          `is still waiting for the address to be verified. The new attempt changed nothing: the earlier sign-up ` +
          `and its password stand.\n\n` +
          `If the earlier sign-up was yours, go to the sign-in page and sign in with the password you chose then. ` +
          `The page then offers "Resend verification email", which sends a new link.\n\n` +
          `If the earlier sign-up was not yours, you can ignore this. It will disappear: 24 hours after it was made, ` +
          `this address can be used to sign up again, and what is left of it is removed automatically.\n\n` +
          `We send this at most once a day.`,
      },
      Html: {
        Data:
          `<p>Someone tried to sign up for Retivo with this email address. An earlier sign-up for it, made on ` +
          `${escapeHtml(when)}, is still waiting for the address to be verified. The new attempt changed nothing: ` +
          `the earlier sign-up and its password stand.</p>` +
          `<p>If the earlier sign-up was yours, go to the sign-in page and sign in with the password you chose then. ` +
          `The page then offers "Resend verification email", which sends a new link.</p>` +
          `<p>If the earlier sign-up was not yours, you can ignore this. It will disappear: 24 hours after it was ` +
          `made, this address can be used to sign up again, and what is left of it is removed automatically.</p>` +
          `<p>We send this at most once a day.</p>`,
      },
    },
  };
}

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
      await this.dispatchMail(user);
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

  private async dispatchMail(user: UserRow): Promise<void> {
    if (!this.sesEnabled) {
      this.logger.log('signup_attempt_notice_dev_mode_sent');
      return;
    }
    await this.ses.send(
      new SendEmailCommand({
        Source: formatMailSource(this.fromAddress),
        Destination: { ToAddresses: [user.email] },
        Message: user.emailVerifiedAt ? VERIFIED_ACCOUNT_MESSAGE : waitingSignupMessage(user.createdAt),
      }),
    );
  }
}
