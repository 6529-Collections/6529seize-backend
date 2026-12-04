import {
  duplicateEntryOf,
  duplicateKeyOf,
  isMissingTable
} from './mirror-errors';

const MESSAGE = "Duplicate entry 'some-handle' for key 'profiles.PRIMARY'";

describe('duplicateKeyOf', () => {
  it("reads the driver's duplicate key error, by code or by number", () => {
    const byCode = Object.assign(new Error(`ER_DUP_ENTRY: ${MESSAGE}`), {
      code: 'ER_DUP_ENTRY',
      sqlMessage: MESSAGE
    });
    const byNumber = Object.assign(new Error(MESSAGE), { errno: 1062 });
    expect(duplicateKeyOf(byCode)).toEqual({
      code: 'ER_DUP_ENTRY',
      message: MESSAGE
    });
    expect(duplicateKeyOf(byNumber)).toEqual({
      code: 'ER_DUP_ENTRY',
      message: MESSAGE
    });
  });

  it('reads one wrapped as a driver error', () => {
    const wrapped = Object.assign(new Error('Query failed'), {
      driverError: { code: 'ER_DUP_ENTRY', errno: 1062, sqlMessage: MESSAGE }
    });
    expect(duplicateKeyOf(wrapped)).toEqual({
      code: 'ER_DUP_ENTRY',
      message: MESSAGE
    });
  });

  it('gives null for any other error', () => {
    for (const other of [
      Object.assign(new Error('Lock wait timeout exceeded'), {
        code: 'ER_LOCK_WAIT_TIMEOUT',
        errno: 1205
      }),
      Object.assign(new Error('Deadlock found'), {
        driverError: { code: 'ER_LOCK_DEADLOCK', errno: 1213 }
      }),
      new Error('Duplicate entry in a message alone'),
      'ER_DUP_ENTRY',
      null,
      undefined
    ]) {
      expect(duplicateKeyOf(other)).toBeNull();
    }
  });
});

describe('isMissingTable', () => {
  it("reads the driver's missing table error, alone or wrapped", () => {
    expect(isMissingTable({ code: 'ER_NO_SUCH_TABLE' })).toBe(true);
    expect(isMissingTable({ driverError: { code: 'ER_NO_SUCH_TABLE' } })).toBe(
      true
    );
    expect(isMissingTable({ code: 'ER_DUP_ENTRY' })).toBe(false);
    expect(isMissingTable(null)).toBe(false);
  });
});

describe('duplicateEntryOf', () => {
  it("reads the value, table and index of MySQL's message", () => {
    expect(duplicateEntryOf(MESSAGE)).toEqual({
      value: 'some-handle',
      table: 'profiles',
      index: 'PRIMARY'
    });
    expect(
      duplicateEntryOf(
        "Duplicate entry 'it's-0x01' for key 'identities.IDX_unique_address'"
      )
    ).toEqual({
      value: "it's-0x01",
      table: 'identities',
      index: 'IDX_unique_address'
    });
  });

  it('gives null without the table, or for any other text', () => {
    expect(duplicateEntryOf("Duplicate entry 'x' for key 'PRIMARY'")).toBe(
      null
    );
    expect(duplicateEntryOf('Lock wait timeout exceeded')).toBeNull();
  });
});
