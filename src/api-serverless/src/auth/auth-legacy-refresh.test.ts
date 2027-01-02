import { rejectLegacyAuthentication } from './auth-legacy-refresh';
describe('retired legacy authentication', () => {
  const original = process.env.AUTH_LEGACY_REFRESH_DISABLED;
  afterEach(() => {
    if (original === undefined) delete process.env.AUTH_LEGACY_REFRESH_DISABLED;
    else process.env.AUTH_LEGACY_REFRESH_DISABLED = original;
  });
  it.each([undefined, 'true', 'false'])(
    'cannot be re-enabled with %s',
    (value) => {
      if (value === undefined) delete process.env.AUTH_LEGACY_REFRESH_DISABLED;
      else process.env.AUTH_LEGACY_REFRESH_DISABLED = value;
      expect(() => rejectLegacyAuthentication({})).toThrow(
        'Legacy authentication retired'
      );
    }
  );
});
