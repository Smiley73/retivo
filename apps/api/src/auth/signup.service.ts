// Signup orchestrator: EmailReservation, User, Credential and EmailVerification rows in one TransactWriteItems, so concurrent signups on one
// email cannot both succeed. An expired unverified signup is lazily reclaimed, and any other taken address is answered like a new one.
// See docs/security.md, "Sign-up".
import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { randomUUID, randomBytes } from 'node:crypto';
import * as argon2 from 'argon2';
import { DYNAMO_DOC_CLIENT } from '../aws/aws.module.js';
import { runTransactWrite, TransientTransactionError, type TransactItem } from '../dynamo/transact-write.js';
import type { EnvConfig } from '../common/env.config.js';
import type {
  CredentialRow,
  EmailVerificationRow,
  EmailReservationRow,
  UserRow,
} from '../dynamo/types.js';
import { EmailVerificationService } from './email-verification.service.js';
import { sha256 } from './refresh-token.service.js';
import { SignupApprovalService } from './signup-approval.service.js';
import { SignupApprovalsRepository } from '../dynamo/signup-approvals.repository.js';
import { AuthEventsRepository } from '../dynamo/auth-events.repository.js';
import { ThrottleCounterRepository } from '../dynamo/throttle-counter.repository.js';
import { UsersRepository } from '../dynamo/users.repository.js';
import { SignupAttemptNoticeService } from './signup-attempt-notice.service.js';
import { emailFingerprint } from '../common/email-fingerprint.js';

// Token-link validity, aligned with the SES copy.
export const VERIFICATION_TTL_SEC = 15 * 60;
// Unverified-signup expiry; after this the email can be re-claimed.
const SIGNUP_EXPIRY_SEC = 24 * 60 * 60;
// Constant minimum handler time: a taken address is far cheaper than a new sign-up, so timing would be a
// user-existence oracle. A fixed floor (not jitter, which averages out) hides it.
const RESPONSE_TIME_FLOOR_MS = 200;

export interface SignupArgs {
  email: string;
  passwordHash: string;
  firstName?: string;
  lastName?: string;
  birthdate?: string;
  ip?: string | null;
  userAgent?: string | null;
}

export interface SignupResult {
  email: string;
  /** Dev and test only; never logged. */
  verificationToken?: string;
}

class ConditionFailed extends Error {}

@Injectable()
export class SignupService {
  private readonly logger = new Logger(SignupService.name);
  private readonly userTable: string;
  private readonly emailReservationTable: string;
  private readonly credentialTable: string;
  private readonly emailVerificationTable: string;
  private readonly returnVerificationToken: boolean;
  private readonly dailyLimit: number;

  constructor(
    @Inject(DYNAMO_DOC_CLIENT) private readonly doc: DynamoDBDocumentClient,
    private readonly verification: EmailVerificationService,
    private readonly approval: SignupApprovalService,
    private readonly approvals: SignupApprovalsRepository,
    private readonly auth: AuthEventsRepository,
    private readonly counters: ThrottleCounterRepository,
    private readonly users: UsersRepository,
    private readonly notice: SignupAttemptNoticeService,
    config: ConfigService<EnvConfig, true>,
  ) {
    this.userTable = config.get('TABLE_USER', { infer: true });
    this.emailReservationTable = config.get('TABLE_EMAIL_RESERVATION', { infer: true });
    this.credentialTable = config.get('TABLE_CREDENTIAL', { infer: true });
    this.emailVerificationTable = config.get('TABLE_EMAIL_VERIFICATION', { infer: true });
    // The raw `verificationToken` is returned when NODE_ENV is not production, or when `EXPOSE_VERIFICATION_TOKEN` is
    // true (a local-only trapdoor hard-refused at env validation on any deployed stack, so both gates are false in
    // AWS).
    this.returnVerificationToken =
      config.get('NODE_ENV', { infer: true }) !== 'production' ||
      config.get('EXPOSE_VERIFICATION_TOKEN', { infer: true }) === 'true';
    this.dailyLimit = config.get('SIGNUP_DAILY_LIMIT', { infer: true });
  }

