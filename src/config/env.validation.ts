import * as Joi from 'joi';

/**
 * Joi schema for environment variables.
 *
 * `ConfigModule.forRoot` runs this at boot. If a required var is missing or
 * malformed, the app refuses to start — failing fast beats a confusing
 * runtime crash later. See SKILL.md §7.
 */
export const envValidationSchema = Joi.object({
  NODE_ENV: Joi.string()
    .valid('development', 'test', 'production')
    .default('development'),
  PORT: Joi.number().port().default(3000),
  DATABASE_URL: Joi.string().uri().required(),
  JWT_SECRET: Joi.string().min(32).required(),
  JWT_ACCESS_TTL: Joi.string().default('15m'),
  JWT_REFRESH_TTL_DAYS: Joi.number().default(30),
  SITEADMIN_TOKEN_TTL: Joi.string().default('8h'),
  // Patient-portal tokens (separate 'jwt-patient' auth system). Access + refresh
  // mirror the business defaults; the bootstrap token is the short-lived
  // "login then pick business" handoff exchanged at select-business.
  PATIENT_ACCESS_TTL: Joi.string().default('15m'),
  PATIENT_REFRESH_TTL_DAYS: Joi.number().default(30),
  PATIENT_BOOTSTRAP_TTL: Joi.string().default('10m'),
  BCRYPT_ROUNDS: Joi.number().default(12),
  // AES-256-GCM key for at-rest encryption of sensitive fields (e.g. Aadhaar).
  // 32 bytes encoded as 64 hex characters. Optional so the app still boots
  // without it, but encryption/decryption then throws when actually used —
  // required in any environment that stores Aadhaar numbers.
  ENCRYPTION_KEY: Joi.string().hex().length(64).optional(),
  // Directory where uploaded profile photos are written (served/proxied).
  UPLOAD_DIR: Joi.string().default('./uploads'),
  // Max profile-photo size in bytes (default 2 MB per the v2.0 spec).
  MAX_UPLOAD_BYTES: Joi.number()
    .integer()
    .min(1)
    .default(2 * 1024 * 1024),
  // Max outsource-center document size in bytes (default 10 MB).
  MAX_DOCUMENT_UPLOAD_BYTES: Joi.number()
    .integer()
    .min(1)
    .default(10 * 1024 * 1024),
  // DigitalOcean Spaces attachment uploads (POST /uploads/attachment). All
  // optional so the app still boots without them; the endpoint throws
  // UPLOAD_NOT_CONFIGURED if a required var is missing when an upload is actually
  // attempted. Spaces is S3-compatible and driven via the AWS S3 SDK.
  SPACES_REGION: Joi.string().default('sgp1'),
  SPACES_BUCKET: Joi.string().allow('').optional(),
  SPACES_ACCESS_KEY: Joi.string().allow('').optional(),
  SPACES_SECRET_KEY: Joi.string().allow('').optional(),
  // The Spaces regional endpoint, e.g. `https://sgp1.digitaloceanspaces.com`.
  // Required for uploads (it is what points the S3 client at Spaces).
  SPACES_ENDPOINT: Joi.string().uri().allow('').optional(),
  // Public base URL used to build the returned object URL. Blank = derived
  // automatically (path-style: `{endpoint}/{bucket}/{key}`). Set to a CDN /
  // custom-domain base whose root maps to the bucket when serving via a CDN.
  SPACES_PUBLIC_BASE_URL: Joi.string().uri().allow('').optional(),
  // When true, PrismaService sets app.current_tenant_id per request so Postgres
  // RLS (prisma/rls.sql) enforces tenant isolation. Requires a non-owner DB role
  // and rls.sql applied. Default false — isolation then relies on where-clauses.
  RLS_ENABLED: Joi.boolean().default(false),
  // Retention window for audit logs: rows older than this many days are
  // hard-deleted by the daily purge in AuditService (CLAUDE.md retention
  // policy). Default 90 (~3 months).
  AUDIT_RETENTION_DAYS: Joi.number().integer().min(1).default(90),
  // External "Exchange" gateway that delivers Email/SMS/WhatsApp (ported from
  // Kishan). All optional so the app boots without them; when any is missing,
  // sends are a graceful no-op (the queue worker marks rows failed/retried).
  EXCHANGE_API_URL: Joi.string().uri().allow('').optional(),
  EXCHANGE_API_KEY: Joi.string().allow('').optional(),
  EXCHANGE_API_SECRET: Joi.string().allow('').optional(),
  // Default email sender for the Exchange relay (a blank `from` is dropped by
  // the relay). Both optional; recommended in any env that sends email.
  EXCHANGE_FROM_EMAIL: Joi.string().allow('').optional(),
  EXCHANGE_FROM_NAME: Joi.string().allow('').optional(),
  // Per-attempt HTTP timeout (ms) for the Exchange relay; a hung gateway fails
  // this attempt fast rather than blocking the queue worker. Default 15s.
  EXCHANGE_TIMEOUT_MS: Joi.number().integer().min(1000).default(15000),
  // SiteAdmin "Forgot Password" OTP flow. Official recipient(s) of the OTP +
  // request/completion notices (comma-separated). PRIVATE: never stored in the DB
  // or attributed in the Exchange usage ledger. Optional — when blank the flow
  // still works but no notification is sent (logged as a warning).
  SITEADMIN_RESET_NOTIFY_EMAILS: Joi.string().allow('').default(''),
  // peer_tenant_id for the tenant-less system send; blank = none.
  EXCHANGE_SYSTEM_PEER_ID: Joi.string().allow('').default(''),
  // OTP lifetime (minutes) and max wrong attempts before the challenge is burned.
  SITEADMIN_OTP_TTL_MINUTES: Joi.number().integer().min(1).default(10),
  SITEADMIN_OTP_MAX_ATTEMPTS: Joi.number().integer().min(1).default(5),
  // Origin of the business frontend — stamped as peer_server_url and used to
  // build links inside message bodies (and the patient-portal login URL in the
  // auto-generated credentials email).
  FRONTEND_URL: Joi.string().uri().allow('').optional(),
  // Absolute URL of the Kalnostics logo shown in transactional emails. Optional:
  // falls back to `${FRONTEND_URL}/logo.png` when unset.
  BRAND_LOGO_URL: Joi.string().uri().allow('').optional(),
  // Background communication queue worker. Enable on ONE instance per env.
  COMMUNICATION_WORKER_ENABLED: Joi.boolean().default(false),
  COMMUNICATION_WORKER_BATCH: Joi.number().integer().min(1).default(50),
  COMMUNICATION_MAX_RETRY: Joi.number().integer().min(0).default(3),
  // Inventory service base URL (e.g. http://localhost:3100/api/v1). Optional:
  // when unset, order-time inventory consumption is a graceful no-op so order
  // creation never breaks in environments without the inventory app.
  INVENTORY_API_BASE_URL: Joi.string().uri().allow('').optional(),
  // Per-attempt HTTP timeout (ms) for inventory calls. Default 15s.
  INVENTORY_API_TIMEOUT_MS: Joi.number().integer().min(1000).default(15000),
  // External subscription microservice base URL (e.g.
  // https://subscription.ezhealthtrack.com/subscription/api/v1) powering the
  // business-admin Subscription Plan screen. All optional: when any of
  // url/key/secret is missing the proxy returns SUBSCRIPTION_NOT_CONFIGURED
  // instead of rendering a broken page.
  SUBSCRIPTION_API_URL: Joi.string().uri().allow('').optional(),
  SUBSCRIPTION_API_KEY: Joi.string().allow('').optional(),
  SUBSCRIPTION_API_SECRET: Joi.string().allow('').optional(),
  // Per-attempt HTTP timeout (ms) for subscription calls. Default 15s.
  SUBSCRIPTION_API_TIMEOUT_MS: Joi.number().integer().min(1000).default(15000),
  // Online payment gateway (PayU). All optional: disabled by default so the app
  // boots without it; an initiate call then returns PAYMENT_GATEWAY_DISABLED /
  // PAYMENT_GATEWAY_NOT_CONFIGURED rather than failing opaquely.
  PAYMENT_GATEWAY_ENABLED: Joi.boolean().default(false),
  // The backend's own public origin incl. the /api/v1 prefix — the gateway posts
  // its result back here, so it is required for the integration to be configured.
  PUBLIC_API_BASE_URL: Joi.string().uri().allow('').optional(),
  // Per-attempt HTTP timeout (ms) for gateway verify/refund calls. Default 15s.
  PAYMENT_GATEWAY_TIMEOUT_MS: Joi.number().integer().min(1000).default(15000),
  // PayU merchant credentials (platform-default account) + host selector.
  PAYU_MERCHANT_KEY: Joi.string().allow('').optional(),
  PAYU_MERCHANT_SALT: Joi.string().allow('').optional(),
  PAYU_MODE: Joi.string().valid('sandbox', 'production').default('sandbox'),
  // Legacy EzHealthTrack MySQL — source of the SiteAdmin "Import from Legacy Data"
  // migration. All optional so the app boots without them; the import endpoint
  // returns LEGACY_IMPORT_NOT_CONFIGURED when none are set. Supply either a URL
  // or the discrete host/port/user/password/database parts.
  LEGACY_MYSQL_URL: Joi.string().allow('').optional(),
  LEGACY_MYSQL_HOST: Joi.string().allow('').optional(),
  LEGACY_MYSQL_PORT: Joi.number().port().optional(),
  LEGACY_MYSQL_USER: Joi.string().allow('').optional(),
  LEGACY_MYSQL_PASSWORD: Joi.string().allow('').optional(),
  LEGACY_MYSQL_DATABASE: Joi.string().allow('').optional(),
});
