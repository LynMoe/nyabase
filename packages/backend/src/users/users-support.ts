import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Kysely, Transaction } from 'kysely';
import {
  FailureCode,
  normalizeUserEmail,
  type Role,
  userEmailProblem,
  UserStatus,
} from '@nyabase/common';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';

export const MAX_LIFETIME_USERS = 4_096;

export interface IamUser {
  id: string;
  numericId: number;
  username: string;
  passwordHash: string;
  displayName: string;
  email: string | null;
  status: UserStatus;
  authVersion: number;
  role: Role;
  note: string | null;
  mustChangePassword: boolean;
  lastLoginAt: Date | null;
  lastActiveAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Lowest free id in 1..=4096 (ids of deleted users stay occupied, so they are never reused). */
export function pickNextUserNumericId(used: Iterable<number>): number | null {
  const occupied = new Set<number>();
  for (const id of used) occupied.add(Number(id));
  for (let id = 1; id <= MAX_LIFETIME_USERS; id += 1) {
    if (!occupied.has(id)) return id;
  }
  return null;
}

/**
 * The generated password is written straight to stderr, not through the Nest
 * logger: `server.logLevel=error` would drop a warn, and no later boot
 * generates another one (an active admin then exists), so a filtered line
 * locks the operator out. Development/test runtimes never generate one, and
 * tests that force production stub `process.stderr.write`.
 */
export function announceGeneratedAdminPassword(password: string): void {
  process.stderr.write([
    '',
    '[nyabase] Created the administrator account "admin" with a generated password:',
    `[nyabase]     ${password}`,
    '[nyabase] It is shown only this once and never logged again. Sign in and change it now',
    '[nyabase] (set auth.adminInitPassword / ADMIN_INIT_PASSWORD to choose it yourself).',
    '',
    '',
  ].join('\n'));
}

export function normalizeUserDisplayName(value: string): string {
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > 128) {
    throw new BadRequestException(
      'Display name must contain 1-128 non-whitespace characters',
    );
  }
  return normalized;
}

export function parseOptionalUserEmail(value: string | null | undefined): string | null {
  const normalized = normalizeUserEmail(value);
  if (normalized === null) return null;
  const problem = userEmailProblem(normalized);
  if (problem) throw new BadRequestException(problem);
  return normalized;
}

export async function assertUserEmailAvailable(
  executor: Kysely<NyabaseDatabase> | Transaction<NyabaseDatabase>,
  email: string,
  excludeUserId?: string,
): Promise<void> {
  let query = executor.selectFrom('iam.users')
    .select('id')
    .where('email', '=', email)
    .where('status', '!=', UserStatus.Deleted);
  if (excludeUserId) query = query.where('id', '!=', excludeUserId);
  if (await query.executeTakeFirst()) {
    throw new ConflictException({
      code: FailureCode.UserEmailConflict,
      message: 'Email address is already in use',
    });
  }
}

export function mapUserRow(row: {
  id: string;
  numeric_id: number;
  username: string;
  password_hash: string;
  display_name: string;
  email: string | null;
  status: string;
  auth_version: number;
  role: string;
  note: string | null;
  must_change_password: boolean;
  last_login_at: Date | null;
  last_active_at: Date | null;
  created_at: Date;
  updated_at: Date;
}): IamUser {
  return {
    id: row.id,
    numericId: row.numeric_id,
    username: row.username,
    passwordHash: row.password_hash,
    displayName: row.display_name,
    email: row.email,
    status: row.status as UserStatus,
    authVersion: row.auth_version,
    role: row.role as Role,
    note: row.note,
    mustChangePassword: row.must_change_password,
    lastLoginAt: row.last_login_at,
    lastActiveAt: row.last_active_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
