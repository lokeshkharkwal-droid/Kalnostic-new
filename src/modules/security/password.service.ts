import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { randomBytes, randomInt } from 'crypto';

/**
 * Password generation, hashing, and policy validation (ported from
 * kaltros-master). Preserve the policy & formats exactly (CLAUDE.md §5.3).
 *
 * Policy: min 8 chars, ≥1 uppercase, ≥1 digit. bcrypt cost defaults to 12.
 * Generated temp passwords are shared with users out-of-band (printed/WhatsApp).
 */
@Injectable()
export class PasswordService {
  /** Uppercase letters excluding I and O (visual confusion with 1/0). */
  private readonly UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  /** Lowercase letters excluding i and o. */
  private readonly LOWER = 'abcdefghjklmnpqrstuvwxyz';
  /** Digits excluding 0 and 1. */
  private readonly DIGITS = '23456789';

  private readonly rounds: number;

  /** A hash of a random password, made once and only ever compared against (see {@link verifyDummy}). */
  private dummyHash: Promise<string> | null = null;

  constructor(private readonly config: ConfigService) {
    this.rounds = this.config.get<number>('BCRYPT_ROUNDS', 12);
  }

  /**
   * Generate a policy-compliant temp password: 1 upper + 5 lower + 2 digits
   * (e.g. "Abcdef78"), excluding visually confusing characters.
   * @returns plain-text password (caller must hash before storing)
   */
  generateTempPassword(): string {
    const upper = this.pick(this.UPPER);
    const lower = Array.from({ length: 5 }, () => this.pick(this.LOWER)).join(
      '',
    );
    const digits = Array.from({ length: 2 }, () => this.pick(this.DIGITS)).join(
      '',
    );
    return upper + lower + digits;
  }

  /**
   * Hash a plain-text password with bcrypt.
   * @param plainText the password to hash
   */
  async hash(plainText: string): Promise<string> {
    return bcrypt.hash(plainText, this.rounds);
  }

  /**
   * Verify a plain-text password against a stored bcrypt hash.
   * @param plainText entered password
   * @param hash stored bcrypt hash
   */
  async verify(plainText: string, hash: string): Promise<boolean> {
    return bcrypt.compare(plainText, hash);
  }

  /**
   * Do the same bcrypt work as a real password check when NO login matched what was typed, so
   * "no such login" takes as long as "wrong password" and the two cannot be told apart by time.
   * The result is thrown away. The hash is made once, at the configured cost.
   * @param plainText the password that was typed
   */
  async verifyDummy(plainText: string): Promise<void> {
    this.dummyHash ??= bcrypt.hash(
      randomBytes(24).toString('hex'),
      this.rounds,
    );
    await bcrypt.compare(plainText, await this.dummyHash);
  }

  /**
   * Validate a password against policy.
   * @param password candidate password
   * @returns null if valid, otherwise a human-readable error message
   */
  validate(password: string): string | null {
    if (password.length < 8) {
      return 'Password must be at least 8 characters long';
    }
    if (!/[A-Z]/.test(password)) {
      return 'Password must contain at least one uppercase letter';
    }
    if (!/[0-9]/.test(password)) {
      return 'Password must contain at least one number';
    }
    return null;
  }

  /** Pick one random character from a set using a CSPRNG. */
  private pick(set: string): string {
    return set.charAt(randomInt(set.length));
  }
}
