import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';

describe('get group by ID OpenAPI contract', () => {
  it('documents the existing success body, errors, and optional bearer auth', () => {
    const spec = parse(
      readFileSync(resolve(__dirname, '../../openapi.yaml'), 'utf8')
    );
    const operation = spec.paths['/groups/{group_id}'].get;
    const jsonResponse = (status: string) =>
      operation.responses[status].content['application/json'].schema;

    expect(operation.security).toEqual([{}, { bearerAuth: [] }]);
    expect(operation.parameters).toMatchObject([
      {
        name: 'group_id',
        in: 'path',
        required: true,
        schema: { type: 'string' }
      }
    ]);
    expect(jsonResponse('200')).toEqual({
      $ref: '#/components/schemas/ApiGroupFull'
    });
    for (const status of ['404', '503']) {
      expect(jsonResponse(status)).toEqual({
        $ref: '#/components/schemas/ApiErrorResponse'
      });
    }
  });
});
