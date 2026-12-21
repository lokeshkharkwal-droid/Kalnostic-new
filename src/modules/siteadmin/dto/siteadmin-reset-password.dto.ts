import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/**
 * Step 3 of the SiteAdmin "Forgot Password" flow — set a new password using the
 * single-use reset token minted after a successful OTP verification. The password
 * policy (min 8 / ≥1 uppercase / ≥1 digit) is enforced in the service.
 */
export class SiteAdminResetPasswordDto {
  /** The single-use reset token returned by POST /siteadmin/auth/verify-otp. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  resetToken: string;

  /** The new password (validated against the shared policy before hashing). */
  @IsString()
  @MaxLength(100)
  newPassword: string;
}
