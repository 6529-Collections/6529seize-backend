const mockEnqueueProcessing = jest.fn();
const mockS3Send = jest.fn();

jest.mock('@/attachments/attachments-processing-publisher', () => ({
  enqueueAttachmentProcessing: (...args: unknown[]) =>
    mockEnqueueProcessing(...args)
}));
jest.mock('@/attachments/attachments-orchestration-publisher', () => ({
  enqueueAttachmentOrchestrationRetry: jest.fn()
}));
jest.mock('@/attachments/attachments-s3-client', () => ({
  getAttachmentsS3: () => ({ send: mockS3Send })
}));

import {
  AttachmentsOrchestratorService,
  ORPHANED_PROCESSING_SWEEP_LIMIT
} from '@/attachments/attachments-orchestrator.service';
import {
  ABANDONED_PROCESSING_CLAIM_MS,
  ATTACHMENTS_PROCESSING_VISIBILITY_TIMEOUT_MS
} from '@/attachments/attachments-processing-claim';
import { AttachmentEntity, AttachmentStatus } from '@/entities/IAttachment';
import { Logger } from '@/logging';
import { Time } from '@/time';

describe('AttachmentsOrchestratorService processing claims', () => {
  const NOW = 1_800_000_000_000;

  beforeEach(() => {
    mockEnqueueProcessing.mockReset().mockResolvedValue(undefined);
    mockS3Send.mockReset();
    jest.spyOn(Time, 'currentMillis').mockReturnValue(NOW);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  function orchestrate(status: AttachmentStatus, updatedAgoMs: number) {
    const attachment = {
      id: 'attachment',
      status,
      updated_at: NOW - updatedAgoMs
    } as unknown as AttachmentEntity;
    const db = {
      findAttachmentById: jest.fn().mockResolvedValue(attachment),
      transitionAttachmentStatus: jest.fn().mockResolvedValue(true)
    };
    const notifier = { notifyStatusTransition: jest.fn() };
    const service = new AttachmentsOrchestratorService(
      db as never,
      notifier as never
    );
    return {
      db,
      notifier,
      run: () =>
        service.handleRetryMessage({
          attachmentId: 'attachment',
          originalBucket: 'bucket',
          originalKey: 'key',
          uploadAttempt: 0,
          scanAttempt: 0
        })
    };
  }

  it('leaves a claim younger than the processor timeout to its processor', async () => {
    const o = orchestrate(
      AttachmentStatus.PROCESSING,
      Time.seconds(600).toMillis()
    );
    await o.run();
    expect(mockEnqueueProcessing).not.toHaveBeenCalled();
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(o.db.transitionAttachmentStatus).not.toHaveBeenCalled();
  });

  it('requeues a claim that outlived the processor timeout and releases it for the processor to claim', async () => {
    const o = orchestrate(
      AttachmentStatus.PROCESSING,
      Time.seconds(915).toMillis()
    );
    await o.run();
    expect(mockEnqueueProcessing).toHaveBeenCalledWith('attachment');
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(o.db.transitionAttachmentStatus).toHaveBeenCalledWith({
      id: 'attachment',
      fromStatus: AttachmentStatus.PROCESSING,
      toStatus: AttachmentStatus.VERIFYING,
      updatedAt: NOW,
      updatedBefore: NOW - ABANDONED_PROCESSING_CLAIM_MS
    });
    // The message exists before the claim is released.
    expect(mockEnqueueProcessing.mock.invocationCallOrder[0]).toBeLessThan(
      o.db.transitionAttachmentStatus.mock.invocationCallOrder[0]
    );
    expect(o.notifier.notifyStatusTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'attachment',
        status: AttachmentStatus.VERIFYING,
        updated_at: NOW
      })
    );
  });

  it('does not notify when the claim changed before its release', async () => {
    const o = orchestrate(
      AttachmentStatus.PROCESSING,
      Time.seconds(915).toMillis()
    );
    o.db.transitionAttachmentStatus.mockResolvedValueOnce(false);
    await o.run();
    expect(mockEnqueueProcessing).toHaveBeenCalledWith('attachment');
    expect(o.notifier.notifyStatusTransition).not.toHaveBeenCalled();
  });

  it.each([
    AttachmentStatus.READY,
    AttachmentStatus.BLOCKED,
    AttachmentStatus.FAILED
  ])('leaves a %s attachment alone however old', async (status) => {
    const o = orchestrate(status, Time.days(1).toMillis());
    await o.run();
    expect(mockEnqueueProcessing).not.toHaveBeenCalled();
    expect(mockS3Send).not.toHaveBeenCalled();
  });
});

