import { ForbiddenException } from '@/exceptions';
import {
  ConnectionWrapper,
  dbSupplier,
  LazyDbAccessCompatibleService
} from '../../../sql-executor';
import { DbPoolName, DbQueryOptions } from '@/db-query.options';
import {
  ADDRESS_CONSOLIDATION_KEY,
  CONTENT_MODERATION_PROFILE_STATES_TABLE,
  IDENTITIES_TABLE,
  REFRESH_TOKENS_TABLE,
  WALLET_AUTH_SESSIONS_TABLE,
  WALLET_CONNECTION_SHARES_TABLE
} from '@/constants';
import {
  WalletAuthClientType,
  WalletAuthSessionEntity,
  WalletAuthSignatureFormat
} from '../../../entities/IWalletAuthSession';
import { WalletConnectionShareEntity } from '../../../entities/IWalletConnectionShare';

type RefreshTokenWalletAuthClientType = Exclude<WalletAuthClientType, 'web'>;

const CLIENT_TYPE_WEB: WalletAuthClientType = 'web';
const CLIENT_TYPE_NATIVE: RefreshTokenWalletAuthClientType = 'native';

type AuthDbConnection = ConnectionWrapper<any>;

function getDbOptions(connection?: AuthDbConnection): DbQueryOptions {
  return connection
    ? { wrappedConnection: connection }
    : { forcePool: DbPoolName.WRITE };
}

type CreateWalletAuthSessionParams = {
  readonly id: string;
  readonly address: string;
  readonly role: string | null;
  readonly clientType: WalletAuthClientType;
  readonly secretHash: string | null;
  readonly refreshTokenHash: string | null;
  readonly userAgentHash: string | null;
  readonly signatureDomain: string | null;
  readonly clientOrigin: string | null;
  readonly expiresAt: Date;
  readonly signatureFormat?: WalletAuthSignatureFormat | null;
  readonly requestOrigin?: string | null;
};

type CreateWalletConnectionShareParams = {
  readonly encryptedDeviceSetup: string | null;
  readonly id: string;
  readonly connectionShareCodeHash: string;
  readonly address: string;
  readonly role: string | null;
  readonly targetClientType: WalletAuthClientType;
  readonly expiresAt: Date;
};

// Keep both the signer and the delegated identity behind the same writer-side
// check. Reinstatement cannot reactivate credentials from before the change.
function allowedFor(subject: 'new' | 'session' | 'share'): string {
  const table =
    subject === 'session'
      ? WALLET_AUTH_SESSIONS_TABLE
      : WALLET_CONNECTION_SHARES_TABLE;
  const address = subject === 'new' ? ':address' : `${table}.address`;
  const role = subject === 'new' ? ':role' : `${table}.role`;
  const denied =
    subject === 'new'
      ? "m.status = 'SUSPENDED'"
      : `(m.status = 'SUSPENDED' or m.updated_at >= unix_timestamp(${table}.created_at) * 1000)`;
  return `not exists (
    select 1 from ${ADDRESS_CONSOLIDATION_KEY} a
    join ${IDENTITIES_TABLE} i on i.consolidation_key = a.consolidation_key
    join ${CONTENT_MODERATION_PROFILE_STATES_TABLE} m on m.profile_id = i.profile_id
    where a.address = ${address} and ${denied}
  ) and not exists (
    select 1 from ${CONTENT_MODERATION_PROFILE_STATES_TABLE} m
    where m.profile_id = ${role} and ${denied}
  )`;
}

export class AuthDb extends LazyDbAccessCompatibleService {
  async deleteLegacyRefreshTokenForAddress(address: string): Promise<void> {
    // `refresh_tokens.address` declares no collation, so it has the schema
    // default DB_TEXT_COLLATION (case-insensitive): rows stored with any
    // address casing match.
    await this.db.execute(
      `delete from ${REFRESH_TOKENS_TABLE} where address = :address`,
      { address }
    );
  }

  async createWalletAuthSession(
    params: CreateWalletAuthSessionParams,
    connection?: AuthDbConnection
  ): Promise<WalletAuthSessionEntity> {
    const inserted = await this.db.execute(
      `insert into ${WALLET_AUTH_SESSIONS_TABLE}
       (id, address, role, client_type, secret_hash, refresh_token_hash, user_agent_hash, signature_domain, client_origin, expires_at, signature_format, request_origin)
       select :id, :address, :role, :clientType, :secretHash, :refreshTokenHash, :userAgentHash, :signatureDomain, :clientOrigin, :expiresAt, :signatureFormat, :requestOrigin from dual where ${allowedFor('new')}`,
      {
        ...params,
        signatureFormat: params.signatureFormat ?? null,
        requestOrigin: params.requestOrigin ?? null
      },
      getDbOptions(connection)
    );
    if (this.db.getAffectedRows(inserted) !== 1) {
      throw new ForbiddenException('Account suspended');
    }
    return this.getWalletAuthSessionByIdOrThrow(params.id, connection);
  }

