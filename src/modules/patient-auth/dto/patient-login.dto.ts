import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/**
 * Patient-portal login. No tenant here — a patient authenticates once against
 * the platform identity, then picks a business at `select-business`
 * ("login then pick business").
 */
export class PatientLoginDto {
  /** Registered mobile, email, or generated username like `PTL-K7H4M2` (any case). */
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  identifier: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  password: string;
}
