import crypto from 'node:crypto';
import { kvs, WhereConditions } from '@forge/kvs';
import {
  AcceptanceCriterionDefinition,
  AiVerificationEvidence,
  CiOutcomeStatus,
  CiVerificationEvidence,
  countVerificationStatuses,
  CriterionVerificationRecord,
  DEFAULT_VERIFICATION_NOTE,
  deriveEffectiveStatus,
  isValidCommitSha,
  isValidCriterionId,
  isValidHttpsUrl,
  isValidIsoTimestamp,
  isValidIssueKey,
  IssueVerificationSummary,
} from '../domain/verification';

/**
 * Forge KVS key constraints:
 * - Length between 2 and 500 characters
 * - Only characters matching /^(?!\s+$)[a-zA-Z0-9:._\s-#]+$/
 */
const FORGE_KVS_KEY_PATTERN = /^(?!\s+$)[a-zA-Z0-9:._\s-#]+$/;
const FORGE_KVS_MAX_KEY_LENGTH = 500;
const DEFAULT_QUERY_PAGE_SIZE = 50;

export class SpecSyncValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpecSyncValidationError';
  }
}

export class SpecSyncPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SpecSyncPolicyError';
  }
}

export interface KvsQueryItem<T> {
  key: string;
  value: T;
}

export interface KvsQueryPage<T> {
  results: KvsQueryItem<T>[];
  nextCursor?: string;
}

/**
 * Minimal storage backend abstraction over @forge/kvs.
 *
 * Note: Forge KVS provides app-scoped key-value persistence with logical separation
 * between AI and CI namespaces; it is not claimed to be cryptographically immutable
 * or tamper-proof.
 */
export interface KvsBackend {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  /**
   * Attempts to store a key only if it does not already exist.
   * Returns `true` if created, or `false` if the key already exists.
   */
  setIfAbsent<T>(key: string, value: T, ttlSeconds?: number): Promise<boolean>;
  delete(key: string): Promise<void>;
  queryByPrefix<T>(prefix: string, limit?: number, cursor?: string): Promise<KvsQueryPage<T>>;
}

function isKvsKeyAlreadyExistsError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as {
    code?: string;
    message?: string;
    responseDetails?: { status?: number };
  };
  const status = err.responseDetails?.status;
  if (status === 409 || status === 412) {
    return true;
  }
  const code = typeof err.code === 'string' ? err.code.toUpperCase() : '';
  const message = typeof err.message === 'string' ? err.message.toUpperCase() : '';
  return (
    code.includes('ALREADY_EXISTS') ||
    code.includes('CONFLICT') ||
    code === 'FORBIDDEN' ||
    message.includes('ALREADY EXISTS') ||
    message.includes('FAIL_IF_EXISTS')
  );
}

/**
 * Default KVS backend backed by @forge/kvs.
 */
export const forgeKvsBackend: KvsBackend = {
  async get<T>(key: string): Promise<T | undefined> {
    return kvs.get<T>(key);
  },

  async set<T>(key: string, value: T): Promise<void> {
    await kvs.set<T>(key, value);
  },

  async setIfAbsent<T>(key: string, value: T, ttlSeconds?: number): Promise<boolean> {
    try {
      await kvs.set<T>(key, value, {
        keyPolicy: 'FAIL_IF_EXISTS',
        ...(ttlSeconds !== undefined
          ? { ttl: { value: ttlSeconds, unit: 'SECONDS' } }
          : {}),
      });
      return true;
    } catch (error: unknown) {
      if (isKvsKeyAlreadyExistsError(error)) {
        return false;
      }
      throw error;
    }
  },

  async delete(key: string): Promise<void> {
    await kvs.delete(key);
  },

  async queryByPrefix<T>(
    prefix: string,
    limit = DEFAULT_QUERY_PAGE_SIZE,
    cursor?: string
  ): Promise<KvsQueryPage<T>> {
    let builder = kvs
      .query()
      .where('key', WhereConditions.beginsWith(prefix))
      .limit(limit);

    if (cursor) {
      builder = builder.cursor(cursor);
    }

    const page = await builder.getMany<T>();
    return {
      results: page.results.map((item) => ({ key: item.key, value: item.value })),
      nextCursor: page.nextCursor,
    };
  },
};

