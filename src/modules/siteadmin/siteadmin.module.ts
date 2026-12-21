import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { PrismaModule } from '../../prisma/prisma.module';
import { SecurityModule } from '../security/security.module';
import { AuditModule } from '../audit/audit.module';
import { ExchangeModule } from '../communication/exchange/exchange.module';
import { SiteAdminService } from './siteadmin.service';
import { SiteAdminPasswordResetService } from './services/siteadmin-password-reset.service';
import { SiteAdminResetMailerService } from './services/siteadmin-reset-mailer.service';
import { SiteAdminAuthController } from './siteadmin-auth.controller';
import { SiteAdminUsersController } from './siteadmin-users.controller';
import { SiteAdminJwtStrategy } from './strategies/siteadmin-jwt.strategy';

/**
 * SiteAdmin module. Registers the `'jwt-siteadmin'` Passport strategy used by
 * `SiteAdminPermissionGuard` (also consumed by the tenant controller).
 */
@Module({
  imports: [
    PrismaModule,
    SecurityModule,
    AuditModule,
    ExchangeModule,
    PassportModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow<string>('JWT_SECRET'),
      }),
    }),
  ],
  controllers: [SiteAdminAuthController, SiteAdminUsersController],
  providers: [
    SiteAdminService,
    SiteAdminPasswordResetService,
    SiteAdminResetMailerService,
    SiteAdminJwtStrategy,
  ],
  exports: [SiteAdminService],
})
export class SiteAdminModule {}
