import { resolveEndpoints } from './swagger.js';

describe('Swagger endpoint selection', () => {
  it.each(['./app.ts', './app.t*'])('expands %s', (pattern) => {
    expect(resolveEndpoints([pattern])).toEqual(['./app.ts']);
  });

  it('rejects empty matches instead of generating an empty document', () => {
    expect(() => resolveEndpoints(['./missing-endpoint-*.ts'])).toThrow(
      'No Swagger endpoint files matched'
    );
  });
});
