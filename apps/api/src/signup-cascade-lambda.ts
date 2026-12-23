// Signup cascade Lambda, two triggers. On a TTL REMOVE of a SignupApproval row (stream), deletes the still-pending user, credential and
// email reservation; once a day (schedule), does the same for every sign-up that was never verified and is past its deadline.
// Each account is one TransactWrite. Idempotent; standalone, no Nest bootstrap.
import 'reflect-metadata';
import type {
  Context,
  DynamoDBBatchResponse,
  DynamoDBRecord,
  DynamoDBStreamEvent,
  ScheduledEvent,
} from 'aws-lambda';
import {
  DynamoDBClient,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'node:crypto';

interface UserRow {
  userId: string;
  emailLowercase: string;
  householdId: string;
  approvalStatus?: 'auto_approved' | 'pending' | 'approved' | 'declined';
}

interface CascadeEnv {
  userTable: string;
  credentialTable: string;
  emailReservationTable: string;
  authEventTable: string;
  region: string;
}

type CleanupTables = Omit<CascadeEnv, 'region'>;

type SignupOwner = Pick<UserRow, 'userId' | 'emailLowercase' | 'householdId'>;

let cachedDoc: DynamoDBDocumentClient | undefined;
let cachedEnv: CascadeEnv | undefined;

function getEnv(): CascadeEnv {
  if (cachedEnv) return cachedEnv;
  const required = (key: string): string => {
    const v = process.env[key];
    if (!v) {
      throw new Error(`Missing required env var: ${key}`);
    }
    return v;
  };
  cachedEnv = {
    userTable: required('TABLE_USER'),
    credentialTable: required('TABLE_CREDENTIAL'),
    emailReservationTable: required('TABLE_EMAIL_RESERVATION'),
    authEventTable: required('TABLE_AUTH_EVENT'),
    region: process.env.AWS_REGION ?? 'us-east-1',
  };
  return cachedEnv;
}

function getDoc(): DynamoDBDocumentClient {
  if (cachedDoc) return cachedDoc;
  const env = getEnv();
  const client = new DynamoDBClient({ region: env.region });
  cachedDoc = DynamoDBDocumentClient.from(client);
  return cachedDoc;
}

// True iff the REMOVE came from DynamoDB TTL (`userIdentity.principalId` is dynamodb.amazonaws.com), not an explicit
// api delete.
function isTtlDelete(record: DynamoDBRecord): boolean {
  const userIdentity = (record as DynamoDBRecord & {
    userIdentity?: { type?: string; principalId?: string };
  }).userIdentity;
  return (
    userIdentity?.type === 'Service' &&
    userIdentity?.principalId === 'dynamodb.amazonaws.com'
  );
}

function extractUserId(record: DynamoDBRecord): string | null {
  const oldImage = record.dynamodb?.OldImage;
  const userId = oldImage?.userId?.S;
  return typeof userId === 'string' && userId.length > 0 ? userId : null;
}

async function cascadeDeleteUser(userId: string): Promise<void> {
  const env = getEnv();
  const doc = getDoc();

  const userRes = await doc.send(
    new GetCommand({ TableName: env.userTable, Key: { userId } }),
  );
  const user = userRes.Item as UserRow | undefined;
  if (!user) {
    // Already cleaned up by the api decline path or a prior replay.
    return;
  }

  // Refuse to sweep a user approved between the TTL firing and the cascade running; the conditional Delete below
  // catches it too, but bailing saves a read.
  const status = user.approvalStatus ?? null;
  if (status !== 'pending' && status !== 'declined') return;

  if (!(await deleteSignupRows(doc, env, user, {
    ConditionExpression:
      'attribute_exists(userId) AND (approvalStatus = :pending OR approvalStatus = :declined)',
    ExpressionAttributeValues: {
      ':pending': 'pending',
      ':declined': 'declined',
    },
  }))) {
    // Lost the race (approved, or another replay cascaded first); benign.
    return;
  }

  await recordAuthEvent(doc, env.authEventTable, user, 'signup_approval_expired');
}

// Deletes the three rows of a sign-up in one transaction. False when it is cancelled: `userCondition` no longer holds,
// the reservation is not this user's, or a concurrent write conflicted.
async function deleteSignupRows(
  doc: DynamoDBDocumentClient,
  tables: CleanupTables,
  user: SignupOwner,
  userCondition: {
    ConditionExpression: string;
    ExpressionAttributeValues: Record<string, unknown>;
  },
): Promise<boolean> {
  try {
    await doc.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Delete: {
              TableName: tables.emailReservationTable,
              Key: { emailLowercase: user.emailLowercase },
              ConditionExpression: 'userId = :u',
              ExpressionAttributeValues: { ':u': user.userId },
            },
          },
          {
            Delete: {
              TableName: tables.userTable,
              Key: { userId: user.userId },
              ...userCondition,
            },
          },
          {
            Delete: {
              TableName: tables.credentialTable,
              Key: { userId: user.userId },
            },
          },
        ],
      }),
    );
  } catch (err) {
    if (err instanceof TransactionCanceledException) return false;
    throw err;
  }
  return true;
}

