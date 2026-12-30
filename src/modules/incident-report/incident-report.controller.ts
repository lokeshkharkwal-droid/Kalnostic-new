import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { AuditAction, AuditModule } from '@prisma/client';
import { Audit } from '../../common/decorators/audit.decorator';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CurrentProfile } from '../auth/decorators/current-profile.decorator';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';
import type { JwtPayload } from '../auth/types/jwt-payload.type';
import { IncidentReportService } from './incident-report.service';
import type { IncidentActor } from './incident-report.service';
import { ListIncidentsQueryDto } from './dto/list-incidents-query.dto';
import { LookupsQueryDto } from './dto/lookups-query.dto';
import { CreateIncidentDto } from './dto/create-incident.dto';
import { UpdateIncidentDto } from './dto/update-incident.dto';
import { ChangeStatusDto } from './dto/change-status.dto';
import { DeleteIncidentDto } from './dto/delete-incident.dto';

/**
 * Incident Reporting & CAPA endpoints (`/incident-reports`). Business-
 * authenticated via the global `JwtAuthGuard`; the tenant, person and active
 * branch come from the JWT (never the request body). Per-permission RBAC is
 * gated on the frontend (consistent with the rest of the business API).
 */
@Controller('incident-reports')
export class IncidentReportController {
  constructor(private readonly service: IncidentReportService) {}

  /** The signed-in user, as the service's actor context. */
  private actor(user: JwtPayload, profile: ActiveProfile): IncidentActor {
    return {
      personId: user.person_id,
      displayName: user.display_name || user.username || 'User',
      activeBranchId: profile.branchId,
    };
  }

  /** Paginated incident register for the tenant (filterable). */
  @Get()
  list(
    @CurrentTenant() tenantId: string,
    @Query() query: ListIncidentsQueryDto,
  ) {
    return this.service.list(tenantId, query);
  }

  // ── Literal routes (must precede ':id') ──────────────────────────────────────

  /** Branches, departments, categories (+subcategories) and staff for the form. */
  @Get('lookups')
  lookups(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Query() query: LookupsQueryDto,
  ) {
    return this.service.lookups(tenantId, profile.branchId, query.branchId);
  }

  /** Report a new incident. */
  @Post()
  @Audit({
    module: AuditModule.INCIDENT_REPORT,
    action: AuditAction.CREATE,
    description: 'Reported an incident',
  })
  create(
    @CurrentTenant() tenantId: string,
    @CurrentUser() user: JwtPayload,
    @CurrentProfile() profile: ActiveProfile,
    @Body() dto: CreateIncidentDto,
  ) {
    return this.service.create(tenantId, dto, this.actor(user, profile));
  }

  /** One incident with its activity log + attachments. */
  @Get(':id')
  get(
    @CurrentTenant() tenantId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.get(id, tenantId);
  }

  /** Edit an incident's details (logged as an activity step). */
  @Patch(':id')
  @Audit({
    module: AuditModule.INCIDENT_REPORT,
    action: AuditAction.UPDATE,
    description: 'Edited an incident',
  })
  update(
    @CurrentTenant() tenantId: string,
    @CurrentUser() user: JwtPayload,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateIncidentDto,
  ) {
    return this.service.update(id, dto, tenantId, this.actor(user, profile));
  }

  /** Move an incident through its workflow (status + CAPA + reassignment). */
  @Post(':id/status')
  @HttpCode(200)
  @Audit({
    module: AuditModule.INCIDENT_REPORT,
    action: AuditAction.UPDATE,
    description: 'Changed an incident status',
  })
  changeStatus(
    @CurrentTenant() tenantId: string,
    @CurrentUser() user: JwtPayload,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ChangeStatusDto,
  ) {
    return this.service.changeStatus(
      id,
      dto,
      tenantId,
      this.actor(user, profile),
    );
  }

  /** Soft-delete an incident (reason required; history retained). */
  @Delete(':id')
  @Audit({
    module: AuditModule.INCIDENT_REPORT,
    action: AuditAction.DELETE,
    description: 'Deleted an incident',
  })
  remove(
    @CurrentTenant() tenantId: string,
    @CurrentUser() user: JwtPayload,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: DeleteIncidentDto,
  ) {
    return this.service.remove(
      id,
      query.reason,
      tenantId,
      this.actor(user, profile),
    );
  }
}
