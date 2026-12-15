import { parseArgs } from './pin-profile-docs.cli';

const base = ['--gateway', 'https://gateway.example.test', '--out', 'out'];

describe('pin-profile-docs CLI arguments', () => {
  it('needs a block list to read or pin documents', () => {
    expect(() =>
      parseArgs([...base, '--ipfs', 'https://ipfs.example.test'])
    ).toThrow('--block-list is required');
    expect(() => parseArgs([...base, '--dry-run'])).toThrow(
      '--block-list is required'
    );
  });

  it('pins only profile documents unless told otherwise', () => {
    const strict = parseArgs([...base, '--dry-run', '--block-list', 'list']);
    expect(strict).toMatchObject({
      blockList: 'list',
      allowUndecodable: false
    });
    const allowed = parseArgs([
      ...base,
      '--dry-run',
      '--block-list',
      'list',
      '--allow-undecodable'
    ]);
    expect(allowed.allowUndecodable).toBe(true);
  });

  it('checks public gateways without a block list', () => {
    expect(
      parseArgs(['--verify-only', 'cids.txt', '--out', 'out'])
    ).toMatchObject({ verifyOnly: 'cids.txt', blockList: null });
  });
});