  // Read the writer on every authentication so a committed logout is visible
  // immediately. Never load session secrets or refresh hashes for bearer auth.
  async getActiveAccessSession(id: string) {
    return this.db.oneOrNull<
      Pick<
        WalletAuthSessionEntity,
        'address' | 'role' | 'client_type' | 'signature_format'
      >
    >(
      `select address, role, client_type, signature_format
       from ${WALLET_AUTH_SESSIONS_TABLE}
       where id = :id and revoked_at is null and expires_at > utc_timestamp(3) and ${allowedFor('session')}`,
      { id },
      { forcePool: DbPoolName.WRITE }
    );
  }

  async getActiveWebSessionBySecretHash(
    id: string,
    secretHash: string,
    now: Date
  ): Promise<WalletAuthSessionEntity | null> {
    return this.db.oneOrNull<WalletAuthSessionEntity>(
      `select * from ${WALLET_AUTH_SESSIONS_TABLE}
       where id = :id
         and client_type = :clientType
         and secret_hash = :secretHash
         and revoked_at is null
         and expires_at > :now and ${allowedFor('session')}`,
      { id, secretHash, now, clientType: CLIENT_TYPE_WEB },
      { forcePool: DbPoolName.WRITE }
    );
  }

  async getActiveWebSessionById(
    id: string,
    now: Date
  ): Promise<WalletAuthSessionEntity | null> {
    return this.db.oneOrNull<WalletAuthSessionEntity>(
      `select * from ${WALLET_AUTH_SESSIONS_TABLE}
       where id = :id
         and client_type = :clientType
         and revoked_at is null
         and expires_at > :now and ${allowedFor('session')}`,
      { id, now, clientType: CLIENT_TYPE_WEB },
      { forcePool: DbPoolName.WRITE }
    );
  }

  async getActiveNativeSessionByRefreshHash(
    address: string,
    refreshTokenHash: string,
    now: Date,
    clientType: RefreshTokenWalletAuthClientType = CLIENT_TYPE_NATIVE
  ): Promise<WalletAuthSessionEntity | null> {
    return this.db.oneOrNull<WalletAuthSessionEntity>(
      `select * from ${WALLET_AUTH_SESSIONS_TABLE}
       where address = :address
         and client_type = :clientType
         and refresh_token_hash = :refreshTokenHash
         and revoked_at is null
         and expires_at > :now and ${allowedFor('session')}`,
      { address, refreshTokenHash, now, clientType },
      { forcePool: DbPoolName.WRITE }
    );
  }

  async rotateWebSessionSecret(params: {
    readonly sessionId: string;
    readonly previousSecretHash: string;
    readonly nextSecretHash: string;
    readonly expiresAt: Date;
    readonly now: Date;
  }): Promise<WalletAuthSessionEntity | null> {
    const result = await this.db.execute(
      `update ${WALLET_AUTH_SESSIONS_TABLE}
       set secret_hash = :nextSecretHash,
           expires_at = :expiresAt,
           last_used_at = :now
       where id = :sessionId
         and client_type = :clientType
         and secret_hash = :previousSecretHash
         and revoked_at is null
         and expires_at > :now and ${allowedFor('session')}`,
      { ...params, clientType: CLIENT_TYPE_WEB }
    );
    if (this.db.getAffectedRows(result) !== 1) {
      return null;
    }
    return this.getWalletAuthSessionByIdOrThrow(params.sessionId);
  }

  async rotateNativeSessionRefreshToken(params: {
    readonly sessionId: string;
    readonly previousRefreshTokenHash: string;
    readonly nextRefreshTokenHash: string;
    readonly expiresAt: Date;
    readonly now: Date;
    readonly clientType?: RefreshTokenWalletAuthClientType;
  }): Promise<WalletAuthSessionEntity | null> {
    const clientType = params.clientType ?? CLIENT_TYPE_NATIVE;
    const result = await this.db.execute(
      `update ${WALLET_AUTH_SESSIONS_TABLE}
       set refresh_token_hash = :nextRefreshTokenHash,
           expires_at = :expiresAt,
           last_used_at = :now
       where id = :sessionId
         and client_type = :clientType
         and refresh_token_hash = :previousRefreshTokenHash
         and revoked_at is null
         and expires_at > :now and ${allowedFor('session')}`,
      { ...params, clientType }
    );
    if (this.db.getAffectedRows(result) !== 1) {
      return null;
    }
    return this.getWalletAuthSessionByIdOrThrow(params.sessionId);
  }

  async revokeWalletAuthSession(sessionId: string, now: Date): Promise<void> {
    await this.db.execute(
      `update ${WALLET_AUTH_SESSIONS_TABLE}
       set revoked_at = coalesce(revoked_at, :now)
       where id = :sessionId`,
      { sessionId, now }
    );
  }

  async revokeWalletAuthSessionByRefreshHash(
    refreshTokenHash: string,
    now: Date
  ): Promise<void> {
    await this.db.execute(
      `update ${WALLET_AUTH_SESSIONS_TABLE}
       set revoked_at = coalesce(revoked_at, :now)
       where refresh_token_hash = :refreshTokenHash`,
      { refreshTokenHash, now }
    );
  }

