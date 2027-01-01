// Staging site only. This signed record is not a Network block, identity
// proof or permission to deliver a Post. It contains no grant or wallet.
export const STAGE_HEAD_DOMAIN = 'stage.public-wave.head.1' as const;
export const STAGE_HEAD_AUDIENCE = 'api.staging.6529.io' as const;
export const MAX_SITE_AGE_MS = 60_000;
export const MAX_SITE_HEAD_BYTES = 1_536;

export type PublicSeat = Readonly<{
  profileId: string;
  address: string;
}>;

export type ReceiptHead = Readonly<{
  epochId: string;
  waveUuid: string;
  policyHash: string;
  pairCommitment: string;
  // Advance generation on loss or replacement, even on a later restoration
  // of the same values. Revision advances on each committed observation.
  generation: number;
  revision: number;
  issuedAtMs: number;
  expiresAtMs: number;
  viewerIndex: 0 | 1;
  viewerCommitment: string;
  challenge: string;
  webRef: string | null;
  desktopRef: string | null;
}>;

export type SignedSiteHead = Readonly<{
  payload: string;
  signature: string;
}>;

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const wallet = /^0x(?!0{40}$)[0-9a-f]{40}$/;

function requireSite(value: unknown): asserts value {
  if (!value) throw new Error('Staging observation unavailable');
}

export function isSiteWord(value: unknown): value is string {
  return typeof value === 'string' && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(value);
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function start(epochId: string, waveUuid: string) {
  requireSite(
    isSiteWord(epochId) && typeof waveUuid === 'string' && uuid.test(waveUuid)
  );
}

function seat(value: PublicSeat): readonly [string, string] {
  const { profileId, address } = value;
  requireSite(typeof profileId === 'string' && uuid.test(profileId));
  requireSite(typeof address === 'string' && wallet.test(address));
  return [profileId, address];
}

// Hash the exact UTF-8 bytes with SHA-256 and format 0x plus 64 lowercase
// hex digits. The setup authority computes this from the two approved
// accounts once. Neither their names nor this preimage are sent to peers.
export function pairCommitmentPayload(
  epochId: string,
  waveUuid: string,
  web: PublicSeat,
  desktop: PublicSeat
): string {
  start(epochId, waveUuid);
  const a = seat(web),
    b = seat(desktop);
  requireSite(a[0] !== b[0] && a[1] !== b[1]);
  return JSON.stringify([
    'stage.public-wave.pair.1',
    STAGE_HEAD_AUDIENCE,
    epochId,
    waveUuid,
    a,
    b
  ]);
}

export function viewerCommitmentPayload(
  epochId: string,
  waveUuid: string,
  viewerIndex: 0 | 1,
  viewer: PublicSeat
): string {
  start(epochId, waveUuid);
  requireSite(viewerIndex === 0 || viewerIndex === 1);
  return JSON.stringify([
    'stage.public-wave.viewer.1',
    STAGE_HEAD_AUDIENCE,
    epochId,
    waveUuid,
    viewerIndex,
    seat(viewer)
  ]);
}

// The worker signs exactly these UTF-8 bytes with its test-only P-256 key
// using SHA-256. The wire signature is 0x plus 128 lowercase hex digits of
// IEEE P1363 output. Null in either slot means no active link in that slot.
export function canonicalHead(h: ReceiptHead): string {
  const {
    epochId,
    waveUuid,
    policyHash,
    pairCommitment,
    generation,
    revision,
    issuedAtMs,
    expiresAtMs,
    viewerIndex,
    viewerCommitment,
    challenge,
    webRef,
    desktopRef
  } = h;
  start(epochId, waveUuid);
  requireSite(isSiteWord(policyHash) && isSiteWord(pairCommitment));
  requireSite(positive(generation) && positive(revision));
  requireSite(positive(issuedAtMs) && positive(expiresAtMs));
  requireSite(
    expiresAtMs > issuedAtMs && expiresAtMs - issuedAtMs <= MAX_SITE_AGE_MS
  );
  requireSite(viewerIndex === 0 || viewerIndex === 1);
  requireSite(isSiteWord(viewerCommitment) && isSiteWord(challenge));
  requireSite(webRef === null || isSiteWord(webRef));
  requireSite(desktopRef === null || isSiteWord(desktopRef));
  requireSite(webRef === null || webRef !== desktopRef);
  const text = JSON.stringify([
    STAGE_HEAD_DOMAIN,
    STAGE_HEAD_AUDIENCE,
    epochId,
    waveUuid,
    policyHash,
    pairCommitment,
    generation,
    revision,
    issuedAtMs,
    expiresAtMs,
    viewerIndex,
    viewerCommitment,
    challenge,
    webRef,
    desktopRef
  ]);
  requireSite(text.length <= MAX_SITE_HEAD_BYTES);
  return text;
}

// Parsing enforces the exact frame and canonical encoding only. Verification
// of the signature, challenge, approved selection and live owner is separate.
export function parseSiteHead(text: string): ReceiptHead {
  requireSite(typeof text === 'string' && text.length <= MAX_SITE_HEAD_BYTES);
  requireSite(/^[\x20-\x7e]+$/.test(text));
  const raw: unknown = JSON.parse(text);
  requireSite(Array.isArray(raw) && raw.length === 15);
  const [
    domain,
    audience,
    epochId,
    waveUuid,
    policyHash,
    pairCommitment,
    generation,
    revision,
    issuedAtMs,
    expiresAtMs,
    viewerIndex,
    viewerCommitment,
    challenge,
    webRef,
    desktopRef
  ] = raw as readonly unknown[];
  requireSite(domain === STAGE_HEAD_DOMAIN && audience === STAGE_HEAD_AUDIENCE);
  requireSite(typeof epochId === 'string' && typeof waveUuid === 'string');
  requireSite(
    typeof policyHash === 'string' && typeof pairCommitment === 'string'
  );
  requireSite(positive(generation) && positive(revision));
  requireSite(positive(issuedAtMs) && positive(expiresAtMs));
  requireSite(viewerIndex === 0 || viewerIndex === 1);
  requireSite(
    typeof viewerCommitment === 'string' && typeof challenge === 'string'
  );
  requireSite(webRef === null || typeof webRef === 'string');
  requireSite(desktopRef === null || typeof desktopRef === 'string');
  const head = Object.freeze({
    epochId,
    waveUuid,
    policyHash,
    pairCommitment,
    generation,
    revision,
    issuedAtMs,
    expiresAtMs,
    viewerIndex,
    viewerCommitment,
    challenge,
    webRef,
    desktopRef
  });
  requireSite(canonicalHead(head) === text);
  return head;
}
