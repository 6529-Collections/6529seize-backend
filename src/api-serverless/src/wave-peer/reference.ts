import { createHash } from 'node:crypto';
export const disclosure = 'scoped_post_v1' as const;
export type Route = {
  network: string;
  networkId: string;
  legacyId: string;
  waveId: string;
  policyHash: string;
};
function hash(fields: unknown[]): string {
  return (
    '0x' +
    createHash('sha256').update(JSON.stringify(fields), 'utf8').digest('hex')
  );
}
function scope(r: Route) {
  return [r.network, r.networkId, r.legacyId, r.waveId, r.policyHash];
}
export function optedRef(
  r: Route,
  principal: string,
  wallet: string,
  grantId: string,
  deviceKey: string,
  signature: string,
  opening: string,
  created: number,
  start: number
) {
  return hash([
    '6529.public.optin.v1',
    ...scope(r),
    principal,
    wallet,
    grantId,
    deviceKey,
    signature,
    opening,
    created,
    start
  ]);
}
