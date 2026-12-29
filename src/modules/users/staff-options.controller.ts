import { Controller, Get, Query } from '@nestjs/common';
import { UsersService } from './users.service';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { StaffOptionsQueryDto } from './dto/staff-options-query.dto';

/**
 * Tenant-wide staff **names** (`GET /users/staff/options`) for pickers that are not
 * limited to one branch: the Sales salesperson, Department person mapping, and the
 * inventory "Created By" filter.
 *
 * `users/manage` returns full user records and is limited to the caller's branch, so
 * these pickers read this endpoint instead. Never add contact, role or branch details
 * here: it is open to every branch login on purpose.
 */
@Controller('users/staff')
export class StaffOptionsController {
  constructor(private readonly usersService: UsersService) {}

  /** `{ id, name, userCode }` of the tenant's staff, searchable and paginated. */
  @Get('options')
  findOptions(
    @CurrentTenant() tenantId: string,
    @Query() query: StaffOptionsQueryDto,
  ) {
    return this.usersService.findStaffOptions(tenantId, query);
  }
}
