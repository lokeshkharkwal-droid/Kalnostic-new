import { Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { JwtSignOptions } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { AccountKind, BranchType, StaffStatus } from '@prisma/client';
import { createHash, randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { PasswordService } from '../security/password.service';
import { UsersService } from '../users/users.service';
import { TenantService } from '../tenant/tenant.service';
import { BranchService } from '../branch/branch.service';
import { AuthRoleService } from '../auth-role/auth-role.service';
import {
  PROFILE_LABELS,
  ProfileKey,
} from '../permissions/constants/profile-registry.constant';
import { JwtPayload, JwtProfileEntry } from './types/jwt-payload.type';
import { LoginDto } from './dto/login.dto';
import { SwitchProfileDto } from './dto/switch-profile.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import {
  AccountInactiveException,
  AccountLockedException,
  BusinessLoginNotAllowedForPatientException,
  InvalidCredentialsException,
  InvalidPasswordException,
  InvalidRefreshTokenException,
  ProfileSwitchDeniedException,
} from './exceptions/auth.exceptions';
import { BUSINESS_TOKEN_TYPE } from '../patient-auth/constants/patient-auth.constant';

const MAX_FAILED_ATTEMPTS = 10;
const LOCK_DURATION_MINUTES = 15;

/**
 * Resolve the `referral_panel_id` JWT claim: the panel id of the active profile
 * when (and only when) that profile's role is `b2b_referring_panel`.
 * @param profiles the person's active branch profiles (with role relation)
 * @param activeBranchId the resolved active branch id (null for tenant-level)
 * @param activeProfileKey the resolved active role key
 */
export function resolveReferralPanelClaim(
  profiles: Array<{
    branchId: string | null;
    authRole: { key: string } | null;
    referralPanelId: string | null;
  }>,
  activeBranchId: string | null,
  activeProfileKey: string | null,
): string | null {
  if (activeProfileKey !== 'b2b_referring_panel') return null;
  const active = profiles.find(
    (p) =>
      p.branchId === activeBranchId && p.authRole?.key === activeProfileKey,
  );
  return active?.referralPanelId ?? null;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly accessTtl: JwtSignOptions['expiresIn'];
  private readonly refreshDays: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly passwordService: PasswordService,
    private readonly usersService: UsersService,
    private readonly tenantService: TenantService,
    private readonly branchService: BranchService,
    private readonly authRoleService: AuthRoleService,
    private readonly config: ConfigService,
  ) {
    this.accessTtl = this.config.get<string>(
      'JWT_ACCESS_TTL',
      '15m',
    ) as JwtSignOptions['expiresIn'];
    this.refreshDays = this.config.get<number>('JWT_REFRESH_TTL_DAYS', 30);
  }

  /**
   * Authenticate with identifier (phone/email/system_username) + password.
   * Enforces lockout (10 attempts → 15 min) and issues an access+refresh pair.
   * @param dto credentials + optional tenant slug
   * @param clientIp client IP (audit)
   */
  async login(
    dto: LoginDto,
    clientIp: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const credentials = await this.findLoginCredentials(dto.identifier);
    if (!credentials) {
      // Nobody holds it (a PATIENT login holding the same number is not looked at here): same
      // password work and same answer as a wrong password.
      await this.passwordService.verifyDummy(dto.password);
      throw new InvalidCredentialsException();
    }
    if (credentials.lockedUntil && credentials.lockedUntil > new Date()) {
      throw new AccountLockedException(credentials.lockedUntil);
    }

    const person = await this.prisma.person.findFirst({
      where: { id: credentials.personId, deletedAt: null },
    });
    if (!person || !person.isActive) {
      throw new AccountInactiveException(credentials.personId);
    }

    const passwordMatch = await this.passwordService.verify(
      dto.password,
      credentials.passwordHash,
    );
    if (!passwordMatch) {
      const updated = await this.prisma.personCredentials.update({
        where: { id: credentials.id },
        data: { failedAttempts: { increment: 1 } },
        select: { failedAttempts: true },
      });
      if (updated.failedAttempts >= MAX_FAILED_ATTEMPTS) {
        const lockedUntil = new Date(
          Date.now() + LOCK_DURATION_MINUTES * 60_000,
        );
        await this.prisma.personCredentials.update({
          where: { id: credentials.id },
          data: { lockedUntil },
        });
        throw new AccountLockedException(lockedUntil);
      }
      throw new InvalidCredentialsException();
    }

    // Defensive guard only: business login reads STAFF logins only (see
    // `findLoginCredentials`), so a patient-only identity can no longer get here. Kept in case a
    // patient-only person ever holds a STAFF-kind login through bad data. Staff always carry
    // isStaff=true (users/tenant creation), so this can't lock out legitimate staff.
    if (person.isPatient && !person.isStaff) {
      throw new BusinessLoginNotAllowedForPatientException(person.id);
    }

    await this.prisma.personCredentials.update({
      where: { id: credentials.id },
      data: {
        failedAttempts: 0,
        lockedUntil: null,
        lastLoginAt: new Date(),
        lastLoginIp: clientIp,
      },
    });

    let tenantId: string;
    if (dto.tenantSlug) {
      const tenant = await this.tenantService.findBySlug(dto.tenantSlug);
      tenantId = tenant.id;
    } else {
      tenantId = person.ownerTenantId ?? '';
    }

    // Tenant-global staff status (User Management v2.0): a staff member whose
    // membership is INACTIVE cannot log in to that tenant, even though the
    // platform-level Person is still active (so they remain usable elsewhere).
    await this.assertMembershipActive(person.id, tenantId);

    this.logger.log(`Login successful: person ${person.id} from ${clientIp}`);
    return this.issueTokens(person.id, tenantId, null, null, clientIp);
  }

  /**
   * Rotate a refresh token: validate, mark the old one used, re-check that the
   * person, membership and stored (branch + role) assignment are still live, and
   * issue a new pair with the same context — or the default context if the
   * stored assignment was revoked, re-roled, or its branch deleted.
   * @param refreshTokenValue raw refresh token from the client
   * @param clientIp client IP (audit)
   */
  async refresh(
    refreshTokenValue: string,
    clientIp: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const tokenHash = this.hashToken(refreshTokenValue);
    const stored = await this.prisma.refreshToken.findFirst({
      where: { tokenHash, deletedAt: null },
      include: { authRole: true },
    });
    if (
      !stored ||
      // Patient refresh tokens must not be redeemable on business auth.
      stored.tokenType !== BUSINESS_TOKEN_TYPE ||
      stored.isUsed ||
      stored.isRevoked ||
      stored.expiresAt < new Date()
    ) {
      throw new InvalidRefreshTokenException();
    }

    await this.prisma.refreshToken.update({
      where: { id: stored.id },
      data: { isUsed: true },
    });

    // Re-validate the session against current state: the access token is
    // self-contained, so refresh is the only point where deactivation, a revoked
    // assignment, a role change or a deleted branch can take effect.
    const person = await this.prisma.person.findFirst({
      where: { id: stored.personId, deletedAt: null },
      select: {
        isActive: true,
        ownerTenantId: true,
        isPatient: true,
        isStaff: true,
      },
    });
    if (!person || !person.isActive) {
      throw new AccountInactiveException(stored.personId);
    }
    // Mirror the login hardening: a patient-only identity can't refresh into a
    // business session either.
    if (person.isPatient && !person.isStaff) {
      throw new BusinessLoginNotAllowedForPatientException(stored.personId);
    }
    const tenantId = person.ownerTenantId ?? '';
    await this.assertMembershipActive(stored.personId, tenantId);

    // Restore the switched profile from the role relation (stable key) — but
    // only while that assignment is still live. Otherwise fall back to the
    // default profile, exactly as a fresh login would.
    const profileKey = stored.authRole?.key ?? null;
    const contextIsLive = profileKey
      ? await this.hasActiveAssignment(
          stored.personId,
          tenantId,
          stored.branchId,
          profileKey,
        )
      : stored.branchId === null;
    if (!contextIsLive) {
      this.logger.log(
        `Refresh: person ${stored.personId} context ${profileKey ?? 'none'} @ ${stored.branchId ?? 'tenant'} is no longer valid — falling back to the default profile`,
      );
    }
    return this.issueTokens(
      stored.personId,
      tenantId,
      contextIsLive ? stored.branchId : null,
      contextIsLive ? profileKey : null,
      clientIp,
    );
  }

  /**
   * Switch the active profile context, issuing a fresh access + refresh token
   * pair that captures the new branch/profile. Rotating the refresh token is
   * essential: the stored refresh-token context drives `refresh()`, so without
   * it the user would silently revert to their previous branch within one
   * access-token lifetime. Session-only — the default profile (`isDefault`) is
   * left untouched, so a fresh login still lands on the admin-set default.
   * @param personId logged-in person
   * @param tenantId current tenant context
   * @param dto target branch + profile
   * @param clientIp client IP (audit)
   * @returns a new access + refresh token pair for the switched context
   * @throws ProfileSwitchDeniedException if the target assignment is missing,
   *   inactive, on a deactivated branch, or on a deleted branch
   */
  async switchProfile(
    personId: string,
    tenantId: string,
    dto: SwitchProfileDto,
    clientIp: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const branchId = dto.branchId ?? null;
    const assignment = await this.hasActiveAssignment(
      personId,
      tenantId,
      branchId,
      dto.profileKey,
    );
    if (!assignment) {
      throw new ProfileSwitchDeniedException(
        branchId ?? 'tenant',
        dto.profileKey,
      );
    }
    const payload = await this.buildJwtPayload(
      personId,
      tenantId,
      branchId,
      dto.profileKey,
    );
    const accessToken = this.jwtService.sign(payload, {
      expiresIn: this.accessTtl,
    });
    const refreshToken = await this.createRefreshToken(payload, clientIp);
    this.logger.log(
      `Profile switched: person ${personId} -> ${dto.profileKey} @ ${branchId ?? 'tenant'}`,
    );
    return { accessToken, refreshToken };
  }

  /**
   * Change the caller's password after verifying the current one.
   * @param personId the person changing their password
   * @param dto current + new password
   */
  async changePassword(
    personId: string,
    dto: ChangePasswordDto,
  ): Promise<void> {
    const credentials = await this.prisma.personCredentials.findUnique({
      where: { personId },
    });
    if (!credentials) {
      throw new InvalidCredentialsException();
    }
    const currentMatch = await this.passwordService.verify(
      dto.currentPassword,
      credentials.passwordHash,
    );
    if (!currentMatch) {
      throw new InvalidCredentialsException();
    }
    const policyError = this.passwordService.validate(dto.newPassword);
    if (policyError) {
      throw new InvalidPasswordException(policyError);
    }
    const newHash = await this.passwordService.hash(dto.newPassword);
    await this.prisma.personCredentials.update({
      where: { personId },
      data: { passwordHash: newHash, isTempPassword: false },
    });
    this.logger.log(`Password changed for person ${personId}`);
  }

  /**
   * Revoke all of a person's refresh tokens (logout from all devices).
   * @param personId person to log out
   */
  async revokeAllTokens(personId: string): Promise<void> {
    await this.prisma.refreshToken.updateMany({
      where: { personId, isRevoked: false },
      data: { isRevoked: true },
    });
    this.logger.log(`All tokens revoked for person ${personId}`);
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  /**
   * Find the STAFF login row for what was typed (phone, email or username). Only STAFF logins
   * are looked at (decided 2026-12-03): a patient login may hold the same phone or email, and it
   * is never read, counted against or answered here, so wrong guesses at the business sign-in
   * cannot lock a patient out of the portal and a patient password cannot reveal itself as right
   * by a different reply. A patient who types their number here simply gets the same "invalid
   * credentials" as anyone else. One query, served by the partial unique indexes.
   * @param identifier the phone, email or username that was typed
   */
  private findLoginCredentials(identifier: string) {
    return this.prisma.personCredentials.findFirst({
      where: {
        OR: [
          { phone: identifier },
          { email: identifier },
          { systemUsername: identifier },
        ],
        accountKind: AccountKind.STAFF,
        deletedAt: null,
      },
    });
  }

  /**
   * Build the complete JWT payload, embedding all branch+profile assignments
   * for the switcher UI (CLAUDE.md §5.1).
   *
   * The payload is built from tenant-scoped tables (`user_branch_profiles`,
   * `branches`), but token issuance (login/refresh) happens before a request
   * tenant context exists. Under enforced RLS (`RLS_ENABLED=true` + a non-owner
   * DB role, as on the server) those reads return zero rows unless
   * `app.current_tenant_id` is set — which silently emptied `profiles[]` and
   * `active_*` on the server while working locally (superuser bypasses RLS).
   * Scope the reads to the caller's own tenant; cross-tenant bypass stays
   * limited to SiteAdmin (CLAUDE.md §4.7).
   */
  private buildJwtPayload(
    personId: string,
    tenantId: string,
    activeBranchId: string | null,
    activeProfile: string | null,
  ): Promise<JwtPayload> {
    return this.prisma.runWithTenant(tenantId, () =>
      this.buildJwtPayloadScoped(
        personId,
        tenantId,
        activeBranchId,
        activeProfile,
      ),
    );
  }

  /**
   * Assemble the JWT payload. Must run inside a tenant RLS context (see
   * {@link buildJwtPayload}) so the `user_branch_profiles` / `branches` reads
   * resolve their row-level policies.
   */
  private async buildJwtPayloadScoped(
    personId: string,
    tenantId: string,
    activeBranchId: string | null,
    activeProfile: string | null,
  ): Promise<JwtPayload> {
    const [person, allProfiles, credentials] = await Promise.all([
      this.prisma.person.findFirst({
        where: { id: personId, deletedAt: null },
      }),
      this.usersService.getPersonProfiles(personId),
      // Login username for the app-shell label (platform table, no RLS).
      this.prisma.personCredentials.findUnique({
        where: { personId },
        select: { systemUsername: true },
      }),
    ]);

    // Resolve tenant context, with a fallback when ownerTenantId has no profiles.
    let resolvedTenantId = tenantId;
    const matchesOwner = allProfiles.filter((p) => p.tenantId === tenantId);
    if (matchesOwner.length === 0 && allProfiles.length > 0) {
      const uniqueTenants = [...new Set(allProfiles.map((p) => p.tenantId))];
      const [singleTenant] = uniqueTenants;
      if (uniqueTenants.length === 1 && singleTenant) {
        resolvedTenantId = singleTenant;
      }
    }

    const resolvedEntries: Array<JwtProfileEntry | null> = await Promise.all(
      allProfiles
        .filter(
          (p) =>
            p.tenantId === resolvedTenantId &&
            // Hide profiles whose branch has been deactivated (per-branch status).
            p.branchStatus !== StaffStatus.INACTIVE,
        )
        .map(async (p) => {
          // Stable key/label come from the role relation; for system roles these
          // equal the old profileKey/PROFILE_LABELS, so the JWT is unchanged.
          const key = p.authRole?.key ?? '';
          const label =
            p.authRole?.name ?? PROFILE_LABELS[key as ProfileKey] ?? key;
          if (!p.branchId) {
            return {
              branch_id: null,
              branch_name: null,
              branch_type: null,
              profile_key: key,
              profile_label: label,
              is_default: p.isDefault,
            };
          }
          const branch = await this.safeFindBranch(
            p.branchId,
            resolvedTenantId,
          );
          // A soft-deleted branch must not appear in the switcher or be picked
          // as the landing profile.
          if (!branch) {
            return null;
          }
          return {
            branch_id: p.branchId,
            branch_name: branch.name,
            branch_type: branch.branchType,
            profile_key: key,
            profile_label: label,
            is_default: p.isDefault,
          };
        }),
    );
    const profileEntries = resolvedEntries.filter(
      (e): e is JwtProfileEntry => e !== null,
    );

    let effectiveBranchId = activeBranchId;
    let effectiveProfileKey = activeProfile;
    let effectiveBranchType: BranchType | null = null;

    if (
      !effectiveBranchId &&
      !effectiveProfileKey &&
      profileEntries.length > 0
    ) {
      const def = profileEntries.find((p) => p.is_default) ?? profileEntries[0];
      if (def) {
        effectiveBranchId = def.branch_id;
        effectiveProfileKey = def.profile_key;
        effectiveBranchType = def.branch_type;
      }
    } else if (effectiveProfileKey) {
      const active = profileEntries.find(
        (p) =>
          p.branch_id === effectiveBranchId &&
          p.profile_key === effectiveProfileKey,
      );
      effectiveBranchType = active?.branch_type ?? null;
    }

    return {
      person_id: personId,
      tenant_id: resolvedTenantId,
      active_branch_id: effectiveBranchId,
      active_branch_type: effectiveBranchType,
      active_profile_key: effectiveProfileKey,
      is_patient_context: false,
      profiles: profileEntries,
      is_patient: person?.isPatient ?? false,
      platform_mrn: person?.platformMrn ?? null,
      username: credentials?.systemUsername ?? null,
      display_name:
        [person?.firstName, person?.lastName]
          .map((part) => part?.trim())
          .filter(Boolean)
          .join(' ') || null,
      referral_panel_id: resolveReferralPanelClaim(
        allProfiles,
        effectiveBranchId,
        effectiveProfileKey,
      ),
    };
  }

  /**
   * Issue an access token + refresh token pair (refresh token is random,
   * stored only as a SHA-256 hash).
   */
  private async issueTokens(
    personId: string,
    tenantId: string,
    activeBranchId: string | null,
    activeProfile: string | null,
    clientIp: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const payload = await this.buildJwtPayload(
      personId,
      tenantId,
      activeBranchId,
      activeProfile,
    );
    const accessToken = this.jwtService.sign(payload, {
      expiresIn: this.accessTtl,
    });
    const refreshToken = await this.createRefreshToken(payload, clientIp);
    return { accessToken, refreshToken };
  }

  /**
   * Persist a new refresh-token row capturing the active branch/profile from
   * the given payload, returning the raw token (stored only as a SHA-256 hash).
   * Shared by login/refresh (issueTokens) and profile switching.
   */
  private async createRefreshToken(
    payload: JwtPayload,
    clientIp: string | null,
  ): Promise<string> {
    const rawRefreshToken = randomBytes(64).toString('hex');
    const tokenHash = this.hashToken(rawRefreshToken);
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + this.refreshDays);

    // Snapshot the active role as an FK so refresh() can restore the context.
    const authRoleId = payload.active_profile_key
      ? (
          await this.authRoleService.resolveByKey(
            payload.tenant_id,
            payload.active_profile_key,
          )
        ).id
      : null;

    await this.prisma.refreshToken.create({
      data: {
        personId: payload.person_id,
        tokenHash,
        branchId: payload.active_branch_id,
        authRoleId,
        issuedToIp: clientIp,
        expiresAt,
        isUsed: false,
        isRevoked: false,
      },
    });

    return rawRefreshToken;
  }

  /** SHA-256 hash a token for storage (raw tokens are never stored). */
  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  /**
   * Reject a session for a person whose tenant membership is INACTIVE
   * (User Management v2.0 global deactivation). The membership table is
   * RLS-scoped and these calls run before any request tenant context exists,
   * so the read is scoped explicitly.
   * @throws AccountInactiveException if the membership is INACTIVE
   */
  private async assertMembershipActive(
    personId: string,
    tenantId: string,
  ): Promise<void> {
    if (!tenantId) return;
    const membership = await this.prisma.runWithTenant(tenantId, () =>
      this.prisma.tenantStaffMembership.findFirst({
        where: { tenantId, personId, deletedAt: null },
        select: { status: true },
      }),
    );
    if (membership && membership.status === StaffStatus.INACTIVE) {
      throw new AccountInactiveException(personId);
    }
  }

  /**
   * Whether the person currently holds a live assignment for (branch + role):
   * active, not revoked, per-branch status ACTIVE, and — for a branch-level
   * assignment — on a branch that still exists (not soft-deleted).
   */
  private async hasActiveAssignment(
    personId: string,
    tenantId: string,
    branchId: string | null,
    profileKey: string,
  ): Promise<boolean> {
    const assignment = await this.prisma.runWithTenant(tenantId, () =>
      this.prisma.userBranchProfile.findFirst({
        where: {
          tenantId,
          personId,
          branchId,
          authRole: { key: profileKey },
          isActive: true,
          branchStatus: StaffStatus.ACTIVE,
          deletedAt: null,
        },
        select: { id: true },
      }),
    );
    if (!assignment) return false;
    return branchId ? !!(await this.safeFindBranch(branchId, tenantId)) : true;
  }

  /** Look up a branch without throwing (returns null if not found). */
  private async safeFindBranch(branchId: string, tenantId: string) {
    try {
      return await this.branchService.findById(branchId, tenantId);
    } catch {
      return null;
    }
  }
}
