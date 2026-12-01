import { recoverAddress } from 'ethers';
import type { KmsWallet } from '@/kms/kms-keys';
import {
  ChainTypedData,
  isIdentityJoin,
  JOIN_ROLE_JOINER as ROLE_JOINER,
  JOIN_ROLE_SIGNER as ROLE_SIGNER,
  joinTermsOf,
  typedDataDigest,
  WALLET_KEY_TYPE
} from './chain-typed-data';

// The second signature of a bot's identity join, by the bot's KMS wallet.
// A wallet already in the bot's identity holds the join on 6529.io (role 0,
// /network/identity); this signs it as the joining wallet (role 4) after
// checking it is exactly that join: the bot's identity, a wallet of that
// identity signing first, this wallet joining, and typed data that hashes
// to the txId signed. The relay submits it once both have signed.

const POLL_EVERY_MS = 5_000;
const MAX_POLLS = 120;

/** A held operation as GET /chain/pending shows it. */
export interface PendingOperationView {
  readonly tx_id: string;
  readonly op_type: string | number;
  readonly principal: string | null;
  readonly typed_data: ChainTypedData;
  readonly expires_at: number;
  readonly status: string;
  readonly final: boolean;
  readonly last_error?: string | null;
  readonly result?: unknown;
  readonly signers: readonly {
    readonly role: number;
    readonly key_type: number;
    readonly signer: string;
    readonly signed: boolean;
  }[];
}

/** The bot's identity on the 6529 Network, as the gateway shows it. */
export interface BotIdentity {
  readonly principalId: string;
  readonly handle: string | null;
  readonly wallets: readonly string[];
  readonly mergedInto?: string | null;
}

/** A join checked to be the one to sign, with what the operator sees. */
export interface VerifiedBotJoin {
  readonly txId: string;
  readonly principal: string;
  /** The identity's wallet, which signed in role 0. */
  readonly signer: string;
  /** The KMS wallet, signing in role 4. */
  readonly joiner: string;
  /** The header's maxFee, as the draft gives it. */
  readonly maxFee: string;
  /** Unix ms. */
  readonly expiresAt: number;
  readonly domainName: string;
}

const lower = (value: unknown) =>
  typeof value === 'string' ? value.trim().toLowerCase() : '';

function signerIn(
  op: PendingOperationView,
  role: number
): PendingOperationView['signers'][number] | undefined {
  return op.signers.find(
    (it) => it.role === role && it.key_type === WALLET_KEY_TYPE
  );
}

/**
 * The one held identity join of the bot's identity that waits for this
 * wallet's signature. Throws when there is none, or more than one.
 */
export function selectBotJoin(
  ops: readonly PendingOperationView[],
  wallet: string,
  identity: BotIdentity,
  nowMs: number
): PendingOperationView {
  const me = lower(wallet);
  const waiting = ops.filter(
    (op) =>
      isIdentityJoin(op.op_type) &&
      op.status === 'PENDING' &&
      op.expires_at > nowMs &&
      lower(signerIn(op, ROLE_JOINER)?.signer) === me
  );
  if (!waiting.length) {
    throw new Error(
      `No held identity join waits for ${me}: a wallet of the bot's identity adds it first, on 6529.io/network/identity`
    );
  }
  const principal = lower(identity.principalId);
  const ofBot = waiting.filter((op) => lower(op.principal) === principal);
  if (!ofBot.length) {
    throw new Error(
      `The identity joins waiting for ${me} are of other identities (${waiting
        .map((op) => op.principal)
        .join(', ')}), not of ${principal}`
    );
  }
  if (ofBot.length > 1) {
    throw new Error(
      `${ofBot.length} identity joins of ${principal} wait for ${me}; cancel all but one: ${ofBot
        .map((op) => op.tx_id)
        .join(', ')}`
    );
  }
  return ofBot[0];
}

/**
 * Checks a held join before the KMS wallet signs its txId: its typed data
 * hashes to the txId and is an IdentityJoin of the bot's identity, a wallet
 * the identity holds now signed first, this wallet joins, and it has not
 * expired. Throws on anything else.
 */