export function assertValidKvsKey(key: string): string {
  if (key.length < 2 || key.length > FORGE_KVS_MAX_KEY_LENGTH) {
    throw new SpecSyncValidationError(
      `Invalid KVS key length (${key.length}); expected 2..${FORGE_KVS_MAX_KEY_LENGTH} characters.`
    );
  }
  if (!FORGE_KVS_KEY_PATTERN.test(key)) {
    throw new SpecSyncValidationError(`Invalid KVS key format: "${key}".`);
  }
  return key;
}

function assertValidIssueAndCriterion(issueKey: string, criterionId: string): {
  issueKey: string;
  criterionId: string;
} {
  const normalizedIssueKey = issueKey.trim().toUpperCase();
  const normalizedCriterionId = criterionId.trim();

  if (!isValidIssueKey(normalizedIssueKey)) {
    throw new SpecSyncValidationError(`Invalid Jira issue key: "${issueKey}".`);
  }
  if (!isValidCriterionId(normalizedCriterionId)) {
    throw new SpecSyncValidationError(`Invalid acceptance criterion ID: "${criterionId}".`);
  }

  return {
    issueKey: normalizedIssueKey,
    criterionId: normalizedCriterionId,
  };
}

function toCompactUtcTimestamp(isoTimestamp: string): string {
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) {
    throw new SpecSyncValidationError(`Invalid timestamp: "${isoTimestamp}".`);
  }
  // Format: YYYYMMDDTHHMMSSmmmZ (alphanumeric only, sorts chronologically).
  return parsed.toISOString().replace(/[-:.]/g, '');
}

