import { IsEmail, MaxLength } from 'class-validator';

/**
 * Step 1 of the SiteAdmin "Forgot Password" flow — request a reset for an
 * account email. The OTP is emailed only to the official notification addresses
 * (never to the requester); the response is deliberately generic so it cannot be
 * used to probe which emails are registered.
 */
export class SiteAdminForgotPasswordDto {
  @IsEmail()
  @MaxLength(255)
  email: string;
}
