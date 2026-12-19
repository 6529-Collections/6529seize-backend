import { failOnResponseMismatches } from '@/api/openapi-validation/response-mismatches-for-tests';

const watch = failOnResponseMismatches();

function emf(fields: Record<string, unknown>): string {
  return `${JSON.stringify({
    _type: '6529.openapi_contract_drift.v1',
    Direction: 'response',
    OperationId: 'getThing',
    Status: 200,
    Path: '/id',
    Keyword: 'type',
    ...fields
  })}\n`;
}

describe('failOnResponseMismatches', () => {
  it('records the response mismatches a test writes', () => {
    process.stdout.write(emf({ Outcome: 'response_mismatch' }));
    expect(watch.seen()).toEqual([
      { operationId: 'getThing', path: '/id', keyword: 'type', status: 200 }
    ]);
    watch.allowResponseMismatches();
  });

  it('ignores request outcomes and other output', () => {
    process.stdout.write(emf({ Outcome: 'request_invalid_accepted' }));
    process.stdout.write(
      'openapi_contract_mismatch {"direction":"response"}\n'
    );
    expect(watch.seen()).toEqual([]);
  });

  it('skips a line that names the EMF type but does not parse', () => {
    const line = emf({ Outcome: 'response_mismatch' });
    expect(() =>
      process.stdout.write(`prefix ${line.slice(0, 40)}\n`)
    ).not.toThrow();
    expect(watch.seen()).toEqual([]);
  });

  it('starts each test with nothing seen', () => {
    expect(watch.seen()).toEqual([]);
  });
});
