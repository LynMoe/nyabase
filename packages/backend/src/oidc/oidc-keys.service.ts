import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Transaction } from 'kysely';
import { sql } from 'kysely';
import { randomUUID } from 'node:crypto';
import {
  AuditAction,
  OIDC_KEY_RETIRE_GRACE_SECONDS,
  type OidcSigningKeyDto,
  Role,
} from '@nyabase/common';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';
import { PG_DATABASE } from '../platform/persistence-pg/tokens.js';
import { PgTransactionManager } from '../platform/persistence-pg/transaction.js';
import { lockOidcPolicy } from '../platform/persistence-pg/advisory-locks.js';
import { SshKeyCryptoService } from '../platform/ssh-key-crypto.service.js';
import { AuditService } from '../iam/audit.service.js';
import { type Actor, requireUserId } from '../iam/actor.js';
import { assertActorRole } from '../iam/administration.js';
import { generateRsaSigningKeyPair } from './oidc-crypto.js';

export interface ActiveSigningKey {
  id: string;
  kid: string;
  alg: 'RS256';
  privateKeyPem: string;
  publicJwk: Record<string, unknown>;
}

type KeyExecutor = Kysely<NyabaseDatabase> | Transaction<NyabaseDatabase>;

@Injectable()
export class OidcKeysService {
  private cachedActive: ActiveSigningKey | null = null;

  constructor(
    @Inject(PG_DATABASE)
    private readonly database: Kysely<NyabaseDatabase>,
    private readonly transactions: PgTransactionManager,
    private readonly crypto: SshKeyCryptoService,
    private readonly audit: AuditService,
  ) {}

  /** Returns the active decrypted signing key, lazily creating the first key on demand. */
  async ensureActiveSigningKey(): Promise<ActiveSigningKey> {
    if (this.cachedActive) return this.cachedActive;
    const existing = await this.selectActiveRow(this.database);
    if (existing) {
      const decrypted = this.decryptRow(existing);
      this.cachedActive = decrypted;
      return decrypted;
    }

    // Key generation runs outside the DB transaction.
    const generated = generateRsaSigningKeyPair();
    const encryptedPrivateKey = this.crypto.encrypt(generated.privateKeyPem);
    const winner = await this.transactions.run(async (transaction) => {
      await lockOidcPolicy(transaction);
      const raced = await this.selectActiveRow(transaction);
      if (raced) return raced;
      return transaction.insertInto('iam.oidc_signing_keys').values({
        id: randomUUID(),
        kid: generated.kid,
        alg: generated.alg,
        public_jwk: generated.publicJwk,
        encrypted_private_key: encryptedPrivateKey,
        status: 'active',
        created_at: new Date(),
        rotated_at: null,
        retires_at: null,
      }).returningAll().executeTakeFirstOrThrow();
    });
    const decrypted = this.decryptRow(winner);
    this.cachedActive = decrypted;
    return decrypted;
  }

  /** Public JWKS containing the active key plus any retiring keys still inside their grace window. */
  async jwks(): Promise<{ keys: Array<Record<string, unknown>> }> {
    await this.ensureActiveSigningKey();
    const rows = await this.database.selectFrom('iam.oidc_signing_keys')
      .select(['public_jwk'])
      .where((eb) => eb.or([
        eb('status', '=', 'active'),
        eb.and([
          eb('status', '=', 'retiring'),
          eb('retires_at', '>', sql<Date>`clock_timestamp()`),
        ]),
      ]))
      .orderBy('created_at', 'desc')
      .execute();
    return {
      keys: rows.map((row) => parseJwk(row.public_jwk)),
    };
  }

