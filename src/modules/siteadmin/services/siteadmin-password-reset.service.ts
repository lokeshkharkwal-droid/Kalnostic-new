import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes, randomInt, randomUUID } from 'crypto';
import { AuditAction, AuditModule } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { PasswordService } from '../../security/password.service';
import { AuditService } from '../../audit/audit.service';
import { SiteAdminResetMailerService } from './siteadmin-reset-mailer.service';
import { InvalidPasswordException } from '../../auth/exceptions/auth.exceptions';
import {
  SiteAdminResetInvalidException,
  SiteAdminResetInvalidOtpException,
  SiteAdminResetTooManyAttemptsException,
} from '../exceptions/siteadmin.exceptions';

/**
 * SiteAdmin "Forgot Password" OTP flow — a three-step, self-service reset for a
 * SiteAdmin who is locked out of their own account.
 *
 * 1. {@link requestReset} — the admin submits their account email; a 6-digit OTP
 *    is generated, its SHA-256 hash stored, and the plaintext emailed ONLY to the
 *    official approver addresses (a 2-person authorisation gate). The response is
 *    deliberately generic (always a `requestId`) so it cannot reveal which emails
 *    are registered.
 * 2. {@link verifyOtp} — the admin enters the OTP relayed by an approver; on
 *    success a single-use reset token is minted; wrong codes decrement a bounded
 *    attempt counter and burn the challenge once exhausted.
 * 3. {@link resetPassword} — the admin sets a new password with that token; the
 *    account lockout is cleared and the official approvers are notified.
 *
 * `siteadmin_password_resets` is platform-level (no tenant / RLS) and stores only
 * the siteadmin id plus the OTP/token hashes — never the official emails.
 */
