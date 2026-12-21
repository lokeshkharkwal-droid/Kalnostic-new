import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import { RequirePermission } from '../permissions/decorators/require-permission.decorator';
import { PERMISSION_KEYS } from '../permissions/constants/module-permissions.constant';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { JwtPayload } from '../auth/types/jwt-payload.type';
import { B2bLabListService } from './b2b-lab-list.service';
import { ListB2bLabListItemsQueryDto } from './dto/list-b2b-lab-list-items-query.dto';

/**
 * Finance › Lab List (`/b2b-lab-lists`) — read-only, B2B Referring Panel only.
 * Lists the Lab Test / Lab Panel List assigned to the caller's referral panel
 * and their rows. Access needs BOTH the `finance:panel_navigation__view_lab_list`
 * permission and a B2B session (checked in the service, so admins who bypass the
 * permission guard are still refused). Scope comes from the JWT only. GET routes
 * only — the path is on the B2B allow-list (`B2B_ALLOWED_PATH_PREFIXES`).
 */
@Controller('b2b-lab-lists')
@UseGuards(PermissionGuard)
@RequirePermission(PERMISSION_KEYS.FIN_NAV_LAB_LIST)
export class B2bLabListController {
  constructor(private readonly service: B2bLabListService) {}

  /** The Lab Test List assigned to the caller's panel (`[]` or one entry). */
  @Get('test-lists')
  findTestLists(
    @CurrentTenant() tenantId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.service.findTestLists(
      this.service.resolveContext(tenantId, user),
    );
  }

  /** The Lab Panel List assigned to the caller's panel (`[]` or one entry). */
  @Get('panel-lists')
  findPanelLists(
    @CurrentTenant() tenantId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.service.findPanelLists(
      this.service.resolveContext(tenantId, user),
    );
  }

  /** The tests of the assigned Lab Test List (paginated + search). */
  @Get('test-lists/:listId/tests')
  findListTests(
    @CurrentTenant() tenantId: string,
    @CurrentUser() user: JwtPayload,
    @Param('listId') listId: string,
    @Query() query: ListB2bLabListItemsQueryDto,
  ) {
    return this.service.findListTests(
      this.service.resolveContext(tenantId, user),
      listId,
      query,
    );
  }

  /** The panels of the assigned Lab Panel List (paginated + search). */
  @Get('panel-lists/:listId/panels')
  findListPanels(
    @CurrentTenant() tenantId: string,
    @CurrentUser() user: JwtPayload,
    @Param('listId') listId: string,
    @Query() query: ListB2bLabListItemsQueryDto,
  ) {
    return this.service.findListPanels(
      this.service.resolveContext(tenantId, user),
      listId,
      query,
    );
  }
}