export const KeyBuilder = {
  criterionPrefix(issueKey: string): string {
    const normalized = issueKey.trim().toUpperCase();
    if (!isValidIssueKey(normalized)) {
      throw new SpecSyncValidationError(`Invalid Jira issue key: "${issueKey}".`);
    }
    return assertValidKvsKey(`ac:${normalized}:`);
  },

  criterion(issueKey: string, criterionId: string): string {
    const ids = assertValidIssueAndCriterion(issueKey, criterionId);
    return assertValidKvsKey(`ac:${ids.issueKey}:${ids.criterionId}`);
  },

  latestAiPrefix(issueKey: string): string {
    const normalized = issueKey.trim().toUpperCase();
    if (!isValidIssueKey(normalized)) {
      throw new SpecSyncValidationError(`Invalid Jira issue key: "${issueKey}".`);
    }
    return assertValidKvsKey(`latest:ai:${normalized}:`);
  },

  latestAi(issueKey: string, criterionId: string): string {
    const ids = assertValidIssueAndCriterion(issueKey, criterionId);
    return assertValidKvsKey(`latest:ai:${ids.issueKey}:${ids.criterionId}`);
  },

  latestCiPrefix(issueKey: string): string {
    const normalized = issueKey.trim().toUpperCase();
    if (!isValidIssueKey(normalized)) {
      throw new SpecSyncValidationError(`Invalid Jira issue key: "${issueKey}".`);
    }
    return assertValidKvsKey(`latest:ci:${normalized}:`);
  },

  latestCi(issueKey: string, criterionId: string): string {
    const ids = assertValidIssueAndCriterion(issueKey, criterionId);
    return assertValidKvsKey(`latest:ci:${ids.issueKey}:${ids.criterionId}`);
  },

  aiEventPrefix(issueKey: string, criterionId?: string): string {
    const normalized = issueKey.trim().toUpperCase();
    if (!isValidIssueKey(normalized)) {
      throw new SpecSyncValidationError(`Invalid Jira issue key: "${issueKey}".`);
    }
    if (criterionId !== undefined) {
      const ids = assertValidIssueAndCriterion(normalized, criterionId);
      return assertValidKvsKey(`evt:ai:${ids.issueKey}:${ids.criterionId}:`);
    }
    return assertValidKvsKey(`evt:ai:${normalized}:`);
  },

  aiEvent(issueKey: string, criterionId: string, timestamp: string, eventId: string): string {
    const ids = assertValidIssueAndCriterion(issueKey, criterionId);
    const compactTs = toCompactUtcTimestamp(timestamp);
    return assertValidKvsKey(`evt:ai:${ids.issueKey}:${ids.criterionId}:${compactTs}:${eventId}`);
  },

  ciEventPrefix(issueKey: string, criterionId?: string): string {
    const normalized = issueKey.trim().toUpperCase();
    if (!isValidIssueKey(normalized)) {
      throw new SpecSyncValidationError(`Invalid Jira issue key: "${issueKey}".`);
    }
    if (criterionId !== undefined) {
      const ids = assertValidIssueAndCriterion(normalized, criterionId);
      return assertValidKvsKey(`evt:ci:${ids.issueKey}:${ids.criterionId}:`);
    }
    return assertValidKvsKey(`evt:ci:${normalized}:`);
  },

  ciEvent(issueKey: string, criterionId: string, timestamp: string, eventId: string): string {
    const ids = assertValidIssueAndCriterion(issueKey, criterionId);
    const compactTs = toCompactUtcTimestamp(timestamp);
    return assertValidKvsKey(`evt:ci:${ids.issueKey}:${ids.criterionId}:${compactTs}:${eventId}`);
  },

  ciReplayGuard(
    repository: string,
    runId: string,
    runAttempt: string,
    issueKey: string,
    acId: string
  ): string {
    const ids = assertValidIssueAndCriterion(issueKey, acId);
    const normalized = `${repository.trim().toLowerCase()}\n${runId.trim()}\n${runAttempt.trim()}\n${ids.issueKey}\n${ids.criterionId}`;
    const digest = crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
    return assertValidKvsKey(`replay:ci:${digest}`);
  },
};

async function queryAllByPrefix<T>(backend: KvsBackend, prefix: string): Promise<KvsQueryItem<T>[]> {
  const items: KvsQueryItem<T>[] = [];
  let cursor: string | undefined;

  do {
    const page = await backend.queryByPrefix<T>(prefix, DEFAULT_QUERY_PAGE_SIZE, cursor);
    items.push(...page.results);
    cursor = page.nextCursor;
  } while (cursor);

  return items;
}

export interface UpsertCriterionInput {
  issueKey: string;
  criterionId: string;
  description: string;
  timestamp?: string;
}

/**
 * Manages acceptance criterion definitions stored under `ac:<ISSUE_KEY>:<CRITERION_ID>`.
 */
export class CriterionRepository {
  constructor(private readonly backend: KvsBackend = forgeKvsBackend) {}