export function verifyBotJoin(
  op: PendingOperationView,
  wallet: string,
  identity: BotIdentity,
  nowMs: number
): VerifiedBotJoin {
  const me = lower(wallet);
  const txId = lower(op.tx_id);
  if (typedDataDigest(op.typed_data) !== txId) {
    throw new Error(`The join's typed data does not hash to its tx_id ${txId}`);
  }
  const terms = joinTermsOf(op.typed_data);
  if (!terms) {
    throw new Error(`${txId} is no identity join's typed data`);
  }
  const principal = lower(identity.principalId);
  if (terms.principal !== principal || lower(op.principal) !== principal) {
    throw new Error(
      `${txId} joins identity ${terms.principal}, not the bot's ${principal}`
    );
  }
  if (identity.mergedInto) {
    throw new Error(
      `The bot's identity was merged into ${identity.mergedInto}`
    );
  }
  if (terms.joiner !== me) {
    throw new Error(`${txId} adds ${terms.joiner}, not ${me}`);
  }
  const wallets = identity.wallets.map(lower);
  if (wallets.includes(me)) {
    throw new Error(`${me} is in the bot's identity already`);
  }
  if (!wallets.includes(terms.signer)) {
    throw new Error(
      `${txId} was signed first by ${terms.signer}, which is not one of the identity's wallets now`
    );
  }
  const first = signerIn(op, ROLE_SIGNER);
  const second = signerIn(op, ROLE_JOINER);
  if (lower(first?.signer) !== terms.signer || !first?.signed) {
    throw new Error(`${terms.signer} has not signed ${txId} first`);
  }
  if (lower(second?.signer) !== me || second?.signed) {
    throw new Error(`${txId} does not wait for ${me}'s signature`);
  }
  if (terms.expiresAt <= nowMs || op.expires_at <= nowMs) {
    throw new Error(`${txId} has expired`);
  }
  const header = (op.typed_data.message as { header?: { maxFee?: unknown } })
    .header;
  return {
    txId,
    principal,
    signer: terms.signer,
    joiner: me,
    maxFee: String(header?.maxFee ?? 'unknown'),
    expiresAt: Math.min(terms.expiresAt, op.expires_at),
    domainName: String(op.typed_data.domain?.name ?? '')
  };
}

/** What the operator reads before typing yes. */
export function describeBotJoin(join: VerifiedBotJoin, handle: string): string {
  return [
    `Operation IDENTITY_JOIN (${join.domainName})`,
    `tx_id ${join.txId}`,
    `Identity ${join.principal} (@${handle})`,
    `Signed first by ${join.signer} (a wallet of the identity)`,
    `Joining wallet ${join.joiner} (the bot's KMS wallet, signing now)`,
    `Fee: up to ${join.maxFee} (header maxFee, charged to the identity)`,
    `Expires ${new Date(join.expiresAt).toISOString()}`,
    ''
  ].join('\n');
}

/** A minimal fetch: what the flow uses of the global one. */
export type JsonFetch = (
  url: string,
  init: {
    readonly method: 'GET' | 'POST';
    readonly headers: Record<string, string>;
    readonly body?: string;
  }
) => Promise<{ readonly status: number; json(): Promise<unknown> }>;

export interface BotIdentityJoinIo {
  readonly fetch: JsonFetch;
  readonly identityByHandle: (handle: string) => Promise<BotIdentity | null>;
  readonly info: (text: string) => void;
  readonly readLine: () => Promise<string>;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export interface BotIdentityJoinOptions {
  readonly wallet: KmsWallet;
  readonly handle: string;
  /** The 6529.io API, e.g. https://api.6529.io/api. */
  readonly api: string;
  readonly yes: boolean;
}

class Api {
  token: string | null = null;

  constructor(
    private readonly base: string,
    private readonly fetch: JsonFetch
  ) {}

