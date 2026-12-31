// Repository for the MfaEmailOtp table (PK userId, TTL ~10 min): the live Email-OTP code hash and attempt counter. Point-ops only;
// the cap counters live on the User row; the raw code is never stored or logged.
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DYNAMO_DOC_CLIENT } from '../aws/aws.module.js';
import type { EnvConfig } from '../common/env.config.js';
import { BaseRepository } from './base.repository.js';
import type { MfaEmailOtpRow } from './types.js';

// PK suffix for a step-up code row (`<userId>#stepup`), distinct from the login code so neither clobbers the other.
const STEP_UP_OTP_PK_SUFFIX = '#stepup';

/** Namespaced PK value for a user's step-up Email-OTP code row. */
export function stepUpOtpPk(userId: string): string {
  return `${userId}${STEP_UP_OTP_PK_SUFFIX}`;
}

@Injectable()
export class MfaEmailOtpRepository extends BaseRepository {
  constructor(
    @Inject(DYNAMO_DOC_CLIENT) doc: DynamoDBDocumentClient,
    config: ConfigService<EnvConfig, true>,
  ) {
    super(doc, config, 'TABLE_MFA_EMAIL_OTP');
  }

  /**
   * The user's live Email-OTP row, or null if none is outstanding. Strongly consistent, so a verify that follows a
   * resend reads the new code.
   */
  async get(userId: string): Promise<MfaEmailOtpRow | null> {
    const r = await this.doc.send(
      new GetCommand({ TableName: this.tableName, Key: { userId }, ConsistentRead: true }),
    );
    return (r.Item as MfaEmailOtpRow | undefined) ?? null;
  }

  /** Put (create or replace) the live Email-OTP row. */
  async put(row: MfaEmailOtpRow): Promise<void> {
    await this.doc.send(
      new PutCommand({ TableName: this.tableName, Item: row }),
    );
  }

  /**
   * Spends one guess before it is compared: adds one to `attempts` only while the row still carries `sentAt` (a resent
   * code is never charged) and the count is under `maxAttempts`. Returns the new count, or null when refused.
   */
  async reserveAttempt(userId: string, sentAt: string, maxAttempts: number): Promise<number | null> {
    try {
      const r = await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { userId },
          UpdateExpression: 'SET attempts = attempts + :one',
          ConditionExpression: 'attribute_exists(userId) AND sentAt = :sentAt AND attempts < :max',
          ExpressionAttributeValues: { ':one': 1, ':sentAt': sentAt, ':max': maxAttempts },
          ReturnValues: 'UPDATED_NEW',
        }),
      );
      return r.Attributes!.attempts as number;
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) return null;
      throw err;
    }
  }

  /**
   * Keyed delete of the live code (after verify, on resend, on the attempt cap, or in the account-deletion cascade).
   */
  async delete(userId: string): Promise<void> {
    await this.doc.send(
      new DeleteCommand({ TableName: this.tableName, Key: { userId } }),
    );
  }

  // ---------- Step-up code row ----------
  // Point-ops on the namespaced `<userId>#stepup` key; the callers pass the bare user id and the suffix is applied
  // here.

  /** The user's live step-up Email-OTP row, or null if none is outstanding. */
  async getStepUp(userId: string): Promise<MfaEmailOtpRow | null> {
    const r = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { userId: stepUpOtpPk(userId) },
        ConsistentRead: true,
      }),
    );
    return (r.Item as MfaEmailOtpRow | undefined) ?? null;
  }

  /** Puts the step-up row; `row.userId` must already be namespaced via `stepUpOtpPk`. */
  async putStepUp(row: MfaEmailOtpRow): Promise<void> {
    await this.doc.send(
      new PutCommand({ TableName: this.tableName, Item: row }),
    );
  }

  /** {@link reserveAttempt} on the step-up row. */
  async reserveAttemptStepUp(userId: string, sentAt: string, maxAttempts: number): Promise<number | null> {
    return this.reserveAttempt(stepUpOtpPk(userId), sentAt, maxAttempts);
  }

  /** Keyed delete of the step-up code row (verify success / resend / cap / cascade). */
  async deleteStepUp(userId: string): Promise<void> {
    await this.doc.send(
      new DeleteCommand({ TableName: this.tableName, Key: { userId: stepUpOtpPk(userId) } }),
    );
  }
}