  async upsertCriterion(input: UpsertCriterionInput): Promise<AcceptanceCriterionDefinition> {
    const { issueKey, criterionId } = assertValidIssueAndCriterion(
      input.issueKey,
      input.criterionId
    );
    const description = input.description.trim();
    if (!description) {
      throw new SpecSyncValidationError('Acceptance criterion description cannot be empty.');
    }

    const now = input.timestamp ?? new Date().toISOString();
    if (!isValidIsoTimestamp(now)) {
      throw new SpecSyncValidationError(`Invalid ISO timestamp: "${now}".`);
    }

    const key = KeyBuilder.criterion(issueKey, criterionId);
    const existing = await this.backend.get<AcceptanceCriterionDefinition>(key);

    const record: AcceptanceCriterionDefinition = {
      issueKey,
      criterionId,
      description,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    await this.backend.set(key, record);
    return record;
  }

  async getCriterion(
    issueKey: string,
    criterionId: string
  ): Promise<AcceptanceCriterionDefinition | undefined> {
    const key = KeyBuilder.criterion(issueKey, criterionId);
    return this.backend.get<AcceptanceCriterionDefinition>(key);
  }

  async listCriteriaForIssue(issueKey: string): Promise<AcceptanceCriterionDefinition[]> {
    const prefix = KeyBuilder.criterionPrefix(issueKey);
    const items = await queryAllByPrefix<AcceptanceCriterionDefinition>(this.backend, prefix);
    return items
      .map((item) => item.value)
      .sort((a, b) => a.criterionId.localeCompare(b.criterionId));
  }
}

export interface RecordAiEvidenceInput {
  issueKey: string;
  criterionId: string;
  summary: string;
  details?: string;
  changedFiles?: string[];
  testReference?: string;
  commitSha?: string;
  timestamp?: string;
}

/**
 * Dedicated AI-facing write path.
 *
 * Security / policy invariant:
 * - Only writes self-reported AI evidence (`AI_REPORTED`) into `evt:ai:...` and `latest:ai:...`.
 * - Never writes to `evt:ci:...` or `latest:ci:...`.
 * - Rejects any runtime attempt to supply `CI_VERIFIED` or `CI_FAILED`.
 */
export class AiEvidenceWriter {
  constructor(private readonly backend: KvsBackend = forgeKvsBackend) {}

  async recordAiEvidence(input: RecordAiEvidenceInput): Promise<AiVerificationEvidence> {
    // Runtime defense-in-depth in case an untyped JS/MCP payload injects a forbidden status.
    const raw = input as unknown as Record<string, unknown>;
    const attemptedStatus = raw.status ?? raw.claimedStatus;
    if (attemptedStatus !== undefined && attemptedStatus !== 'AI_REPORTED') {
      throw new SpecSyncPolicyError(
        `AI write path cannot assign status "${String(attemptedStatus)}"; only "AI_REPORTED" is permitted.`
      );
    }

    const { issueKey, criterionId } = assertValidIssueAndCriterion(
      input.issueKey,
      input.criterionId
    );
    const summary = input.summary.trim();
    if (!summary) {
      throw new SpecSyncValidationError('AI verification evidence summary cannot be empty.');
    }

    let normalizedCommitSha: string | undefined;
    if (input.commitSha !== undefined && input.commitSha.trim() !== '') {
      const sha = input.commitSha.trim();
      if (!isValidCommitSha(sha)) {
        throw new SpecSyncValidationError(`Invalid commit SHA: "${input.commitSha}".`);
      }
      normalizedCommitSha = sha;
    }

    const timestamp = input.timestamp ?? new Date().toISOString();
    if (!isValidIsoTimestamp(timestamp)) {
      throw new SpecSyncValidationError(`Invalid ISO timestamp: "${timestamp}".`);
    }

    const changedFiles = input.changedFiles
      ?.map((file) => file.trim())
      .filter((file) => file.length > 0);
    const testReference = input.testReference?.trim() || undefined;

    const eventId = crypto.randomUUID();
    const record: AiVerificationEvidence = {
      eventId,
      issueKey,
      criterionId,
      claimedStatus: 'AI_REPORTED',
      summary,
      details: input.details?.trim() || undefined,
      changedFiles: changedFiles && changedFiles.length > 0 ? changedFiles : undefined,
      testReference,
      commitSha: normalizedCommitSha,
      timestamp,
      source: 'AI_MCP',
    };

    const eventKey = KeyBuilder.aiEvent(issueKey, criterionId, timestamp, eventId);
    const latestKey = KeyBuilder.latestAi(issueKey, criterionId);

    // Unique event key avoids growing an unbounded array inside a single KVS value.
    await this.backend.set(eventKey, record);
    await this.backend.set(latestKey, record);

    return record;
  }
}

export interface RecordCiVerificationInput {
  issueKey: string;
  criterionId: string;
  status: CiOutcomeStatus;
  summary: string;
  testSuite?: string;
  testReference?: string;
  repository?: string;
  workflowName?: string;
  runId?: string;
  runAttempt?: string;
  passedTests?: number;
  failedTests?: number;
  commitSha: string;
  ciRunUrl: string;
  timestamp?: string;
}

/**
 * Dedicated CI-facing write path (to be invoked exclusively by the authenticated CI Webtrigger
 * in a later milestone).
 *
 * Writes `CI_VERIFIED` or `CI_FAILED` into `evt:ci:...` and `latest:ci:...`, completely
 * separate from AI-submitted evidence keys.
 */
export class CiEvidenceWriter {
  constructor(private readonly backend: KvsBackend = forgeKvsBackend) {}