describe('AttachmentsOrchestratorService orphaned processing sweep', () => {
  const NOW = 1_800_000_000_000;
  // Ten deliveries of 930 s each, plus 30 minutes, is about 3 hours 5
  // minutes: under the 24 hour floor, which therefore applies.
  const ON_TIME_DELIVERIES =
    10 * ATTACHMENTS_PROCESSING_VISIBILITY_TIMEOUT_MS +
    Time.minutes(30).toMillis();
  const ORPHANED_AFTER = Time.hours(24).toMillis();
  const originalLimit = process.env.ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT;

  type Row = {
    id: string;
    status: AttachmentStatus;
    updated_at: number;
    verdict?: string;
    error_reason?: string;
  };

  beforeEach(() => {
    delete process.env.ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT;
    mockEnqueueProcessing.mockReset().mockResolvedValue(undefined);
    jest.spyOn(Time, 'currentMillis').mockReturnValue(NOW);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (originalLimit === undefined)
      delete process.env.ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT;
    else process.env.ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT = originalLimit;
  });

  /** Rows whose query and conditional updates behave like the SQL. */
  function sweepOver(rows: Row[]) {
    const db = {
      findAttachmentById: jest.fn(async (id: string) => {
        const found = rows.find((candidate) => candidate.id === id);
        return found ? { ...found } : null;
      }),
      findProcessingAttachmentsUpdatedBefore: jest.fn(
        async ({
          updatedBefore,
          limit
        }: {
          updatedBefore: number;
          limit: number;
        }) =>
          rows
            .filter(
              (row) =>
                row.status === AttachmentStatus.PROCESSING &&
                row.updated_at < updatedBefore
            )
            .sort((left, right) => left.updated_at - right.updated_at)
            .slice(0, limit)
            .map((row) => ({ ...row }))
      ),
      transitionAttachmentStatus: jest.fn(
        async ({
          id,
          fromStatus,
          toStatus,
          updatedAt,
          updatedBefore,
          patch
        }: {
          id: string;
          fromStatus: AttachmentStatus;
          toStatus: AttachmentStatus;
          updatedAt: number;
          updatedBefore?: number;
          patch?: Partial<Row>;
        }) => {
          const row = rows.find((candidate) => candidate.id === id)!;
          if (row.status !== fromStatus) return false;
          if (updatedBefore !== undefined && row.updated_at >= updatedBefore)
            return false;
          Object.assign(row, patch, {
            status: toStatus,
            updated_at: updatedAt
          });
          return true;
        }
      )
    };
    const notifier = { notifyStatusTransition: jest.fn() };
    const service = new AttachmentsOrchestratorService(
      db as never,
      notifier as never
    );
    return {
      db,
      notifier,
      sweep: () => service.failOrphanedProcessing(),
      orchestrate: (attachmentId: string) =>
        service.handleRetryMessage({
          attachmentId,
          originalBucket: 'bucket',
          originalKey: 'key',
          uploadAttempt: 0,
          scanAttempt: 0
        })
    };
  }

  const row = (id: string, status: AttachmentStatus, ageMs: number): Row => ({
    id,
    status,
    updated_at: NOW - ageMs
  });

  it('fails a claim no processing message can still finish', async () => {
    const stale = row('stale', AttachmentStatus.PROCESSING, ORPHANED_AFTER + 1);
    const s = sweepOver([stale]);
    await s.sweep();
    expect(s.db.findProcessingAttachmentsUpdatedBefore).toHaveBeenCalledWith({
      updatedBefore: NOW - ORPHANED_AFTER,
      limit: ORPHANED_PROCESSING_SWEEP_LIMIT
    });
    expect(stale).toMatchObject({
      status: AttachmentStatus.FAILED,
      verdict: 'PROCESSING_INCOMPLETE',
      error_reason: expect.stringContaining('did not finish'),
      updated_at: NOW
    });
    expect(s.notifier.notifyStatusTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'stale',
        status: AttachmentStatus.FAILED,
        verdict: 'PROCESSING_INCOMPLETE'
      })
    );
  });

  it('leaves claims a processing message may still finish, and other statuses', async () => {
    const rows = [
      row('recent', AttachmentStatus.PROCESSING, ORPHANED_AFTER - 1),
      row(
        'twenty-hours',
        AttachmentStatus.PROCESSING,
        Time.hours(20).toMillis()
      ),
      row(
        'past-on-time-deliveries',
        AttachmentStatus.PROCESSING,
        ON_TIME_DELIVERIES + 1
      ),
      row(
        'just-abandoned',
        AttachmentStatus.PROCESSING,
        Time.hours(1).toMillis()
      ),
      row('verifying', AttachmentStatus.VERIFYING, Time.days(2).toMillis()),
      row('ready', AttachmentStatus.READY, Time.days(2).toMillis())
    ];
    const before = rows.map((candidate) => ({ ...candidate }));
    const s = sweepOver(rows);
    await s.sweep();
    expect(rows).toEqual(before);
    expect(s.db.transitionAttachmentStatus).not.toHaveBeenCalled();
    expect(s.notifier.notifyStatusTransition).not.toHaveBeenCalled();
  });

  it('fails at most five claims per invocation, oldest first', async () => {
    const rows = Array.from({ length: 7 }, (_, index) =>
      row(
        `stale-${index}`,
        AttachmentStatus.PROCESSING,
        ORPHANED_AFTER + Time.minutes(index + 1).toMillis()
      )
    );
    const s = sweepOver(rows);
    await s.sweep();
    expect(ORPHANED_PROCESSING_SWEEP_LIMIT).toBe(5);
    expect(
      rows
        .filter((candidate) => candidate.status === AttachmentStatus.FAILED)
        .map((candidate) => candidate.id)
        .sort((left, right) => left.localeCompare(right))
    ).toEqual(['stale-2', 'stale-3', 'stale-4', 'stale-5', 'stale-6']);
    expect(s.notifier.notifyStatusTransition).toHaveBeenCalledTimes(5);
  });

  it('does not fail a claim that changed after it was read', async () => {
    const stale = row('stale', AttachmentStatus.PROCESSING, ORPHANED_AFTER + 1);
    const s = sweepOver([stale]);
    s.db.findProcessingAttachmentsUpdatedBefore.mockImplementationOnce(
      async () => {
        const read = { ...stale };
        // A processor took the claim back between the read and the update.
        stale.updated_at = NOW;
        return [read];
      }
    );
    await s.sweep();
    expect(stale.status).toBe(AttachmentStatus.PROCESSING);
    expect(s.notifier.notifyStatusTransition).not.toHaveBeenCalled();
  });

  it.each([
    ['3', ORPHANED_AFTER],
    [
      '100',
      100 * ATTACHMENTS_PROCESSING_VISIBILITY_TIMEOUT_MS +
        Time.minutes(30).toMillis()
    ]
  ])(
    'follows a deployed delivery limit of %s, never below 24 hours',
    async (limit, cutoffMs) => {
      process.env.ATTACHMENTS_PROCESSING_MAX_RECEIVE_COUNT = limit;
      const s = sweepOver([]);
      await s.sweep();
      expect(cutoffMs).toBeGreaterThanOrEqual(ORPHANED_AFTER);
      expect(s.db.findProcessingAttachmentsUpdatedBefore).toHaveBeenCalledWith(
        expect.objectContaining({ updatedBefore: NOW - cutoffMs })
      );
    }
  );

  it('never fails a claim the same invocation requeued', async () => {
    const stuck = row(
      'stuck',
      AttachmentStatus.PROCESSING,
      ORPHANED_AFTER + Time.hours(1).toMillis()
    );
    const s = sweepOver([stuck]);
    await s.orchestrate('stuck');
    await s.sweep();
    expect(mockEnqueueProcessing).toHaveBeenCalledWith('stuck');
    expect(stuck).toMatchObject({
      status: AttachmentStatus.VERIFYING,
      updated_at: NOW
    });
    expect(stuck.verdict).toBeUndefined();
    expect(s.notifier.notifyStatusTransition).toHaveBeenCalledTimes(1);
    expect(s.notifier.notifyStatusTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'stuck',
        status: AttachmentStatus.VERIFYING
      })
    );
  });

  it('skips a requeued claim even when its release did not apply', async () => {
    const stuck = row(
      'stuck',
      AttachmentStatus.PROCESSING,
      ORPHANED_AFTER + Time.hours(1).toMillis()
    );
    const other = row(
      'other',
      AttachmentStatus.PROCESSING,
      ORPHANED_AFTER + Time.hours(2).toMillis()
    );
    const s = sweepOver([stuck, other]);
    s.db.transitionAttachmentStatus.mockResolvedValueOnce(false);
    await s.orchestrate('stuck');
    await s.sweep();
    expect(mockEnqueueProcessing).toHaveBeenCalledWith('stuck');
    expect(stuck.status).toBe(AttachmentStatus.PROCESSING);
    expect(other.status).toBe(AttachmentStatus.FAILED);
    expect(s.notifier.notifyStatusTransition).toHaveBeenCalledTimes(1);
    expect(s.notifier.notifyStatusTransition).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'other', status: AttachmentStatus.FAILED })
    );
  });

  it.each([
    ['the query', 'findProcessingAttachmentsUpdatedBefore'],
    ['an update', 'transitionAttachmentStatus']
  ] as const)(
    'never throws when %s fails, and logs it',
    async (_name, method) => {
      const s = sweepOver([
        row('stale', AttachmentStatus.PROCESSING, ORPHANED_AFTER + 1)
      ]);
      s.db[method].mockRejectedValueOnce(new Error('database unavailable'));
      await expect(s.sweep()).resolves.toBeUndefined();
      expect(Logger.prototype.error).toHaveBeenCalledWith(
        'Orphaned attachment processing sweep failed',
        expect.any(Error)
      );
    }
  );
});
