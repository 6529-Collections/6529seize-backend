import 'reflect-metadata';
import {
  DELETED_DROPS_TABLE,
  DROP_RELATIONS_TABLE,
  DROPS_TABLE
} from '@/constants';
import { DropType } from '@/entities/IDrop';
import { RequestContext } from '@/request.context';
import { sqlExecutor } from '@/sql-executor';
import { describeWithSeed } from '@/tests/_setup/seed';
import { DropsDb } from './drops.db';

const repo = new DropsDb(() => sqlExecutor);
const ctx: RequestContext = { timer: undefined };

const WAVE_ID = 'trace-wave';
const AUTHOR_ID = 'trace-author';

function aDropRow(id: string, serialNo: number, createdAt: number) {
  return {
    id,
    serial_no: serialNo,
    wave_id: WAVE_ID,
    author_id: AUTHOR_ID,
    created_at: createdAt,
    title: null,
    parts_count: 1,
    drop_type: DropType.CHAT,
    reply_to_drop_id: null
  };
}

function aRelationRow(
  parentId: string,
  childId: string,
  childSerialNo: number
) {
  return {
    parent_id: parentId,
    child_id: childId,
    child_serial_no: childSerialNo,
    wave_id: WAVE_ID
  };
}

describeWithSeed(
  'DropsDb.getTraceForDrop',
  [
    {
      table: DROPS_TABLE,
      rows: [
        aDropRow('trace-root', 1, 100),
        aDropRow('trace-middle', 3, 300),
        aDropRow('trace-leaf', 4, 400),
        aDropRow('trace-alone', 5, 500)
      ]
    },
    {
      table: DELETED_DROPS_TABLE,
      rows: [
        {
          id: 'trace-deleted',
          wave_id: WAVE_ID,
          author_id: AUTHOR_ID,
          created_at: 200,
          deleted_at: 250
        }
      ]
    },
    {
      table: DROP_RELATIONS_TABLE,
      rows: [
        aRelationRow('trace-root', 'trace-leaf', 4),
        aRelationRow('trace-deleted', 'trace-leaf', 4),
        aRelationRow('trace-middle', 'trace-leaf', 4)
      ]
    }
  ],
  () => {
    it('serves is_deleted as a boolean for every item, earlier drops included', async () => {
      const trace = await repo.getTraceForDrop('trace-leaf', ctx);

      expect(trace).toEqual([
        { drop_id: 'trace-root', is_deleted: false },
        { drop_id: 'trace-deleted', is_deleted: true },
        { drop_id: 'trace-middle', is_deleted: false },
        { drop_id: 'trace-leaf', is_deleted: false }
      ]);
      for (const item of trace) {
        expect(typeof item.is_deleted).toBe('boolean');
      }
    });

    it('returns only the drop itself when it has no earlier drops', async () => {
      const trace = await repo.getTraceForDrop('trace-alone', ctx);

      expect(trace).toEqual([{ drop_id: 'trace-alone', is_deleted: false }]);
    });
  }
);
