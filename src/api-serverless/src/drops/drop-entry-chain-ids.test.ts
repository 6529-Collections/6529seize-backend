import * as fc from 'fast-check';
import { DropType } from '@/entities/IDrop';
import {
  findChainIdsOfEntryDropIds,
  findEntryChainIds,
  isEntryDropType
} from './drop-entry-chain-ids';

function aLookup(found: Map<string, string> = new Map()) {
  return { toChainIds: jest.fn().mockResolvedValue(found) };
}

describe('drop entry chain ids', () => {
  it('treats every drop type but chat as an entry', () => {
    expect(isEntryDropType(DropType.CHAT)).toBe(false);
    expect(isEntryDropType(DropType.PARTICIPATORY)).toBe(true);
    expect(isEntryDropType(DropType.WINNER)).toBe(true);
    expect(isEntryDropType(DropType.COMPETITION)).toBe(true);
  });

  it('looks up each entry once and never a chat drop', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            id: fc.constantFrom('a', 'b', 'c', 'd'),
            drop_type: fc.constantFrom(...Object.values(DropType))
          })
        ),
        async (drops) => {
          const lookup = aLookup();
          await findEntryChainIds(drops, {}, lookup);
          const entryIds = new Set(
            drops
              .filter((it) => it.drop_type !== DropType.CHAT)
              .map((d) => d.id)
          );
          if (!entryIds.size) {
            expect(lookup.toChainIds).not.toHaveBeenCalled();
            return;
          }
          expect(lookup.toChainIds).toHaveBeenCalledTimes(1);
          const [kind, ids] = lookup.toChainIds.mock.calls[0];
          expect(kind).toBe('entry');
          expect(ids).toHaveLength(entryIds.size);
          expect(new Set(ids)).toEqual(entryIds);
        }
      )
    );
  });

  it('returns what the lookup found', async () => {
    const found = new Map([['a', `0x${'1'.repeat(64)}`]]);
    const lookup = aLookup(found);

    await expect(
      findEntryChainIds([{ id: 'a', drop_type: DropType.WINNER }], {}, lookup)
    ).resolves.toBe(found);
  });

  it('looks up drop ids of any type, de-duplicated, and skips an empty list', async () => {
    const lookup = aLookup();

    await findChainIdsOfEntryDropIds([], {}, lookup);
    expect(lookup.toChainIds).not.toHaveBeenCalled();

    await findChainIdsOfEntryDropIds(['a', 'b', 'a'], {}, lookup);
    expect(lookup.toChainIds).toHaveBeenCalledWith('entry', ['a', 'b'], {});
  });
});
