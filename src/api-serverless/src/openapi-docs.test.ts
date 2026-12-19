import fc from 'fast-check';
import { computeOnFirstUse } from '@/api/openapi-docs';

describe('computeOnFirstUse', () => {
  it('computes nothing until the first call', () => {
    const compute = jest.fn(() => 'value');
    computeOnFirstUse(compute);
    expect(compute).not.toHaveBeenCalled();
  });

  it('computes once and gives the same value to every call', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 20 }), (calls) => {
        const value = { parsed: true };
        const compute = jest.fn(() => value);
        const get = computeOnFirstUse(compute);
        const values = Array.from({ length: calls }, () => get());
        expect(compute).toHaveBeenCalledTimes(1);
        expect(values.every((given) => given === value)).toBe(true);
      })
    );
  });

  it('keeps an undefined result instead of computing again', () => {
    const compute = jest.fn(() => undefined);
    const get = computeOnFirstUse(compute);
    get();
    get();
    expect(compute).toHaveBeenCalledTimes(1);
  });

  it('keeps nothing from a call that throws, so the next call tries again', () => {
    const compute = jest
      .fn<string, []>()
      .mockImplementationOnce(() => {
        throw new Error('unreadable');
      })
      .mockReturnValue('value');
    const get = computeOnFirstUse(compute);
    expect(() => get()).toThrow('unreadable');
    expect(get()).toBe('value');
    expect(get()).toBe('value');
    expect(compute).toHaveBeenCalledTimes(2);
  });
});