  async recordCiVerification(input: RecordCiVerificationInput): Promise<CiVerificationEvidence> {
    if (input.status !== 'CI_VERIFIED' && input.status !== 'CI_FAILED') {
      throw new SpecSyncValidationError(
        `Invalid CI outcome status "${String(input.status)}"; expected "CI_VERIFIED" or "CI_FAILED".`
      );
    }

    const { issueKey, criterionId } = assertValidIssueAndCriterion(
      input.issueKey,
      input.criterionId
    );

    const summary = input.summary.trim();
    if (!summary) {
      throw new SpecSyncValidationError('CI verification summary cannot be empty.');
    }

    const commitSha = input.commitSha.trim();
    if (!isValidCommitSha(commitSha)) {
      throw new SpecSyncValidationError(`Invalid commit SHA: "${input.commitSha}".`);
    }

    const ciRunUrl = input.ciRunUrl.trim();
    if (!isValidHttpsUrl(ciRunUrl)) {
      throw new SpecSyncValidationError(`Invalid HTTPS CI run URL: "${input.ciRunUrl}".`);
    }

    const timestamp = input.timestamp ?? new Date().toISOString();
    if (!isValidIsoTimestamp(timestamp)) {
      throw new SpecSyncValidationError(`Invalid ISO timestamp: "${timestamp}".`);
    }

    const eventId = crypto.randomUUID();
    const record: CiVerificationEvidence = {
      eventId,
      issueKey,
      criterionId,
      status: input.status,
      summary,
      testSuite: input.testSuite?.trim() || undefined,
      testReference: input.testReference?.trim() || undefined,
      repository: input.repository?.trim() || undefined,
      workflowName: input.workflowName?.trim() || undefined,
      runId: input.runId?.trim() || undefined,
      runAttempt: input.runAttempt?.trim() || undefined,
      passedTests: input.passedTests,
      failedTests: input.failedTests,
      commitSha,
      ciRunUrl,
      timestamp,
      source: 'GITHUB_ACTIONS_CI',
    };

    const eventKey = KeyBuilder.ciEvent(issueKey, criterionId, timestamp, eventId);
    const latestKey = KeyBuilder.latestCi(issueKey, criterionId);

    await this.backend.set(eventKey, record);
    await this.backend.set(latestKey, record);

    return record;
  }
}

/**
 * Read-only query service that combines criterion definitions with separate
 * AI and CI evidence snapshots to build a Jira Issue verification summary.
 */
export class VerificationQueryService {
  private readonly criteriaRepo: CriterionRepository;

  constructor(private readonly backend: KvsBackend = forgeKvsBackend) {
    this.criteriaRepo = new CriterionRepository(backend);
  }

