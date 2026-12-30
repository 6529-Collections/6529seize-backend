import { WAVE_PEER_SCHEMA, wavePeerOperator } from './wave-peer-operator';

it('checks the MySQL schema twice without activating any assignment', async () => {
  const initial = process.env.AWS_REGION;
  process.env.AWS_REGION = 'eu-west-1';
  const scope = { schema_scope: WAVE_PEER_SCHEMA };
  try {
    await expect(wavePeerOperator(scope)).resolves.toEqual(scope);
    await expect(wavePeerOperator(scope)).resolves.toEqual(scope);
    await expect(
      wavePeerOperator({ ...scope, operation: 'status' })
    ).resolves.toMatchObject({
      ...scope,
      installed: false,
      previewActive: false,
      stage: true
    });
  } finally {
    if (initial === undefined) delete process.env.AWS_REGION;
    else process.env.AWS_REGION = initial;
  }
});