  async revokeWalletAuthSessionsForAddress(
    address: string,
    now: Date
  ): Promise<void> {
    await this.db.execute(
      `update ${WALLET_AUTH_SESSIONS_TABLE}
       set revoked_at = coalesce(revoked_at, :now)
       where address = :address and revoked_at is null`,
      { address, now }
    );
  }

  async createWalletConnectionShare(
    params: CreateWalletConnectionShareParams,
    connection?: AuthDbConnection
  ): Promise<WalletConnectionShareEntity> {
    const inserted = await this.db.execute(
      `insert into ${WALLET_CONNECTION_SHARES_TABLE}
       (id, connection_share_code_hash, address, role, target_client_type, expires_at, encrypted_device_setup)
       select :id, :connectionShareCodeHash, :address, :role, :targetClientType, :expiresAt, :encryptedDeviceSetup from dual where ${allowedFor('new')}`,
      params,
      getDbOptions(connection)
    );
    if (this.db.getAffectedRows(inserted) !== 1) {
      throw new ForbiddenException('Account suspended');
    }
    return this.getWalletConnectionShareByIdOrThrow(params.id, connection);
  }

  /**
   * Retires the live (unconsumed, unexpired) shares of a wallet for one
   * target that are of the same kind (with or without device setup), so a
   * new share is the only live one of its kind. Retired shares are marked
   * consumed without a session.
   */
  async retireLiveWalletConnectionShares(
    params: {
      readonly address: string;
      readonly targetClientType: WalletAuthClientType;
      readonly withDeviceSetup: boolean;
      readonly now: Date;
    },
    connection?: AuthDbConnection
  ): Promise<number> {
    const result = await this.db.execute(
      `update ${WALLET_CONNECTION_SHARES_TABLE}
       set consumed_at = :now
       where address = :address
         and target_client_type = :targetClientType
         and encrypted_device_setup is ${params.withDeviceSetup ? 'not null' : 'null'}
         and consumed_at is null
         and expires_at > :now`,
      {
        address: params.address,
        targetClientType: params.targetClientType,
        now: params.now
      },
      getDbOptions(connection)
    );
    return this.db.getAffectedRows(result);
  }

  async consumeWalletConnectionShare(
    params: {
      readonly connectionShareCodeHash: string;
      readonly targetClientType: WalletAuthClientType;
      readonly now: Date;
      readonly clientFamily?: string | null;
    },
    connection?: AuthDbConnection
  ): Promise<WalletConnectionShareEntity | null> {
    const result = await this.db.execute(
      `update ${WALLET_CONNECTION_SHARES_TABLE}
       set consumed_at = :now,
           consumed_client_family = :clientFamily
       where connection_share_code_hash = :connectionShareCodeHash
         and target_client_type = :targetClientType
         and consumed_at is null
         and expires_at > :now and ${allowedFor('share')}`,
      { ...params, clientFamily: params.clientFamily ?? null },
      getDbOptions(connection)
    );
    if (this.db.getAffectedRows(result) !== 1) {
      return null;
    }
    return this.db.oneOrNull<WalletConnectionShareEntity>(
      `select * from ${WALLET_CONNECTION_SHARES_TABLE}
       where connection_share_code_hash = :connectionShareCodeHash`,
      { connectionShareCodeHash: params.connectionShareCodeHash },
      getDbOptions(connection)
    );
  }

  async markWalletConnectionShareSession(
    shareId: string,
    sessionId: string,
    connection?: AuthDbConnection
  ): Promise<void> {
    const result = await this.db.execute(
      `update ${WALLET_CONNECTION_SHARES_TABLE}
       set consumed_session_id = :sessionId
       where id = :shareId`,
      { shareId, sessionId },
      getDbOptions(connection)
    );
    if (this.db.getAffectedRows(result) !== 1) {
      throw new Error(
        `Wallet connection share ${shareId} not found while marking consumed session`
      );
    }
  }

  private async getWalletAuthSessionByIdOrThrow(
    id: string,
    connection?: AuthDbConnection
  ): Promise<WalletAuthSessionEntity> {
    const session = await this.db.oneOrNull<WalletAuthSessionEntity>(
      `select * from ${WALLET_AUTH_SESSIONS_TABLE} where id = :id`,
      { id },
      getDbOptions(connection)
    );
    if (!session) {
      throw new Error(`Wallet auth session ${id} not found after write`);
    }
    return session;
  }

  private async getWalletConnectionShareByIdOrThrow(
    id: string,
    connection?: AuthDbConnection
  ): Promise<WalletConnectionShareEntity> {
    const share = await this.db.oneOrNull<WalletConnectionShareEntity>(
      `select * from ${WALLET_CONNECTION_SHARES_TABLE} where id = :id`,
      { id },
      getDbOptions(connection)
    );
    if (!share) {
      throw new Error(`Wallet connection share ${id} not found after write`);
    }
    return share;
  }
}

export const authDb = new AuthDb(dbSupplier);