  async call<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown
  ): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    const response = await this.fetch(`${this.base}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const json = (await response.json().catch(() => null)) as T & {
      error?: unknown;
    };
    if (response.status < 200 || response.status >= 300) {
      const error = (json as { error?: unknown } | null)?.error;
      throw new Error(
        `${method} ${path.split('?')[0]}: ${response.status}${
          typeof error === 'string' ? ` ${error}` : ''
        }`
      );
    }
    return json;
  }
}

/** Signs in to the 6529.io API as the KMS wallet (native session). */
async function signIn(
  api: Api,
  wallet: KmsWallet,
  address: string
): Promise<{ refreshToken: string | null }> {
  const nonce = await api.call<{
    signable_message?: unknown;
    server_signature?: unknown;
  }>('GET', `/auth/session-nonce?signer_address=${address}&client_type=native`);
  const message = nonce.signable_message;
  if (
    typeof message !== 'string' ||
    typeof nonce.server_signature !== 'string' ||
    !message.toLowerCase().includes(address) ||
    !message.includes('Session Type: native')
  ) {
    throw new Error(
      "The API's sign-in message is not a native sign-in of this wallet"
    );
  }
  const login = await api.call<{
    access_token?: unknown;
    native_refresh_token?: unknown;
  }>('POST', '/auth/session-login', {
    client_type: 'native',
    client_address: address,
    client_signature: await wallet.signMessage(message),
    server_signature: nonce.server_signature
  });
  if (typeof login.access_token !== 'string') {
    throw new Error('The API gave no access token');
  }
  api.token = login.access_token;
  return {
    refreshToken:
      typeof login.native_refresh_token === 'string'
        ? login.native_refresh_token
        : null
  };
}

function outcomeOf(op: PendingOperationView): string {
  const tx = (op.result as { tx?: { status?: unknown } } | null)?.tx;
  return [
    `Status ${op.status}${op.final ? ' (final)' : ''}`,
    tx?.status ? `chain tx ${String(tx.status)}` : null,
    op.last_error ? `error: ${op.last_error}` : null
  ]
    .filter(Boolean)
    .join(', ');
}

/**
 * The operator flow: sign in as the KMS wallet, find and check the held
 * join, confirm, sign it in role 4, and wait for it to be final. Returns
 * the last state read.
 */
export async function runBotIdentityJoin(
  options: BotIdentityJoinOptions,
  io: BotIdentityJoinIo
): Promise<PendingOperationView> {
  const address = await options.wallet.address();
  io.info(`KMS wallet ${address}\n`);
  const identity = await io.identityByHandle(options.handle);
  if (!identity) {
    throw new Error(`No identity holds the handle ${options.handle}`);
  }
  const api = new Api(options.api, io.fetch);
  const session = await signIn(api, options.wallet, address);
  try {
    const { data } = await api.call<{ data?: PendingOperationView[] }>(
      'GET',
      '/chain/pending'
    );
    const op = selectBotJoin(data ?? [], address, identity, io.now());
    const join = verifyBotJoin(op, address, identity, io.now());
    io.info(describeBotJoin(join, options.handle));
    if (!options.yes) {
      io.info('Type yes to sign it with the KMS wallet: ');
      if ((await io.readLine()).trim() !== 'yes') {
        throw new Error('Not signed');
      }
    }
    const sig = await options.wallet.signDigest(join.txId);
    if (recoverAddress(join.txId, sig).toLowerCase() !== address) {
      throw new Error('The KMS signature does not recover to the wallet');
    }
    let state = await api.call<PendingOperationView>(
      'POST',
      `/chain/pending/${join.txId}/signatures`,
      { role: ROLE_JOINER, key_type: WALLET_KEY_TYPE, sig }
    );
    io.info(`Signed. ${outcomeOf(state)}\n`);
    for (let poll = 0; !state.final && poll < MAX_POLLS; poll++) {
      await io.sleep(POLL_EVERY_MS);
      state = await api.call<PendingOperationView>(
        'GET',
        `/chain/pending/${join.txId}`
      );
    }
    io.info(
      state.final
        ? `${outcomeOf(state)}\n`
        : `Not final yet: ${outcomeOf(state)}; read GET /chain/pending/${join.txId} later\n`
    );
    if (state.final && state.status === 'SUBMITTED') {
      io.info(
        `Once the identity mirror has copied it, GET ${options.api}/identities/${address} shows the bot's profile.\n`
      );
    }
    return state;
  } finally {
    if (session.refreshToken) {
      // Best effort: the session's refresh token is no use after this.
      await api
        .call('POST', '/auth/session-logout', {
          client_type: 'native',
          client_address: address,
          native_refresh_token: session.refreshToken
        })
        .catch(() => undefined);
    }
  }
}