  /** Key summaries without decrypting private keys (safe even if key encryption secret changed). */
  async listSummaries(): Promise<OidcSigningKeyDto[]> {
    const rows = await this.database.selectFrom('iam.oidc_signing_keys')
      .select(['id', 'kid', 'alg', 'status', 'created_at', 'rotated_at', 'retires_at'])
      .where((eb) => eb.or([
        eb('status', '=', 'active'),
        eb.and([
          eb('status', '=', 'retiring'),
          eb('retires_at', '>', sql<Date>`clock_timestamp()`),
        ]),
      ]))
      .orderBy('created_at', 'desc')
      .execute();
    return rows.map((row) => this.toDto(row));
  }

  /**
   * Rotate the signing key: generate a fresh RSA-2048 keypair, move the previous
   * active key to `retiring` for 24h so in-flight ID tokens still verify, and
   * activate the new key.
   */
  async rotate(actor: Actor): Promise<OidcSigningKeyDto> {
    const actorId = requireUserId(actor);
    const generated = generateRsaSigningKeyPair();
    const encryptedPrivateKey = this.crypto.encrypt(generated.privateKeyPem);

    const created = await this.transactions.run(async (transaction) => {
      await lockOidcPolicy(transaction);
      await assertActorRole(transaction, actorId, Role.Admin);

      const now = new Date();
      const retiresAt = new Date(now.getTime() + OIDC_KEY_RETIRE_GRACE_SECONDS * 1_000);
      await transaction.updateTable('iam.oidc_signing_keys')
        .set({ status: 'retired' })
        .where('status', '=', 'retiring')
        .where('retires_at', '<=', now)
        .execute();
      const retired = await transaction.updateTable('iam.oidc_signing_keys')
        .set({ status: 'retiring', rotated_at: now, retires_at: retiresAt })
        .where('status', '=', 'active')
        .returning('kid')
        .executeTakeFirst();
      const inserted = await transaction.insertInto('iam.oidc_signing_keys').values({
        id: randomUUID(),
        kid: generated.kid,
        alg: generated.alg,
        public_jwk: generated.publicJwk,
        encrypted_private_key: encryptedPrivateKey,
        status: 'active',
        created_at: now,
        rotated_at: null,
        retires_at: null,
      }).returningAll().executeTakeFirstOrThrow();

      await this.audit.append(
        transaction,
        actorId,
        AuditAction.RotateOidcSigningKey,
        inserted.id,
        'oidc',
        { kid: inserted.kid, previousKid: retired?.kid ?? null, alg: inserted.alg },
      );
      return inserted;
    });

    this.cachedActive = {
      id: created.id,
      kid: created.kid,
      alg: 'RS256',
      privateKeyPem: generated.privateKeyPem,
      publicJwk: generated.publicJwk,
    };
    return this.toDto(created);
  }

  clearCache(): void {
    this.cachedActive = null;
  }

  private selectActiveRow(executor: KeyExecutor) {
    return executor.selectFrom('iam.oidc_signing_keys')
      .selectAll()
      .where('status', '=', 'active')
      .executeTakeFirst();
  }

  private decryptRow(row: {
    id: string;
    kid: string;
    alg: string;
    public_jwk: Record<string, unknown>;
    encrypted_private_key: string;
  }): ActiveSigningKey {
    return {
      id: row.id,
      kid: row.kid,
      alg: row.alg as 'RS256',
      privateKeyPem: this.crypto.decrypt(row.encrypted_private_key),
      publicJwk: parseJwk(row.public_jwk),
    };
  }

  private toDto(row: {
    id: string;
    kid: string;
    alg: string;
    status: string;
    created_at: Date;
    rotated_at: Date | null;
    retires_at: Date | null;
  }): OidcSigningKeyDto {
    return {
      id: row.id,
      kid: row.kid,
      alg: row.alg,
      status: row.status as OidcSigningKeyDto['status'],
      createdAt: row.created_at.toISOString(),
      rotatedAt: row.rotated_at?.toISOString() ?? null,
      retiresAt: row.retires_at?.toISOString() ?? null,
    };
  }
}

function parseJwk(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') return JSON.parse(value) as Record<string, unknown>;
  return value as Record<string, unknown>;
}
