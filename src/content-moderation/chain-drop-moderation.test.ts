import { CONTENT_MODERATION_DROP_ID_MAX_LENGTH } from '@/entities/IContentModeration';
import { CustomApiCompliantException } from '@/exceptions';
import { assertDropModerationOpen } from './chain-drop-moderation';

/** A drop made on the 6529 Network: its 6529.io id is its chain id. */
const CHAIN_DROP = `0x${'cd'.repeat(32)}`;

describe('hiding or reporting a drop made on the 6529 Network', () => {
  it("answers 409 with a plain reason while the moderation tables can't hold its id", () => {
    expect(CHAIN_DROP.length).toBeGreaterThan(
      CONTENT_MODERATION_DROP_ID_MAX_LENGTH
    );
    let refused: unknown;
    try {
      assertDropModerationOpen(CHAIN_DROP);
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(CustomApiCompliantException);
    expect((refused as CustomApiCompliantException).getStatusCode()).toBe(409);
    expect((refused as CustomApiCompliantException).message).toBe(
      "Hiding or reporting posts made on the 6529 Network isn't open yet."
    );
    expect((refused as CustomApiCompliantException).code).toBe(
      'CHAIN_DROP_MODERATION_NOT_OPEN'
    );
  });

  it.each([
    ['a 6529.io drop id', '0c9a3a52-55d4-4b0e-8a39-2c5c1d2f7b10'],
    [
      'an id exactly as long as the columns',
      'x'.repeat(CONTENT_MODERATION_DROP_ID_MAX_LENGTH)
    ]
  ])('lets %s through', (_name, dropId) => {
    expect(() => assertDropModerationOpen(dropId)).not.toThrow();
  });
});
