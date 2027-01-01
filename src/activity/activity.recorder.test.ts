import { Logger } from '@/logging';
import {
  ACTIVITY_EVENT_TARGET_ID_MAX_LENGTH,
  ActivityEventAction,
  ActivityEventTargetType
} from '../entities/IActivityEvent';
import { ActivityRecorder } from './activity.recorder';

/** A wave or drop made on the 6529 Network: 0x and 64 hex digits. */
const CHAIN_WAVE = `0x${'ab'.repeat(32)}`;
const CHAIN_DROP = `0x${'cd'.repeat(32)}`;
const WAVE = '6f1d2b1e-6a0c-4f43-9e47-0d3f0b4c2a11';
const DROP = '0c9a3a52-55d4-4b0e-8a39-2c5c1d2f7b10';
const REPLIED_DROP = '1b8e8f0f-3c5e-4a0c-b6a3-6d5f5a7c2e22';
const CONNECTION = { connection: 'tx' } as any;

function aRecorder() {
  const execute = jest.fn().mockResolvedValue(undefined);
  const recorder = new ActivityRecorder(() => ({ execute }) as any);
  return { recorder, execute };
}

/** The `(target_id, target_type, ...)` tuples an insert wrote. */
function targetsOf(execute: jest.Mock): string[][] {
  return execute.mock.calls.map(([sql]: [string]) =>
    Array.from(sql.matchAll(/\('([^']*)', '([A-Z]+)', '([A-Z_]+)'/g)).map(
      ([, id, type, action]) => `${type} ${action} ${id}`
    )
  );
}

describe('ActivityRecorder', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest
      .spyOn(Logger.get(ActivityRecorder.name), 'warn')
      .mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("records a new drop's events for the author and the wave", async () => {
    const { recorder, execute } = aRecorder();
    await recorder.recordDropCreated(
      {
        drop_id: DROP,
        wave_id: WAVE,
        creator_id: 'alice',
        visibility_group_id: null,
        reply_to: null
      },
      CONNECTION
    );
    expect(targetsOf(execute)).toEqual([
      [`IDENTITY DROP_CREATED alice`, `WAVE DROP_CREATED ${WAVE}`]
    ]);
    expect(execute.mock.calls[0][2]).toEqual({ wrappedConnection: CONNECTION });
    expect(warn).not.toHaveBeenCalled();
  });

  it('writes the wave event and the reply event of drops with chain ids, now that the column holds them', async () => {
    expect(CHAIN_WAVE.length).toBeLessThanOrEqual(
      ACTIVITY_EVENT_TARGET_ID_MAX_LENGTH
    );
    const { recorder, execute } = aRecorder();
    await recorder.recordDropCreated(
      {
        drop_id: DROP,
        wave_id: CHAIN_WAVE,
        creator_id: 'alice',
        visibility_group_id: 'readers',
        reply_to: null
      },
      CONNECTION
    );
    await recorder.recordDropCreated(
      {
        drop_id: DROP,
        wave_id: CHAIN_WAVE,
        creator_id: 'alice',
        visibility_group_id: null,
        reply_to: { drop_id: CHAIN_DROP, part_id: 1 }
      },
      CONNECTION
    );
    expect(targetsOf(execute)).toEqual([
      [`IDENTITY DROP_CREATED alice`, `WAVE DROP_CREATED ${CHAIN_WAVE}`],
      [`IDENTITY DROP_CREATED alice`, `DROP DROP_REPLIED ${CHAIN_DROP}`]
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves out an event whose target is longer than the column, keeping the author event', async () => {
    const tooLong = 'x'.repeat(ACTIVITY_EVENT_TARGET_ID_MAX_LENGTH + 1);
    const { recorder, execute } = aRecorder();
    await recorder.recordDropCreated(
      {
        drop_id: DROP,
        wave_id: WAVE,
        creator_id: 'alice',
        visibility_group_id: null,
        reply_to: { drop_id: tooLong, part_id: 1 }
      },
      CONNECTION
    );
    expect(targetsOf(execute)).toEqual([[`IDENTITY DROP_CREATED alice`]]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(`DROP target ${tooLong}`);

    const short = aRecorder();
    await short.recorder.recordDropCreated(
      {
        drop_id: DROP,
        wave_id: WAVE,
        creator_id: 'alice',
        visibility_group_id: null,
        reply_to: { drop_id: REPLIED_DROP, part_id: 1 }
      },
      CONNECTION
    );
    expect(targetsOf(short.execute)).toEqual([
      [`IDENTITY DROP_CREATED alice`, `DROP DROP_REPLIED ${REPLIED_DROP}`]
    ]);
  });

  it('writes nothing when no event fits, and keeps an id of exactly the column width', async () => {
    const { recorder, execute } = aRecorder();
    const event = (target_id: string) => ({
      target_id,
      target_type: ActivityEventTargetType.WAVE,
      action: ActivityEventAction.DROP_CREATED,
      drop_id: DROP,
      data: {},
      wave_id: target_id,
      visibility_group_id: null,
      action_author_id: 'alice'
    });
    await recorder.recordEvents([
      event('x'.repeat(ACTIVITY_EVENT_TARGET_ID_MAX_LENGTH + 1))
    ]);
    expect(execute).not.toHaveBeenCalled();

    const atWidth = 'w'.repeat(ACTIVITY_EVENT_TARGET_ID_MAX_LENGTH);
    await recorder.recordEvents([event(atWidth)]);
    expect(targetsOf(execute)).toEqual([[`WAVE DROP_CREATED ${atWidth}`]]);
  });

  it('still refuses an action its target type has no place for, whatever its id', async () => {
    const { recorder, execute } = aRecorder();
    await expect(
      recorder.recordEvents([
        {
          target_id: CHAIN_WAVE,
          target_type: ActivityEventTargetType.WAVE,
          action: ActivityEventAction.DROP_REPLIED,
          drop_id: DROP,
          data: {},
          wave_id: CHAIN_WAVE,
          visibility_group_id: null,
          action_author_id: 'alice'
        }
      ])
    ).rejects.toThrow('Invalid event action DROP_REPLIED for target type WAVE');
    expect(execute).not.toHaveBeenCalled();
  });
});
