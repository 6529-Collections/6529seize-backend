import { rejectLegacyAuthentication } from '@/api/auth/auth-legacy-refresh';

// Keep the generated route contracts mounted so retired clients receive Gone.
export const handleGetNonce = rejectLegacyAuthentication;
export const handleGetAuthToken = rejectLegacyAuthentication;
export const handleRedeemRefreshToken = rejectLegacyAuthentication;
