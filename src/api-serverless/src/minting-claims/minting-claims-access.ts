import { Request } from 'express';
import { getAuthenticatedWalletOrNull } from '@/api/auth/auth';
import { getDistributionAdminWallets } from '@/api/seize-settings';
import { equalIgnoreCase } from '@/strings';

export function isDistributionAdmin(
  req: Request<any, any, any, any, any>
): boolean {
  const wallet = getAuthenticatedWalletOrNull(req);
  return !!(
    wallet &&
    getDistributionAdminWallets().some((adminWallet) =>
      equalIgnoreCase(adminWallet, wallet)
    )
  );
}
