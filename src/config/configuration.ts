/**
 * Typed configuration factory.
 *
 * Groups raw env vars into a structured, strongly-typed object so services
 * can read `config.get('jwt.secret')` instead of scattering `process.env`
 * lookups. Registered via `ConfigModule.forRoot({ load: [configuration] })`.
 */
export const configuration = () => ({
  nodeEnv: process.env.NODE_ENV ?? 'development',
  port: parseInt(process.env.PORT ?? '3000', 10),
  database: {
    url: process.env.DATABASE_URL,
  },
  jwt: {
    secret: process.env.JWT_SECRET,
    expiresIn: process.env.JWT_EXPIRES_IN ?? '1h',
  },
  audit: {
    // Days an audit row is kept before the daily purge hard-deletes it.
    retentionDays: parseInt(process.env.AUDIT_RETENTION_DAYS ?? '90', 10),
  },
  exchange: {
    // External Exchange gateway used to deliver Email/SMS/WhatsApp. When any of
    // url/key/secret is missing, sends are a graceful no-op (dev fallback).
    url: process.env.EXCHANGE_API_URL,
    key: process.env.EXCHANGE_API_KEY,
    secret: process.env.EXCHANGE_API_SECRET,
    // Stamped as peer_server_url + used to build links inside message bodies.
    frontendUrl: process.env.FRONTEND_URL,
    // Default email sender — a blank `from` is dropped by the relay, so emails
    // fall back to these when the caller doesn't specify a sender.
    fromEmail: process.env.EXCHANGE_FROM_EMAIL,
    fromName: process.env.EXCHANGE_FROM_NAME,
    // Per-attempt HTTP timeout (ms) so a hung relay can't block the worker.
    timeoutMs: parseInt(process.env.EXCHANGE_TIMEOUT_MS ?? '15000', 10),
  },
  siteadminReset: {
    // Official recipient(s) of the SiteAdmin password-reset OTP + request/completion
    // notices (comma-separated). PRIVATE: read only here, never stored in the DB,
    // never returned by any API, never routed through CommunicationService.
    notifyEmails: process.env.SITEADMIN_RESET_NOTIFY_EMAILS ?? '',
    // peer_tenant_id stamped on the tenant-less system Exchange send (blank = none).
    exchangeSystemPeerId: process.env.EXCHANGE_SYSTEM_PEER_ID ?? '',
    // OTP lifetime (minutes) before it expires.
    otpTtlMinutes: parseInt(process.env.SITEADMIN_OTP_TTL_MINUTES ?? '10', 10),
    // Max wrong OTP attempts before the challenge is burned.
    otpMaxAttempts: parseInt(process.env.SITEADMIN_OTP_MAX_ATTEMPTS ?? '5', 10),
  },
  subscription: {
    // External subscription microservice powering the business-admin Subscription
    // Plan screen (register / plans / change-plan / bills). When any of
    // url/key/secret is missing the proxy returns SUBSCRIPTION_NOT_CONFIGURED.
    url: process.env.SUBSCRIPTION_API_URL,
    key: process.env.SUBSCRIPTION_API_KEY,
    secret: process.env.SUBSCRIPTION_API_SECRET,
    // Stamped as peer_server_url on signed writes (shared with the Exchange).
    frontendUrl: process.env.FRONTEND_URL,
    // Per-attempt HTTP timeout (ms) so a hung server can't block the request.
    timeoutMs: parseInt(process.env.SUBSCRIPTION_API_TIMEOUT_MS ?? '15000', 10),
  },
  communication: {
    // Enable the background queue worker on exactly one instance per environment.
    workerEnabled: process.env.COMMUNICATION_WORKER_ENABLED === 'true',
    // Rows claimed per tenant per drain tick.
    workerBatch: parseInt(process.env.COMMUNICATION_WORKER_BATCH ?? '50', 10),
    // Default delivery attempts before a message is marked FAILED.
    maxRetry: parseInt(process.env.COMMUNICATION_MAX_RETRY ?? '3', 10),
  },
  branding: {
    // Absolute URL of the Kalnostics logo used in transactional emails (e.g. the
    // patient-login credentials email). Optional: when unset the logo falls back
    // to `${FRONTEND_URL}/logo.png` (the frontend serves the brand logo there).
    logoUrl: process.env.BRAND_LOGO_URL,
  },
  encryption: {
    // AES-256-GCM key (64 hex chars) for at-rest field encryption (e.g. Aadhaar).
    key: process.env.ENCRYPTION_KEY,
  },
  paymentGateway: {
    // Master switch for the online payment-gateway integration. When false (the
    // default) every initiate call returns PAYMENT_GATEWAY_DISABLED, so the
    // feature stays dark until a deployment opts in.
    enabled: process.env.PAYMENT_GATEWAY_ENABLED === 'true',
    // The backend's own public origin INCLUDING the global prefix, e.g.
    // `https://api.kalnostics.com/api/v1`. The gateway's success/failure return
    // URLs (which the provider POSTs back to) are built from this; without it the
    // integration cannot be configured.
    apiBaseUrl: process.env.PUBLIC_API_BASE_URL,
    // Business frontend origin the payer's browser is redirected to after the
    // callback resolves (a `/payment/result` page). Shared with the Exchange.
    frontendUrl: process.env.FRONTEND_URL,
    // Per-attempt HTTP timeout (ms) for server-to-server verify/refund calls.
    timeoutMs: parseInt(process.env.PAYMENT_GATEWAY_TIMEOUT_MS ?? '15000', 10),
    payu: {
      // PayU merchant credentials (platform-default account). The integration is
      // disabled until key + salt are present. `mode` picks the sandbox vs
      // production PayU host.
      merchantKey: process.env.PAYU_MERCHANT_KEY,
      merchantSalt: process.env.PAYU_MERCHANT_SALT,
      // 'sandbox' → https://test.payu.in/_payment, 'production' → https://secure.payu.in/_payment.
      mode: process.env.PAYU_MODE ?? 'sandbox',
    },
  },
  upload: {
    // Where profile photos are written, and the max allowed size in bytes.
    dir: process.env.UPLOAD_DIR ?? './uploads',
    maxBytes: parseInt(
      process.env.MAX_UPLOAD_BYTES ?? `${2 * 1024 * 1024}`,
      10,
    ),
    // Max outsource-center document size in bytes.
    maxDocumentBytes: parseInt(
      process.env.MAX_DOCUMENT_UPLOAD_BYTES ?? `${10 * 1024 * 1024}`,
      10,
    ),
  },
});

export type AppConfiguration = ReturnType<typeof configuration>;