// Best-effort audit: losing the row does not justify failing the invocation, which would replay it.
async function recordAuthEvent(
  doc: DynamoDBDocumentClient,
  authEventTable: string,
  user: SignupOwner,
  eventType: 'signup_approval_expired' | 'signup_expired_cleanup',
): Promise<void> {
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    await doc.send(
      new PutCommand({
        TableName: authEventTable,
        Item: {
          userId: user.userId,
          eventId: `${Date.now()}-${randomUUID()}`,
          eventType,
          ip: null,
          userAgent: null,
          metadata: { householdId: user.householdId },
          createdAt: new Date().toISOString(),
          // 1-year TTL, matching AuthEventsRepository.
          expiresAt: nowSec + 365 * 24 * 60 * 60,
        },
      }),
    );
  } catch (err) {
    console.warn(
      `signup-cascade: audit write failed for ${user.userId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// Sign-up writes an explicit null, so "unverified" has two shapes. A missing or non-numeric deadline compares false.
const LAPSED_CONDITION =
  '(attribute_not_exists(emailVerifiedAt) OR emailVerifiedAt = :null) AND signupExpiresAt <= :now';

function lapsedValues(): Record<string, unknown> {
  return { ':null': null, ':now': Math.floor(Date.now() / 1000) };
}

// Candidates only: nothing this eventually consistent scan returns is trusted, the delete re-checks it.
async function* findLapsedSignups(
  doc: DynamoDBDocumentClient,
  userTable: string,
  pageSize?: number,
): AsyncGenerator<SignupOwner> {
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(
      new ScanCommand({
        TableName: userTable,
        FilterExpression: LAPSED_CONDITION,
        ExpressionAttributeValues: lapsedValues(),
        ProjectionExpression: 'userId, emailLowercase, householdId',
        ExclusiveStartKey: startKey,
        Limit: pageSize,
      }),
    );
    yield* (page.Items ?? []) as SignupOwner[];
    startKey = page.LastEvaluatedKey;
  } while (startKey);
}

/** Removes one candidate if it is still unverified and past its deadline at the moment of the delete. */
export function deleteLapsedSignup(
  doc: DynamoDBDocumentClient,
  tables: CleanupTables,
  user: SignupOwner,
): Promise<boolean> {
  return deleteSignupRows(doc, tables, user, {
    ConditionExpression: `attribute_exists(userId) AND ${LAPSED_CONDITION}`,
    ExpressionAttributeValues: lapsedValues(),
  });
}

/**
 * The daily run. One account's failure does not stop the others; the run then throws, so Lambda retries the
 * asynchronous invocation.
 */
export async function cleanUpLapsedSignups(
  doc: DynamoDBDocumentClient,
  tables: CleanupTables,
  pageSize?: number,
): Promise<void> {
  let found = 0;
  let deleted = 0;
  let failed = 0;
  for await (const user of findLapsedSignups(doc, tables.userTable, pageSize)) {
    found += 1;
    try {
      if (!(await deleteLapsedSignup(doc, tables, user))) continue;
      deleted += 1;
      await recordAuthEvent(doc, tables.authEventTable, user, 'signup_expired_cleanup');
    } catch (err) {
      failed += 1;
      // Error class only: a message could carry the address, which is the reservation key.
      console.error(
        `signup-cascade: expired sign-up cleanup failed for ${user.userId}: ${err instanceof Error ? err.name : 'unknown'}`,
      );
    }
  }
  console.log(
    `signup-cascade: expired sign-up cleanup found=${found} deleted=${deleted} skipped=${found - deleted - failed} failed=${failed}`,
  );
  if (failed > 0) {
    throw new Error(`signup-cascade: ${failed} expired sign-up(s) could not be removed`);
  }
}

export const handler = async (
  event: DynamoDBStreamEvent | ScheduledEvent,
  _context: Context,
): Promise<DynamoDBBatchResponse | void> => {
  if ('source' in event) {
    if (event.source === 'aws.events' && event['detail-type'] === 'Scheduled Event') {
      await cleanUpLapsedSignups(getDoc(), getEnv());
    }
    return;
  }
  const failures: DynamoDBBatchResponse['batchItemFailures'] = [];
  for (const record of event.Records ?? []) {
    if (record.eventName !== 'REMOVE') continue;
    if (!isTtlDelete(record)) continue;

    const userId = extractUserId(record);
    if (!userId) continue;

    try {
      await cascadeDeleteUser(userId);
    } catch (err) {
      console.error(
        `signup-cascade: cascade failed for ${userId}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
      );
      // Partial-batch failure: the EventSourceMapping bisects on function error, so only the offending record retries.
      const sequenceNumber = record.dynamodb?.SequenceNumber;
      if (sequenceNumber) {
        failures.push({ itemIdentifier: sequenceNumber });
      }
    }
  }
  return { batchItemFailures: failures };
};
