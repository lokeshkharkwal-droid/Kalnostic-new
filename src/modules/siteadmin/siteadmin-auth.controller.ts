import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { SiteAdminService } from './siteadmin.service';
import { SiteAdminPasswordResetService } from './services/siteadmin-password-reset.service';
import { SiteAdminLoginDto } from './dto/siteadmin-login.dto';
import { SiteAdminForgotPasswordDto } from './dto/siteadmin-forgot-password.dto';
import { SiteAdminVerifyOtpDto } from './dto/siteadmin-verify-otp.dto';
import { SiteAdminResetPasswordDto } from './dto/siteadmin-reset-password.dto';
import { Public } from '../auth/decorators/public.decorator';

/**
 * SiteAdmin authentication — separate from business auth. `@Public()` bypasses
 * the global business `JwtAuthGuard`; the issued token is validated by
 * `SiteAdminPermissionGuard` on protected siteadmin routes.
 */
@Public()
@Controller('siteadmin/auth')
export class SiteAdminAuthController {
  constructor(
    private readonly siteAdminService: SiteAdminService,
    private readonly resetService: SiteAdminPasswordResetService,
  ) {}

  /**
   * Log in with email + password. Returns a siteadmin-typed JWT (8h).
   */
  @Post('login')
  @HttpCode(HttpStatus.OK)
  login(@Body() dto: SiteAdminLoginDto, @Req() req: Request) {
    return this.siteAdminService.login(dto, this.clientIp(req));
  }

  /**
   * Step 1 of "Forgot Password": request a reset for an account email. Emails a
   * 6-digit OTP to the official approver addresses (never to the requester) and
   * returns an opaque `requestId` + OTP `expiresAt`. The response is identical
   * whether or not the email is registered (no account enumeration).
   */
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  forgotPassword(@Body() dto: SiteAdminForgotPasswordDto, @Req() req: Request) {
    return this.resetService.requestReset(dto.email, this.clientIp(req));
  }

  /**
   * Step 2 of "Forgot Password": verify the OTP. Returns a single-use reset
   * token on success; reports remaining attempts on a wrong code.
   */
  @Post('verify-otp')
  @HttpCode(HttpStatus.OK)
  verifyOtp(@Body() dto: SiteAdminVerifyOtpDto) {
    return this.resetService.verifyOtp(dto.requestId, dto.otp);
  }

  /**
   * Step 3 of "Forgot Password": set a new password using the reset token from
   * step 2. Clears any account lockout and notifies the official approvers.
   */
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  async resetPassword(
    @Body() dto: SiteAdminResetPasswordDto,
    @Req() req: Request,
  ) {
    await this.resetService.resetPassword(
      dto.resetToken,
      dto.newPassword,
      this.clientIp(req),
    );
    return { message: 'Password reset successful' };
  }

  /** Best-effort client IP (first X-Forwarded-For hop, else the socket address). */
  private clientIp(req: Request): string {
    const forwarded = (req.headers['x-forwarded-for'] as string | undefined)
      ?.split(',')[0]
      ?.trim();
    return forwarded ?? req.socket.remoteAddress ?? 'unknown';
  }
}
