import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ExchangeClient,
  ExchangePeer,
} from '../../communication/exchange/exchange.client';

/**
 * Sends the SiteAdmin password-reset OTP and the request/completion notices to
 * the official approver addresses.
 *
 * Privacy (CLAUDE.md requirement): these emails go out via the Exchange client
 * **directly** — NOT through `CommunicationService.enqueue` — so no
 * `communication_logs` row is written and no tenant usage is attributed in the
 * Exchange ledger. The recipient addresses come ONLY from
 * `SITEADMIN_RESET_NOTIFY_EMAILS` (env), are never persisted, never returned by
 * any API, and are never written to the application log.
 */
@Injectable()
export class SiteAdminResetMailerService {
  private readonly logger = new Logger(SiteAdminResetMailerService.name);

  constructor(
    private readonly exchange: ExchangeClient,
    private readonly config: ConfigService,
  ) {}

  /**
   * Email the OTP + "reset requested" notice to the official approver addresses.
   * @param adminEmail the SiteAdmin account the reset was requested for
   * @param otp the plaintext 6-digit OTP (only ever sent to the official emails)
   * @param expiresAt when the OTP expires
   * @param ip the requester's IP (included for the approvers' awareness)
   */
  async sendOtpRequested(
    adminEmail: string,
    otp: string,
    expiresAt: Date,
    ip: string,
  ): Promise<void> {
    const minutes = Math.max(
      1,
      Math.round((expiresAt.getTime() - Date.now()) / 60_000),
    );
    const subject = `Your Kalnostics Admin password-reset code`;
    const content = `
      <p style="margin:0 0 16px;font-size:14px;line-height:22px;color:#37352f;">
        A password reset was requested for the Kalnostics <strong>Site Admin</strong>
        account below. If you authorise this request, share the one-time passcode
        with the person who asked for it.
      </p>
      ${this.fieldRow('Account', this.escapeHtml(adminEmail))}
      <p style="margin:24px 0 8px;font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:#9b9a97;">
        One-time passcode
      </p>
      <div style="margin:0 0 10px;padding:18px 0;text-align:center;background:#f7f7f5;border:1px solid #e3e2e0;border-radius:10px;font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:34px;font-weight:700;letter-spacing:10px;color:#37352f;">
        ${otp}
      </div>
      <p style="margin:0 0 24px;font-size:13px;line-height:20px;color:#787774;">
        This code expires in <strong>${minutes} minute${minutes === 1 ? '' : 's'}</strong>.
      </p>
      ${this.metaBlock([
        ['Requested at', this.fmtTime(new Date())],
        ['Request IP', this.escapeHtml(ip)],
      ])}
      <p style="margin:20px 0 0;padding:12px 14px;background:#fbf7ec;border:1px solid #f0e4c3;border-radius:8px;font-size:12px;line-height:18px;color:#8a6d1f;">
        If you did not expect this request, no action is needed — the account
        password cannot be changed without this code.
      </p>`;
    await this.dispatch(
      subject,
      this.shell('Site Admin password reset', content),
    );
  }

  /**
   * Email the "reset completed" notice to the official approver addresses.
   * @param adminEmail the SiteAdmin account whose password was reset
   * @param ip the IP that completed the reset
   */
  async sendCompleted(adminEmail: string, ip: string): Promise<void> {
    const subject = `Kalnostics Admin password was reset`;
    const content = `
      <p style="margin:0 0 16px;font-size:14px;line-height:22px;color:#37352f;">
        The password for the Kalnostics <strong>Site Admin</strong> account below
        was reset successfully.
      </p>
      ${this.fieldRow('Account', this.escapeHtml(adminEmail))}
      <div style="margin:20px 0 4px;">
        ${this.metaBlock([
          ['Completed at', this.fmtTime(new Date())],
          ['IP', this.escapeHtml(ip)],
        ])}
      </div>
      <p style="margin:20px 0 0;padding:12px 14px;background:#fbeceb;border:1px solid #f3cfcc;border-radius:8px;font-size:12px;line-height:18px;color:#b03a35;">
        If this was not authorised, review the account and rotate its credentials
        immediately.
      </p>`;
    await this.dispatch(
      subject,
      this.shell('Password reset completed', content),
    );
  }

