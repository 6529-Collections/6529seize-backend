import { handleGetAuthToken, handleGetNonce } from './legacy-auth.handlers';
describe('retired legacy login', () => {
  it.each([handleGetAuthToken, handleGetNonce])(
    'rejects before processing the request',
    (handler) => {
      expect(() => handler({})).toThrow('Legacy authentication retired');
    }
  );
});
