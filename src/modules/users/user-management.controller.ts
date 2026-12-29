import {
  UseGuards,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { PermissionGuard } from '../permissions/guards/permission.guard';
import {
  RequirePermission,
  RequireAnyPermission,
} from '../permissions/decorators/require-permission.decorator';
import {
  PERMISSION_KEYS,
  ADMIN_KEY_GROUPS,
} from '../permissions/constants/module-permissions.constant';
import { FileInterceptor } from '@nestjs/platform-express';
import { AuditAction, AuditModule } from '@prisma/client';
import { UsersService } from './users.service';
import { CreateUserDto, AssignBranchesDto } from './dto/create-user.dto';
import { CreateQuickStaffDto } from './dto/create-quick-staff.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UpdateBranchAssignmentDto } from './dto/update-branch-assignment.dto';
import { AssignDepartmentsDto } from './dto/assign-departments.dto';
import { UpdateBranchPermissionsDto } from './dto/update-branch-permissions.dto';
import { ListUsersQueryDto } from './dto/list-users-query.dto';
import { MyPermissionsQueryDto } from './dto/my-permissions-query.dto';
import {
  InvalidProfilePhotoException,
  UserBranchScopeException,
} from './exceptions/users.exceptions';
import { UserBranchScopeGuard } from './guards/user-branch-scope.guard';
import {
  assertBranchInUserScope,
  resolveUserBranchScope,
} from './utils/user-branch-scope.util';
import {
  PROFILE_LABELS,
  STAFF_ROLE_KEYS,
} from '../permissions/constants/profile-registry.constant';
import { SYSTEM_MODULES } from '../permissions/constants/system-modules.constant';
import { PERMISSION_CATALOG_BY_MODULE } from '../permissions/constants/module-permissions.constant';
import { allowedModulesForRole } from '../permissions/constants/role-module-access.config';
import { ALLOWED_PHOTO_MIME_TYPES } from '../../common/constants/validation-patterns.constant';
import { CurrentTenant } from '../auth/decorators/current-tenant.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CurrentProfile } from '../auth/decorators/current-profile.decorator';
import type { ActiveProfile } from '../auth/decorators/current-profile.decorator';
import { ActiveBranchRequiredException } from '../branch-lab-test/exceptions/branch-lab-test.exceptions';
import { Audit } from '../../common/decorators/audit.decorator';

/** 2 MB — the v2.0 profile-photo size cap. */
const MAX_PHOTO_BYTES = 2 * 1024 * 1024;

/**
 * User Management v2.0 endpoints (business-authenticated; tenant + actor from
 * the JWT). Mounted under `users/manage` so it never collides with the legacy
 * person/patient routes on `users`. Responses use the global `meta` envelope.
 *
 * A caller logged in at a branch only reaches users of that branch; tenant-level
 * roles (Business Admin / Administrator) reach every user. The rule is
 * `resolveUserBranchScope`: `UserBranchScopeGuard` applies it to the path
 * (`:id`, `:branchId`), the handlers to lists and to branch ids in the query/body.
 */
@Controller('users/manage')
@UseGuards(PermissionGuard, UserBranchScopeGuard)
export class UserManagementController {
  constructor(private readonly usersService: UsersService) {}

  /**
   * Create a staff user (returns the generated user code + login identifier). A
   * branch login must assign the new user to its own branch: without a branch it
   * could create a tenant-level admin, who sees every branch.
   */
  @Post()
  @RequirePermission(PERMISSION_KEYS.BA_UM_ADD_USER)
  @Audit({
    module: AuditModule.USER,
    action: AuditAction.CREATE,
    description: 'Created a staff user',
  })
  create(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') actorId: string,
    @Body() dto: CreateUserDto,
  ) {
    const scope = resolveUserBranchScope(profile);
    if (scope !== null && !dto.branches?.length) {
      throw new UserBranchScopeException(scope);
    }
    dto.branches?.forEach((b) => assertBranchInUserScope(scope, b.branchId));
    return this.usersService.createUser(tenantId, dto, actorId);
  }

  /**
   * Quick staff-add (Create-Order Radiologist/Phlebotomist "+"). Creates a staff
   * Person assigned to the **active branch** (from the JWT) with the chosen role
   * and modules; returns `{ id, name }` (id = personId).
   */
  @Post('quick-staff')
  @Audit({
    module: AuditModule.USER,
    action: AuditAction.CREATE,
    description: 'Quick-added a staff user from Create Order',
  })
  createQuickStaff(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') actorId: string,
    @Body() dto: CreateQuickStaffDto,
  ) {
    if (!profile.branchId) {
      throw new ActiveBranchRequiredException();
    }
    return this.usersService.createQuickStaff(
      tenantId,
      profile.branchId,
      dto,
      actorId,
    );
  }

  /**
   * List staff users (paginated, filterable, sortable). A branch login always gets
   * its own branch's users: leaving `branchId` out changes nothing, and another
   * branch's id is refused.
   */
  @Get()
  list(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Query() query: ListUsersQueryDto,
  ) {
    const scope = resolveUserBranchScope(profile);
    if (query.branchId) assertBranchInUserScope(scope, query.branchId);
    return this.usersService.listUsers(tenantId, query, scope);
  }

  /**
   * Permissions screen: one row per (globally-Active user + branch); a branch login
   * only gets its own branch's rows.
   */
  @Get('permissions')
  listProfilePermissions(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
  ) {
    return this.usersService.listProfilePermissions(
      tenantId,
      resolveUserBranchScope(profile),
    );
  }

  /**
   * The predefined role catalogue (for dropdowns). Each role also carries the
   * module keys it is allowed to access (from `role-module-access.config.ts`) so
   * the "Assigned Branches and Modules" screen can offer only the modules valid
   * for the selected role. An **empty** `modules` array means the role has no
   * module restriction (any branch-enabled module is allowed).
   */
  @Get('roles')
  roles() {
    return STAFF_ROLE_KEYS.map((key) => ({
      key,
      label: PROFILE_LABELS[key],
      modules: allowedModulesForRole(key),
    }));
  }

  /** The 14 master system modules (for dropdowns/filters). */
  @Get('modules')
  modules() {
    return SYSTEM_MODULES;
  }

  /**
   * The full system permission catalogue (all modules + actions), grouped by
   * module. Static system data the admin permission editor renders before
   * overlaying a user's current grants.
   */
  @Get('permission-catalog')
  permissionCatalog() {
    return PERMISSION_CATALOG_BY_MODULE;
  }

  /**
   * The current user's effective permissions at the requested branch, grouped by
   * module (+ a flat `allowed` key list). The role is resolved from the user's
   * assignment at that branch and the branch's own permission overrides, so the
   * same user can have different permissions per branch. `branchId` is required
   * and validated against the caller's tenant. Used by the frontend to show/hide
   * features for the branch the user is currently working in.
   */
  @Get('me/permissions')
  myPermissions(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') personId: string,
    @Query() query: MyPermissionsQueryDto,
  ) {
    return this.usersService.getMyPermissions(
      tenantId,
      personId,
      query.branchId,
    );
  }

  /**
   * Full detail for one staff user (Aadhaar masked). A branch login only gets the
   * user's assignment at its own branch.
   */
  @Get(':id')
  get(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
  ) {
    return this.usersService.getUser(
      tenantId,
      id,
      resolveUserBranchScope(profile),
    );
  }

  /** Edit a staff user (identity, password, role, status). */
  @Patch(':id')
  @RequireAnyPermission(...ADMIN_KEY_GROUPS.USER_UPDATE)
  @Audit({
    module: AuditModule.USER,
    action: AuditAction.UPDATE,
    description: 'Updated a staff user',
  })
  update(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') actorId: string,
    @Param('id') id: string,
    @Body() dto: UpdateUserDto,
  ) {
    return this.usersService.updateUser(id, tenantId, dto, actorId);
  }

  /** Upload/replace the user's profile photo (JPG/JPEG/PNG, ≤ 2 MB). */
  @Post(':id/photo')
  @Audit({
    module: AuditModule.USER,
    action: AuditAction.UPDATE,
    description: 'Updated a staff user profile photo',
  })
  @UseInterceptors(
    FileInterceptor('photo', {
      limits: { fileSize: MAX_PHOTO_BYTES },
      fileFilter: (_req, file, cb) => {
        if (
          (ALLOWED_PHOTO_MIME_TYPES as readonly string[]).includes(
            file.mimetype,
          )
        ) {
          cb(null, true);
        } else {
          cb(
            new InvalidProfilePhotoException(
              'Only JPG, JPEG and PNG images are allowed',
            ),
            false,
          );
        }
      },
    }),
  )
  uploadPhoto(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') actorId: string,
    @Param('id') id: string,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    if (!file) {
      throw new InvalidProfilePhotoException('No photo file was uploaded');
    }
    return this.usersService.uploadProfilePhoto(id, tenantId, file, actorId);
  }

  /**
   * Assign (or update) the user's branch assignments in bulk. A branch login may
   * only send its own branch, and never revokes the user's other branches.
   */
  @Post(':id/branches')
  @Audit({
    module: AuditModule.USER,
    action: AuditAction.UPDATE,
    description: 'Assigned branches to a staff user',
  })
  assignBranches(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') actorId: string,
    @Param('id') id: string,
    @Body() dto: AssignBranchesDto,
  ) {
    const scope = resolveUserBranchScope(profile);
    dto.branches.forEach((b) => assertBranchInUserScope(scope, b.branchId));
    return this.usersService.assignBranches(
      tenantId,
      id,
      dto.branches,
      actorId,
      scope === null && (dto.shouldRevokeUnlisted ?? false),
    );
  }

  /** Patch a single (user + branch) assignment. */
  @Patch(':id/branches/:branchId')
  @Audit({
    module: AuditModule.USER,
    action: AuditAction.UPDATE,
    description: 'Updated a staff user branch assignment',
  })
  updateBranchAssignment(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') actorId: string,
    @Param('id') id: string,
    @Param('branchId') branchId: string,
    @Body() dto: UpdateBranchAssignmentDto,
  ) {
    return this.usersService.updateBranchAssignment(
      tenantId,
      id,
      branchId,
      dto,
      actorId,
    );
  }

  /** Revoke (remove) a single (user + branch) assignment. */
  @Delete(':id/branches/:branchId')
  @Audit({
    module: AuditModule.USER,
    action: AuditAction.UPDATE,
    description: 'Revoked a staff user branch assignment',
  })
  revokeBranchAssignment(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') actorId: string,
    @Param('id') id: string,
    @Param('branchId') branchId: string,
  ) {
    return this.usersService.revokeBranchAssignment(
      tenantId,
      id,
      branchId,
      actorId,
    );
  }

  /** List the departments the user is assigned to (tenant-wide). */
  @Get(':id/departments')
  getDepartmentAssignments(
    @CurrentTenant() tenantId: string,
    @Param('id') id: string,
  ) {
    return this.usersService.getDepartmentAssignments(tenantId, id);
  }

  /** Assign (replace) the user's department set, marking one as default. */
  @Post(':id/departments')
  @Audit({
    module: AuditModule.USER,
    action: AuditAction.UPDATE,
    description: 'Assigned departments to a staff user',
  })
  assignDepartments(
    @CurrentTenant() tenantId: string,
    @Param('id') id: string,
    @Body() dto: AssignDepartmentsDto,
  ) {
    return this.usersService.assignDepartments(tenantId, id, dto);
  }

  /** Global deactivate (tenant-wide). */
  @Patch(':id/deactivate')
  @Audit({
    module: AuditModule.USER,
    action: AuditAction.UPDATE,
    description: 'Deactivated a staff user (global)',
  })
  deactivate(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') actorId: string,
    @Param('id') id: string,
  ) {
    return this.usersService.deactivateUser(tenantId, id, actorId);
  }

  /** Global activate (tenant-wide). */
  @Patch(':id/activate')
  @Audit({
    module: AuditModule.USER,
    action: AuditAction.UPDATE,
    description: 'Activated a staff user (global)',
  })
  activate(
    @CurrentTenant() tenantId: string,
    @CurrentUser('person_id') actorId: string,
    @Param('id') id: string,
  ) {
    return this.usersService.activateUser(tenantId, id, actorId);
  }

  /** Resolve module-grouped permissions for a (user + branch). */
  @Get(':id/branch-permissions')
  getBranchPermissions(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @Param('id') id: string,
    @Query('branchId') branchId: string,
  ) {
    assertBranchInUserScope(resolveUserBranchScope(profile), branchId);
    return this.usersService.getBranchPermissions(tenantId, id, branchId);
  }

  /** Replace the (user + branch) permission grants. */
  @Put(':id/branch-permissions')
  @RequireAnyPermission(...ADMIN_KEY_GROUPS.USER_UPDATE_PERMISSIONS)
  @Audit({
    module: AuditModule.USER,
    action: AuditAction.UPDATE,
    description: 'Updated staff user branch permissions',
  })
  updateBranchPermissions(
    @CurrentTenant() tenantId: string,
    @CurrentProfile() profile: ActiveProfile,
    @CurrentUser('person_id') actorId: string,
    @Param('id') id: string,
    @Body() dto: UpdateBranchPermissionsDto,
  ) {
    assertBranchInUserScope(resolveUserBranchScope(profile), dto.branchId);
    return this.usersService.updateBranchPermissions(
      tenantId,
      id,
      dto,
      actorId,
    );
  }
}