  /** A readable UTC timestamp, e.g. "20 Dec 2026, 15:52 UTC". */
  private fmtTime(d: Date): string {
    const date = d.toLocaleDateString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });
    const time = d.toLocaleTimeString('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      timeZone: 'UTC',
      hour12: false,
    });
    return `${date}, ${time} UTC`;
  }

  /** HTML-escape a dynamic value so it can't break the email markup. */
  private escapeHtml(value: string): string {
    return value.replace(
      /[&<>"']/g,
      (c) =>
        (
          ({
            '&': '&amp;',
            '<': '&lt;',
            '>': '&gt;',
            '"': '&quot;',
            "'": '&#39;',
          }) as Record<string, string>
        )[c] ?? c,
    );
  }

  /** A labelled value row (uppercase muted label above the value). */
  private fieldRow(label: string, value: string): string {
    return `
      <p style="margin:0 0 4px;font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:#9b9a97;">${label}</p>
      <p style="margin:0;font-size:14px;color:#37352f;">${value}</p>`;
  }

  /** A compact key/value metadata block in muted text. */
  private metaBlock(rows: Array<[string, string]>): string {
    const items = rows
      .map(
        ([k, v]) =>
          `<tr><td style="padding:2px 0;font-size:12px;color:#9b9a97;width:110px;">${k}</td><td style="padding:2px 0;font-size:12px;color:#787774;">${v}</td></tr>`,
      )
      .join('');
    return `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${items}</table>`;
  }

  /**
   * Wrap body content in a branded, email-client-safe HTML shell (table layout +
   * inline styles for broad client compatibility).
   */
  private shell(title: string, content: string): string {
    const header = `<span style="font-size:18px;font-weight:700;color:#37352f;">Kalnostics</span>`;
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="color-scheme" content="light only" />
  <title>${this.escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background:#f4f5f7;-webkit-font-smoothing:antialiased;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="width:480px;max-width:100%;background:#ffffff;border:1px solid #ededec;border-radius:14px;overflow:hidden;box-shadow:0 1px 2px rgba(15,15,15,.05),0 2px 8px rgba(15,15,15,.04);">
          <tr>
            <td align="center" style="padding:28px 32px 20px;border-bottom:1px solid #f1f1ef;">${header}</td>
          </tr>
          <tr>
            <td style="padding:28px 32px;">
              <h1 style="margin:0 0 18px;font-size:18px;line-height:24px;font-weight:600;color:#37352f;">${this.escapeHtml(title)}</h1>
              ${content}
            </td>
          </tr>
          <tr>
            <td style="padding:18px 32px 26px;border-top:1px solid #f1f1ef;">
              <p style="margin:0;font-size:11px;line-height:17px;color:#9b9a97;">
                This is an automated security message from Kalnostics. Please do not
                reply to this email.
              </p>
            </td>
          </tr>
        </table>
        <p style="margin:16px 0 0;font-size:11px;color:#b6b5b2;">© Kalnostics · Admin platform</p>
      </td>
    </tr>
  </table>
</body>
</html>`;
  }

  /**
   * The official recipient addresses, parsed from env only. Comma-separated;
   * blanks trimmed. Returns an empty array when unconfigured.
   */
  private recipients(): string[] {
    const raw = this.config.get<string>('siteadminReset.notifyEmails') ?? '';
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  /** Tenant-less system peer for the Exchange envelope (keeps the send off any real tenant). */
  private peer(): ExchangePeer {
    return {
      tenantId:
        this.config.get<string>('siteadminReset.exchangeSystemPeerId') ?? '',
    };
  }

  /**
   * Send the same email to every official recipient via the Exchange client
   * directly. Never logs the recipient addresses. Degrades gracefully (logs a
   * warning) when unconfigured or when the gateway rejects a send — the reset
   * flow itself is never blocked by a mail failure.
   */
  private async dispatch(subject: string, body: string): Promise<void> {
    const recipients = this.recipients();
    if (recipients.length === 0) {
      this.logger.warn(
        'SITEADMIN_RESET_NOTIFY_EMAILS is empty — SiteAdmin reset email NOT sent',
      );
      return;
    }
    if (!this.exchange.isConfigured()) {
      this.logger.warn(
        'Exchange gateway is not configured — SiteAdmin reset email skipped',
      );
      return;
    }
    const peer = this.peer();
    for (let i = 0; i < recipients.length; i++) {
      const to = recipients[i] as string;
      const resp = await this.exchange.sendEmail(
        peer,
        { to, subject, body },
        { notification_type: 'siteadmin_password_reset' },
      );
      if (this.exchange.isOk(resp)) {
        this.logger.log(
          `SiteAdmin reset email accepted by Exchange (recipient #${i + 1}/${recipients.length})`,
        );
      } else {
        this.logger.warn(
          `SiteAdmin reset email NOT accepted by Exchange (recipient #${i + 1}/${recipients.length})`,
        );
      }
    }
  }
}
