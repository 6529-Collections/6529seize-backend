import 'reflect-metadata';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { IdentityContentDb } from './identity-content.db';
import { rawCidOf } from './raw-cid';

const principal = '0x' + 'ab'.repeat(32);
const cid = rawCidOf(Buffer.from('test-content'));
const db = new IdentityContentDb(() => sqlExecutor);
const nameAt = (timeMs: number, value: string | null = cid) =>
  db.executeNativeQueriesInTransaction((connection) =>
    db.applyNamed(
      [{ principal, kind: 'profile_doc', cid: value, height: timeMs, timeMs }],
      timeMs,
      connection
    )
  );
const block = {
  cid,
  reason: 'privacy',
  note: null,
  added_by: 'moderator',
  added_at: 10
};

describeWithSeed('IdentityContentDb', [], () => {
  it('resumes a watcher after a failed pin, releases old names and accepts a new reference', async () => {
    const position = { chainId: principal, nextHeight: 10 };
    await db.setWatchPosition('documents', position, 1);
    await db.setWatchError('documents', 'paused', 2);
    expect(await db.getWatchPosition('documents')).toEqual(position);
    await nameAt(1);
    await nameAt(2);
    expect(await db.findPins(cid)).toHaveLength(1);
    const retry = { maxAttempts: 2, retryAfterMs: 10 };
    await db.markProblem(cid, 'failed', 'timeout', retry, 5);
    expect(await db.pendingPins(1, 14, 100)).toEqual([]);
    expect(await db.pendingPins(1, 15, 100)).toEqual([cid]);
    await db.markProblem(cid, 'failed', 'timeout', retry, 15);
    expect(await db.pendingPins(1, 100, 100)).toEqual([]);
    await db.rearmFailed(101, 50);
    expect(await db.pendingPins(1, 101, 100)).toEqual([cid]);
    await db.markPinned([cid], 102);
    expect(await db.unlinked('profile_doc', 1)).toEqual([cid]);
    await db.markLinked([cid], 103);
    await nameAt(104, null);
    await db.release(204, 100);
    expect(await db.toUnlink('profile_doc', 1)).toEqual([]);
    await db.release(205, 100);
    expect(await db.toUnlink('profile_doc', 1)).toEqual([cid]);
    await nameAt(206);
    expect(await db.pendingPins(1, 206, 100)).toEqual([cid]);
  });

  it('requires an image pass, completed pin and no active block', async () => {
    const upload = {
      id: 'test-id',
      cid,
      kind: 'image',
      profile_id: 'uploader',
      size: 12,
      content_type: 'image/png',
      verdict: 'pass',
      provider: 'test',
      provider_ref: null,
      reason: null,
      created_at: 1,
      pinned_at: null
    } as const;
    await db.recordUpload({
      ...upload,
      kind: 'profile_doc',
      id: 'other',
      pinned_at: 2
    });
    await db.recordUpload(upload);
    expect(await db.blockSequence()).toBe(1);
    expect(await db.countUploadsSince('uploader', 0)).toBe(2);
    expect(await db.passedUpload(cid)).toBe(false);
    await db.markUploadPinned(upload.id, 3);
    expect(await db.passedUpload(cid)).toBe(true);
    await nameAt(4);
    expect(await db.addBlock(block)).toBe(true);
    expect(await db.addBlock(block)).toBe(false);
    expect(await db.passedUpload(cid)).toBe(false);
    expect(await db.activeBlocks()).toMatchObject([{ cid }]);
    expect(await db.blockedOf([cid])).toEqual(new Set([cid]));
    expect(await db.pendingPins(1, 10, 100)).toEqual([]);
    expect(await db.removeBlock(cid, 'moderator', 11)).toBe(true);
    expect(await db.blockSequence()).toBe(11);
    expect(await db.removeBlock(cid, 'moderator', 12)).toBe(false);
    expect(await db.passedUpload(cid)).toBe(true);
    expect(await db.pendingPins(1, 12, 100)).toEqual([cid]);
  });
});