  async getIssueVerificationSummary(issueKey: string): Promise<IssueVerificationSummary> {
    const normalizedIssueKey = issueKey.trim().toUpperCase();
    if (!isValidIssueKey(normalizedIssueKey)) {
      throw new SpecSyncValidationError(`Invalid Jira issue key: "${issueKey}".`);
    }

    const [criteria, latestAiItems, latestCiItems] = await Promise.all([
      this.criteriaRepo.listCriteriaForIssue(normalizedIssueKey),
      queryAllByPrefix<AiVerificationEvidence>(
        this.backend,
        KeyBuilder.latestAiPrefix(normalizedIssueKey)
      ),
      queryAllByPrefix<CiVerificationEvidence>(
        this.backend,
        KeyBuilder.latestCiPrefix(normalizedIssueKey)
      ),
    ]);

    const aiByCriterion = new Map<string, AiVerificationEvidence>();
    for (const item of latestAiItems) {
      aiByCriterion.set(item.value.criterionId, item.value);
    }

    const ciByCriterion = new Map<string, CiVerificationEvidence>();
    for (const item of latestCiItems) {
      ciByCriterion.set(item.value.criterionId, item.value);
    }

    const records: CriterionVerificationRecord[] = criteria.map((criterion) => {
      const latestAiEvidence = aiByCriterion.get(criterion.criterionId);
      const latestCiEvidence = ciByCriterion.get(criterion.criterionId);

      return {
        criterion,
        status: deriveEffectiveStatus(latestAiEvidence, latestCiEvidence),
        latestAiEvidence,
        latestCiEvidence,
      };
    });

    return {
      issueKey: normalizedIssueKey,
      criteria: records,
      counts: countVerificationStatuses(records),
      isPlaceholder: records.length === 0,
      verificationNote: DEFAULT_VERIFICATION_NOTE,
    };
  }

  async listAiEvidenceEvents(
    issueKey: string,
    criterionId?: string
  ): Promise<AiVerificationEvidence[]> {
    const prefix = KeyBuilder.aiEventPrefix(issueKey, criterionId);
    const items = await queryAllByPrefix<AiVerificationEvidence>(this.backend, prefix);
    return items.map((item) => item.value);
  }

  async listCiEvidenceEvents(
    issueKey: string,
    criterionId?: string
  ): Promise<CiVerificationEvidence[]> {
    const prefix = KeyBuilder.ciEventPrefix(issueKey, criterionId);
    const items = await queryAllByPrefix<CiVerificationEvidence>(this.backend, prefix);
    return items.map((item) => item.value);
  }
}

/**
 * In-memory KVS implementation matching Forge KVS query prefix semantics,
 * intended for automated unit tests.
 */
export function createInMemoryKvsBackend(): KvsBackend {
  const store = new Map<string, unknown>();

  return {
    async get<T>(key: string): Promise<T | undefined> {
      assertValidKvsKey(key);
      const val = store.get(key);
      return val === undefined ? undefined : (structuredClone(val) as T);
    },

    async set<T>(key: string, value: T): Promise<void> {
      assertValidKvsKey(key);
      store.set(key, structuredClone(value));
    },

    async setIfAbsent<T>(key: string, value: T): Promise<boolean> {
      assertValidKvsKey(key);
      if (store.has(key)) {
        return false;
      }
      store.set(key, structuredClone(value));
      return true;
    },

    async delete(key: string): Promise<void> {
      assertValidKvsKey(key);
      store.delete(key);
    },

    async queryByPrefix<T>(
      prefix: string,
      limit = DEFAULT_QUERY_PAGE_SIZE,
      cursor?: string
    ): Promise<KvsQueryPage<T>> {
      const matchingKeys = Array.from(store.keys())
        .filter((k) => k.startsWith(prefix))
        .sort();

      const startIndex = cursor ? Number.parseInt(cursor, 10) : 0;
      const slice = matchingKeys.slice(startIndex, startIndex + limit);
      const nextIndex = startIndex + slice.length;

      return {
        results: slice.map((key) => ({
          key,
          value: structuredClone(store.get(key)) as T,
        })),
        nextCursor: nextIndex < matchingKeys.length ? String(nextIndex) : undefined,
      };
    },
  };
}
