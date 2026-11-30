import { Injectable } from '@nestjs/common';
import { randomInt } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { InternalException } from '../../common/exceptions/kaltros.exception';

/**
 * Generates unique system usernames for people registered without phone/email
 * (ported from kaltros-master). Staff format: `{ISO2}{3 alpha}-{5 digits}`, e.g.
 * `INABC-12345`. Letters exclude I/O (CLAUDE.md §5.3).
 *
 * Patient-portal format: `PTL-` + 6 characters from a 32-character alphabet (24
 * letters without I and O, digits 2 to 9), e.g. `PTL-K7H4M2`. About 1.07 billion
 * values. It cannot clash with a staff username: typed ones are lowercase
 * `[a-z0-9._]+`, generated staff ones have five letters before the dash.
 */
@Injectable()
export class UsernameGeneratorService {
  /** Letters excluding I and O. */
  private readonly SAFE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  private readonly DIGITS = '0123456789';
  /** Patient alphabet: safe letters plus digits 2-9 (no 0 or 1, nothing to confuse with O or I). */
  private readonly PATIENT_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  /** Prefix that marks a patient-portal username. */
  static readonly PATIENT_PREFIX = 'PTL-';

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Generate a unique system username, retrying on the (extremely unlikely)
   * collision.
   * @param countryCode ISO 3166-1 alpha-2 code (default 'IN')
   * @throws Error if no unique value is found after 10 attempts
   */
  async generate(countryCode = 'IN'): Promise<string> {
    const MAX_ATTEMPTS = 10;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const candidate = this.generateCandidate(countryCode);
      const taken = await this.prisma.personCredentials.findUnique({
        where: { systemUsername: candidate },
        select: { id: true },
      });
      if (!taken) {
        return candidate;
      }
    }
    throw new Error(
      `Failed to generate unique system username after ${MAX_ATTEMPTS} attempts`,
    );
  }

  /**
   * Generate a unique patient-portal username (`PTL-` + 6 random characters).
   * Checks the credentials table first; the unique index is the final guard, so a
   * caller must still handle a (practically impossible) unique violation.
   * @returns the new username, uppercase
   * @throws InternalException if no unique value is found after 10 attempts
   */
  async generatePatientUsername(): Promise<string> {
    const MAX_ATTEMPTS = 10;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const candidate = this.generatePatientCandidate();
      const taken = await this.prisma.personCredentials.findUnique({
        where: { systemUsername: candidate },
        select: { id: true },
      });
      if (!taken) {
        return candidate;
      }
    }
    throw new InternalException('patient-username-generation', {
      attempts: MAX_ATTEMPTS,
    });
  }

  /** Build a single patient candidate username (not guaranteed unique). */
  generatePatientCandidate(): string {
    const chars = Array.from(
      { length: 6 },
      () => this.PATIENT_ALPHABET[randomInt(this.PATIENT_ALPHABET.length)],
    ).join('');
    return `${UsernameGeneratorService.PATIENT_PREFIX}${chars}`;
  }

  /** Build a single candidate username (not guaranteed unique). */
  private generateCandidate(countryCode: string): string {
    const letters = Array.from(
      { length: 3 },
      () => this.SAFE_LETTERS[randomInt(this.SAFE_LETTERS.length)],
    ).join('');
    const numbers = Array.from(
      { length: 5 },
      () => this.DIGITS[randomInt(this.DIGITS.length)],
    ).join('');
    return `${countryCode}${letters}-${numbers}`;
  }
}