  /**
   * Uses one of today's sign-up slots, or refuses when none is left. A slot is not given back when the sign-up then
   * fails: a refund would let the count show which addresses already have an account.
   */
  async takeDailySlot(): Promise<void> {
    if (await this.counters.reserveSignupSlot(new Date(), this.dailyLimit)) return;
    // No Retry-After: the web client would show a countdown of up to a day.
    throw new HttpException(
      {
        code: 'SIGNUP_DAILY_LIMIT_REACHED',
        message: 'This server has reached its sign-up limit for today. Try again tomorrow.',
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /** Creates the user atomically; the caller validates the password (PasswordValidatorService) first. */
  async signup(args: SignupArgs): Promise<SignupResult> {
    const startMs = Date.now();
    try {
      return await this.signupInner(args);
    } catch (err) {
      if (err instanceof TransientTransactionError) {
        throw new ServiceUnavailableException({
          code: 'SIGNUP_WRITE_CONFLICT',
          message: 'Could not create your account right now. Try again.',
        });
      }
      throw err;
    } finally {
      await this.enforceResponseFloor(startMs);
    }
  }

  private async enforceResponseFloor(startMs: number): Promise<void> {
    const remainingMs = RESPONSE_TIME_FLOOR_MS - (Date.now() - startMs);
    if (remainingMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, remainingMs));
    }
  }

  private async signupInner(args: SignupArgs): Promise<SignupResult> {
    const result = await this.tryInsert(args);
    if (result) return result;

    const holder = await this.findHolderOrRelease(args.email);
    if (holder === 'released') {
      const second = await this.tryInsert(args);
      if (second) return second;
    } else {
      await this.notice.notify(holder, args.ip, args.userAgent);
    }
    // Also the answer when the second insert loses: the sign-up that took the address has mailed it. The submitted
    // address, because the stored one would reveal the account through its casing.
    return { email: args.email };
  }

  private async tryInsert(args: SignupArgs): Promise<SignupResult | null> {
    const { rows, verificationToken, userId } = this.buildSignupRows(args);
    const { reservation, user, credential, verification } = rows;

    const transactItems: TransactItem[] = [
      {
        Put: {
          TableName: this.emailReservationTable,
          Item: reservation,
          ConditionExpression: 'attribute_not_exists(emailLowercase)',
        },
      },
      {
        Put: {
          TableName: this.userTable,
          Item: user,
          ConditionExpression: 'attribute_not_exists(userId)',
        },
      },
      {
        Put: {
          TableName: this.credentialTable,
          Item: credential,
        },
      },
      {
        Put: {
          TableName: this.emailVerificationTable,
          Item: verification,
        },
      },
    ];

    if (!(await this.commit(transactItems))) return null;

    await this.auth.record({
      userId,
      eventType: 'signup',
      ip: args.ip,
      userAgent: args.userAgent,
    });

    await this.dispatchVerificationMail(userId, args.email, verificationToken);

    return {
      email: args.email,
      ...(this.returnVerificationToken ? { verificationToken } : {}),
    };
  }

  // Assembles the four rows in memory with no I/O: mints the ids and token, hashes the token and stamps the approval
  // status.
  private buildSignupRows(args: SignupArgs): {
    rows: {
      reservation: EmailReservationRow;
      user: UserRow;
      credential: CredentialRow;
      verification: EmailVerificationRow;
    };
    verificationToken: string;
    userId: string;
  } {
    const userId = randomUUID();
    const householdId = userId; // 1:1 in v1
    const emailLowercase = args.email.toLowerCase();
    const verificationToken = randomBytes(32).toString('base64url');
    // Hash at the service boundary: only the SHA-256 hash is stored, so an operator reading the table sees no
    // usable token.
    const tokenHash = sha256(verificationToken);
    const now = new Date().toISOString();
    const nowSec = Math.floor(Date.now() / 1000);
    const signupExpiresAt = nowSec + SIGNUP_EXPIRY_SEC;

    // Owner signups are auto-approved; foreign signups are pending until the approval mail fires after email
    // verification.
    const approvalStatus: UserRow['approvalStatus'] = this.approval.isOwnerEmail(args.email)
      ? 'auto_approved'
      : 'pending';

    const user: UserRow = {
      userId,
      email: args.email,
      emailLowercase,
      householdId,
      emailVerifiedAt: null,
      createdAt: now,
      updatedAt: now,
      signupExpiresAt,
      currentVerificationToken: tokenHash,
      lastVerificationSentAt: now,
      verificationsSentDayKey: Math.floor(nowSec / 86400),
      verificationsSentToday: 1,
      approvalStatus,
      // Write all three unconditionally so a recycled-row re-signup never inherits stale values.
      firstName: args.firstName,
      lastName: args.lastName,
      birthdate: args.birthdate,
    };
    const reservation: EmailReservationRow = {
      emailLowercase,
      userId,
      reservedAt: now,
    };
    const credential: CredentialRow = {
      userId,
      argon2Hash: args.passwordHash,
      updatedAt: now,
      // A fresh opaque revision: every credential write mints one.
      credentialRevision: randomUUID(),
    };
    const verification: EmailVerificationRow = {
      verificationToken: tokenHash,
      userId,
      email: args.email,
      createdAt: now,
      expiresAt: nowSec + VERIFICATION_TTL_SEC,
      // The discriminator lets the verify-email consume accept this and a change-email confirm reject it; legacy rows
      // with no purpose are still accepted during rollout.
      purpose: 'verify_email',
    };

    return {
      rows: { reservation, user, credential, verification },
      verificationToken,
      userId,
    };
  }

  // Post-commit mail, best-effort: failures are logged (fingerprint and reason only, never the token); callers can use
  // /auth/resend-verification.
  private async dispatchVerificationMail(
    userId: string,
    email: string,
    verificationToken: string,
  ): Promise<void> {
    try {
      await this.verification.sendVerificationMail(email, verificationToken);
    } catch (err) {
      this.logger.warn(
        {
          userId,
          emailFingerprint: emailFingerprint(email),
          // Error class only, never `err.message`: an SES rejection embeds the recipient address.
          reason: err instanceof Error ? err.name : 'unknown',
        },
        'Verification mail dispatch failed',
      );
    }
  }

  // False when a condition failed: another writer got there first. A transient cancellation is retried and then thrown
  // as TransientTransactionError, because it says nothing about the address.
  private async commit(transactItems: TransactItem[]): Promise<boolean> {
    try {
      await runTransactWrite(this.doc, transactItems, () => {
        throw new ConditionFailed();
      });
      return true;
    } catch (err) {
      if (err instanceof ConditionFailed) return false;
      throw err;
    }
  }

  // The account holding the address: verified, or unverified inside its window. An unverified one whose window elapsed
  // has every related row deleted in one transaction. 'released' when the insert is worth a second try: the address was
  // freed here (lapsed or orphaned), or another writer changed it first. That writer may be the daily clean-up run,
  // which mails nobody, so the insert's own condition decides whether the address is free. Consistent reads: a stale one
  // would take a just-verified account for pending, or a new one for an orphan.
  private async findHolderOrRelease(email: string): Promise<UserRow | 'released'> {
    const emailLowercase = email.toLowerCase();
    const resGet = await this.doc.send(
      new GetCommand({
        TableName: this.emailReservationTable,
        Key: { emailLowercase },
        ConsistentRead: true,
      }),
    );
    const reservation = resGet.Item as EmailReservationRow | undefined;
    if (!reservation) return 'released';

    const user = await this.users.findByIdConsistent(reservation.userId);
    if (!user) {
      // Orphaned reservation: drop it so the email frees up.
      await this.commit([
        {
          Delete: {
            TableName: this.emailReservationTable,
            Key: { emailLowercase },
            ConditionExpression: 'userId = :u',
            ExpressionAttributeValues: { ':u': reservation.userId },
          },
        },
      ]);
      return 'released';
    }

    if (user.emailVerifiedAt) return user; // verified accounts are never recycled
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAt = user.signupExpiresAt ?? 0;
    if (expiresAt > nowSec) return user; // still inside the signup window

    const transactItems: TransactItem[] = [
      {
        Delete: {
          TableName: this.emailReservationTable,
          Key: { emailLowercase },
          ConditionExpression: 'userId = :u',
          ExpressionAttributeValues: { ':u': user.userId },
        },
      },
      {
        Delete: {
          TableName: this.userTable,
          Key: { userId: user.userId },
          ConditionExpression: 'attribute_not_exists(emailVerifiedAt) OR emailVerifiedAt = :null',
          ExpressionAttributeValues: { ':null': null },
        },
      },
      {
        Delete: {
          TableName: this.credentialTable,
          Key: { userId: user.userId },
        },
      },
    ];
    if (user.currentVerificationToken) {
      transactItems.push({
        Delete: {
          TableName: this.emailVerificationTable,
          Key: { verificationToken: user.currentVerificationToken },
        },
      });
    }
    // Lost: verified since, or already removed. Whoever removed it does the sweep and audit below.
    if (!(await this.commit(transactItems))) return 'released';

    // Defensive sweep of approval rows for the recycled user; recycle only fires on unverified users, so none
    // should exist.
    await this.approvals.deleteAllForUser(user.userId);

    await this.auth.record({
      userId: user.userId,
      eventType: 'signup_expired_cleanup',
    });
    return 'released';
  }

  static hashPassword(password: string): Promise<string> {
    return argon2.hash(password, { type: argon2.argon2id });
  }
}