@Injectable()
export class SiteAdminPasswordResetService {
  private readonly logger = new Logger(SiteAdminPasswordResetService.name);
  private readonly ttlMinutes: number;
  private readonly maxAttempts: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwordService: PasswordService,
    private readonly auditService: AuditService,
    private readonly mailer: SiteAdminResetMailerService,
    private readonly config: ConfigService,
  ) {
    this.ttlMinutes = this.config.get<number>(
      'siteadminReset.otpTtlMinutes',
      10,
    );
    this.maxAttempts = this.config.get<number>(
      'siteadminReset.otpMaxAttempts',
      5,
    );
  }

  /**
   * Step 1 — request a password reset for a SiteAdmin account email. Always
   * returns a `requestId` + `expiresAt` (enumeration-safe): for an unknown or
   * inactive email it returns a decoy id and sends no OTP. For a real account it
   * invalidates any prior unused challenge, stores a fresh OTP hash, and emails
   * the OTP to the official approvers.
   * @param email the account email the reset is requested for
   * @param ip the requester's IP (audit + email context)
   * @returns the opaque challenge id and OTP expiry
   */
  async requestReset(
    email: string,
    ip: string,
  ): Promise<{ requestId: string; expiresAt: Date }> {
    const expiresAt = new Date(Date.now() + this.ttlMinutes * 60_000);
    const admin = await this.prisma.siteAdminUser.findFirst({
      where: { email, deletedAt: null },
    });

    if (!admin || !admin.isActive) {
      // Do not reveal whether the email exists — return a decoy challenge.
      this.logger.warn(
        'SiteAdmin password reset requested for an unknown/inactive email',
      );
      return { requestId: randomUUID(), expiresAt };
    }

    // Only the latest challenge may be valid: burn any prior unused ones.
    await this.prisma.siteAdminPasswordReset.updateMany({
      where: { siteadminId: admin.id, isUsed: false },
      data: { isUsed: true },
    });

    const otp = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const row = await this.prisma.siteAdminPasswordReset.create({
      data: {
        siteadminId: admin.id,
        otpHash: this.sha256(otp),
        expiresAt,
        requestedIp: ip,
      },
    });

    await this.mailer.sendOtpRequested(admin.email, otp, expiresAt, ip);

    this.auditService.recordSiteAdmin({
      module: AuditModule.AUTH,
      action: AuditAction.OTHER,
      description: `SiteAdmin password reset requested (${admin.email})`,
      actorSiteadminId: admin.id,
      actorEmail: admin.email,
      actorRole: admin.role,
      ipAddress: ip,
      resourceId: row.id,
    });

    return { requestId: row.id, expiresAt };
  }

  /**
   * Step 2 — verify the OTP for a challenge. On success mints and returns a
   * single-use reset token (its hash stored on the challenge). On a wrong OTP
   * increments the bounded attempt counter and burns the challenge once the max
   * is reached.
   * @param requestId the challenge id from {@link requestReset}
   * @param otp the 6-digit code the requester received from an approver
   * @returns the single-use reset token for step 3
   * @throws SiteAdminResetInvalidException unknown/used/unverifiable/expired challenge
   * @throws SiteAdminResetInvalidOtpException wrong OTP (with attempts remaining)
   * @throws SiteAdminResetTooManyAttemptsException attempts exhausted
   */
  async verifyOtp(
    requestId: string,
    otp: string,
  ): Promise<{ resetToken: string }> {
    const row = await this.prisma.siteAdminPasswordReset.findUnique({
      where: { id: requestId },
    });
    if (!row || row.isUsed || row.verifiedAt || row.expiresAt < new Date()) {
      throw new SiteAdminResetInvalidException();
    }
    if (row.attempts >= this.maxAttempts) {
      await this.prisma.siteAdminPasswordReset.update({
        where: { id: row.id },
        data: { isUsed: true },
      });
      throw new SiteAdminResetTooManyAttemptsException();
    }

    if (this.sha256(otp) !== row.otpHash) {
      const updated = await this.prisma.siteAdminPasswordReset.update({
        where: { id: row.id },
        data: { attempts: { increment: 1 } },
        select: { attempts: true },
      });
      const attemptsLeft = Math.max(0, this.maxAttempts - updated.attempts);
      if (attemptsLeft === 0) {
        await this.prisma.siteAdminPasswordReset.update({
          where: { id: row.id },
          data: { isUsed: true },
        });
        throw new SiteAdminResetTooManyAttemptsException();
      }
      throw new SiteAdminResetInvalidOtpException(attemptsLeft);
    }

    const resetToken = randomBytes(32).toString('hex');
    await this.prisma.siteAdminPasswordReset.update({
      where: { id: row.id },
      data: { verifiedAt: new Date(), resetTokenHash: this.sha256(resetToken) },
    });
    return { resetToken };
  }

  /**
   * Step 3 — set a new password using the single-use reset token from step 2.
   * Validates the password policy, updates the hash, clears the account lockout
   * (failed attempts + lock), burns the challenge, and notifies the approvers.
   * @param resetToken the token returned by {@link verifyOtp}
   * @param newPassword the new plaintext password (validated then hashed)
   * @param ip the IP completing the reset (audit + email context)
   * @throws SiteAdminResetInvalidException unknown/used/unverified/expired token
   * @throws InvalidPasswordException the new password fails policy
   */
  async resetPassword(
    resetToken: string,
    newPassword: string,
    ip: string,
  ): Promise<void> {
    const row = await this.prisma.siteAdminPasswordReset.findFirst({
      where: { resetTokenHash: this.sha256(resetToken), isUsed: false },
    });
    if (!row || !row.verifiedAt || row.expiresAt < new Date()) {
      throw new SiteAdminResetInvalidException();
    }

    const policyError = this.passwordService.validate(newPassword);
    if (policyError) {
      throw new InvalidPasswordException(policyError);
    }

    const admin = await this.prisma.siteAdminUser.findFirst({
      where: { id: row.siteadminId, deletedAt: null },
    });
    if (!admin) {
      throw new SiteAdminResetInvalidException();
    }

    const passwordHash = await this.passwordService.hash(newPassword);
    await this.prisma.siteAdminUser.update({
      where: { id: admin.id },
      data: { passwordHash, failedAttempts: 0, lockedUntil: null },
    });
    await this.prisma.siteAdminPasswordReset.update({
      where: { id: row.id },
      data: { isUsed: true },
    });

    await this.mailer.sendCompleted(admin.email, ip);

    this.auditService.recordSiteAdmin({
      module: AuditModule.AUTH,
      action: AuditAction.UPDATE,
      description: `SiteAdmin password reset completed (${admin.email})`,
      actorSiteadminId: admin.id,
      actorEmail: admin.email,
      actorRole: admin.role,
      ipAddress: ip,
      resourceId: row.id,
    });
    this.logger.log(`SiteAdmin password reset completed: ${admin.email}`);
  }

  /** SHA-256 hex digest (OTPs/tokens are short-lived and rate-limited). */
  private sha256(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }
}
