import { IsNotEmpty, IsString, Matches, MaxLength } from 'class-validator';

/**
 * Step 2 of the SiteAdmin "Forgot Password" flow — verify the 6-digit OTP for a
 * reset request. On success the service returns a single-use reset token used in
 * step 3; on failure the remaining attempt count is returned until the challenge
 * is burned.
 */
export class SiteAdminVerifyOtpDto {
  /** The opaque request id returned by POST /siteadmin/auth/forgot-password. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  requestId: string;

  /** The 6-digit numeric OTP relayed to the requester by the official approvers. */
  @IsString()
  @Matches(/^\d{6}$/, { message: 'OTP must be exactly 6 digits' })
  otp: string;
}
