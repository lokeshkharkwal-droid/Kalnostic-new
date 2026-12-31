import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  AccountKind,
  AuthRole,
  Branch,
  Gender,
  Person,
  Prisma,
  StaffStatus,
  TenantStaffMembership,
  UserBranchProfile,
  UserType,
} from '@prisma/client';
import { randomBytes } from 'crypto';
import { mkdir, writeFile } from 'fs/promises';
import { extname, join } from 'path';
import { PrismaService } from '../../prisma/prisma.service';
import { normalizePhone } from '../../common/utils/phone.util';
import { staffSidePersons } from '../../common/utils/account-kind.util';
import { PasswordService } from '../security/password.service';
import { UsernameGeneratorService } from '../security/username-generator.service';
import { EncryptionService } from '../security/encryption.service';
import { BranchService } from '../branch/branch.service';
import { PaginatedResult } from '../../common/dto/response.dto';
import {
  isProfileValidForBranch,
  PROFILE_BRANCH_MATRIX,
  PROFILE_LABELS,
  ProfileKey,
} from '../permissions/constants/profile-registry.constant';
import { AuthRoleService } from '../auth-role/auth-role.service';
import {
  MODULE_PERMISSION_CATALOG,
  roleTemplateModules,
  B2B_BASELINE_PERMISSION_KEYS,
  derivedDefaultAllowed,
} from '../permissions/constants/module-permissions.constant';
import {
  MISCELLANEOUS_MODULE_KEY,
  isMiscellaneousPermissionKey,
  permissionNumberValue,
  resolveMiscellaneousPermissions,
} from '../permissions/constants/miscellaneous-permissions.constant';
import type {
  MiscellaneousControl,
  StoredPermissionOverride,
} from '../permissions/constants/miscellaneous-permissions.constant';
import {
  isValidModuleKey,
  moduleLabel,
  SYSTEM_MODULES,
} from '../permissions/constants/system-modules.constant';
import { allowedModulesForRole } from '../permissions/constants/role-module-access.config';
import { BRANCH_MODULES } from '../branch-catalogue/constants/branch-modules.constant';
import { BranchAssignmentItemDto, CreateUserDto } from './dto/create-user.dto';
import { CreateQuickStaffDto } from './dto/create-quick-staff.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UpdateBranchAssignmentDto } from './dto/update-branch-assignment.dto';
import { AssignDepartmentsDto } from './dto/assign-departments.dto';
import { UpdateBranchPermissionsDto } from './dto/update-branch-permissions.dto';
import { ListUsersQueryDto, UserSortField } from './dto/list-users-query.dto';
import { ListRegisteredUsersQueryDto } from './dto/list-registered-users-query.dto';
import { StaffOptionsQueryDto } from './dto/staff-options-query.dto';
import {
  DefaultDepartmentNotSelectedException,
  DefaultModuleNotInModulesException,
  InvalidDepartmentAssignmentException,
  InvalidModuleKeyException,
  ModuleNotAssignedToUserException,
  ModuleNotEnabledForBranchException,
  ModuleNotInRoleTemplateException,
  ModuleNotValidForBranchTypeException,
  MultipleDefaultBranchException,
  NoModuleAccessAtBranchException,
  NotOwnerTenantException,
  PersonAlreadyStaffException,
  PersonEmailTakenException,
  PersonNotFoundException,
  PersonPhoneTakenException,
  ProfileInvalidForBranchException,
  ProfileNotFoundException,
  CannotDeactivatePrimaryAdminException,
  StaffMembershipNotFoundException,
  UnderageUserException,
  UsernameTakenException,
} from './exceptions/users.exceptions';

/** Minimum age (in whole years) for a staff user (v2.0). */
const MIN_USER_AGE = 18;

/**
 * Profile/role keys (AuthRole.key) that identify a **radiology technician** for
 * the Create-Order Radiology section's Technician picker. Backed by the radiology
 * technician role in PROFILE_REGISTRY.
 */
const RADIOLOGY_TECHNICIAN_ROLE_KEYS: string[] = ['radiology_assistant'];

/**
 * Profile/role keys (AuthRole.key) that identify a **radiologist** for the
 * Create-Order Radiology section's Radiologist picker. A radiologist is now a
 * staff Person holding this role at a branch (the old Radiologist master table
 * was deprecated).
 */
const RADIOLOGIST_ROLE_KEYS: string[] = ['radiologist'];

/**
 * Profile/role keys (AuthRole.key) that identify a **phlebotomist** for the
 * Create-Order Diagnostics section's Phlebotomist picker. A phlebotomist is now
 * a staff Person holding this role at a branch (the old Phlebotomist master
 * table was deprecated).
 */
const PHLEBOTOMIST_ROLE_KEYS: string[] = ['phlebotomist'];

/**
 * Profile/role keys (AuthRole.key) that identify a **lab technician** for the
 * Technician Reporting "Schedule/Reschedule Test" Assign To picker
 * (LABORATORY.docx §5.6). Same role-key set `LabReportDirectoryService.
 * assertActiveTechnician` validates a `ScheduledTest.assignedToId` against.
 */
const LAB_TECHNICIAN_ROLE_KEYS: string[] = [
  'lab_technician',
  'junior_lab_technician',
  'senior_lab_technician',
];

/** A validated, normalised branch assignment (internal to UsersService). */
interface PreparedAssignment {
  branchId: string;
  authRoleId: string;
  /** Resolved role key — kept for module-template checks and error messages. */
  roleKey: string;
  isDefault: boolean;
  defaultModuleId: string | null;
  enabledModules: string[];
  branchStatus: StaffStatus;
}

/** Eager-load the assigned role, so its stable `key`/`name` are available. */
const PROFILE_WITH_ROLE = {
  authRole: true,
} satisfies Prisma.UserBranchProfileInclude;

/** A branch profile with its role relation loaded. */
type UserBranchProfileWithRole = UserBranchProfile & {
  authRole: AuthRole | null;
};

/** A staff membership with its (optional) primary-role relation loaded. */
type MembershipWithRole = TenantStaffMembership & { authRole: AuthRole | null };

/** One assigned branch (with its role + module) on a user-list row. */
export interface UserListBranch {
  branchId: string | null;
  branchName: string | null;
  roleKey: string;
  roleLabel: string;
  branchStatus: StaffStatus;
  isDefault: boolean;
  moduleId: string | null;
  moduleLabel: string | null;
}

/** A row in the v2.0 User List (one per staff member). */
export interface UserListRow {
  id: string;
  userCode: string;
  employeeName: string;
  username: string | null;
  email: string | null;
  mobile: string | null;
  role: string;
  roleLabel: string;
  /** Branch names only (kept for back-compat); see `branches` for full detail. */
  assignedBranches: string[];
  /** Every active assignment with its role, module, status and default flag. */
  branches: UserListBranch[];
  defaultBranch: string | null;
  defaultModule: string | null;
  status: StaffStatus;
  /** True for the tenant's default admin — the FE disables its deactivate control. */
  isPrimaryAdmin: boolean;
}

/** A row in the Permissions screen (one per user + branch; status always Active). */
export interface ProfilePermissionRow {
  id: string; // userBranchProfile id
  userCode: string;
  username: string | null;
  role: string;
  roleLabel: string;
  branch: string;
  status: StaffStatus;
}

/** A module-grouped permission with its resolved grant for a (user + branch). */
export interface ResolvedBranchPermission {
  moduleKey: string;
  moduleLabel: string;
  /** Sub-section slug within the module (for grouping in the editor). */
  section: string;
  /** Human-readable sub-section heading. */
  sectionLabel: string;
  permissionKey: string;
  label: string;
  baseline: boolean;
  allowed: boolean; // effective value (override ?? baseline)
  /** Miscellaneous items only: which control edits the item. */
  control?: MiscellaneousControl;
  /** "Discount allowed (%)" only: effective number, null = not set. */
  value?: number | null;
  /** "Discount allowed (%)" only: the number that applies without an own override. */
  baselineValue?: number | null;
}

/** A module with its allowed permission keys (grouped output). */
export interface PermissionModuleGroup {
  moduleKey: string;
  moduleLabel: string;
  moduleAllowed: boolean; // true if any permission in this module is allowed
  permissions: string[]; // allowed permission keys only
}

/** The role driving a user's permissions at a branch. */
export interface ResolvedRole {
  key: string;
  label: string;
}

/** A module enabled for a branch (id + display label). */
export interface BranchModuleSummary {
  moduleKey: string;
  label: string;
}

/** The module-grouped permission output (no per-request context). */
export interface GroupedPermissions {
  modules: PermissionModuleGroup[];
  allowed: string[];
}

/**
 * The current user's effective permissions at a branch: the role driving them,
 * the modules enabled for that branch, the module-grouped grid, and a flat list
 * of granted permission keys (the frontend keys off `allowed` for show/hide).
 */
export interface MyPermissions extends GroupedPermissions {
  /** The role driving permissions at the branch; null when the user is unassigned. */
  role: ResolvedRole | null;
  /** The modules enabled for the branch. */
  branchModules: BranchModuleSummary[];
  /**
   * The user's Default Module at this branch (`UserBranchProfile.defaultModuleId`,
   * a module key) - where the app opens after login. `null` when none is set or the
   * user has no role here. It is not checked against access: the frontend only lands
   * on it when the module is actually visible to the user.
   */
  defaultModule: string | null;
}

// ── SiteAdmin: Registered Users (cross-portal, platform-level) ────────────────

/** Person kind on the SiteAdmin Registered Users surface. */
export type RegisteredUserType = 'STAFF' | 'PATIENT';

/** A row in the SiteAdmin Registered Users list (one per person). */
export interface RegisteredUserRow {
  id: string;
  name: string;
  username: string | null;
  email: string | null;
  userType: RegisteredUserType;
  status: 'ACTIVE' | 'INACTIVE';
}

/** One branch assignment on a registered-user's business membership. */
export interface RegisteredUserMembershipBranch {
  branchId: string | null;
  branchName: string | null;
  roleKey: string;
  roleLabel: string;
  branchStatus: StaffStatus;
  isDefault: boolean;
  moduleLabel: string | null;
}

/** A person's staff membership at one business (for the read-only detail). */
export interface RegisteredUserMembership {
  tenantId: string;
  tenantName: string;
  userCode: string;
  userType: UserType;
  status: StaffStatus;
  roleKey: string | null;
  roleLabel: string | null;
  branches: RegisteredUserMembershipBranch[];
}

/** Full SiteAdmin detail for one registered person (read-only). */
export interface RegisteredUserDetail {
  person: Omit<Person, 'aadhaarNumber'> & { aadhaarMasked: string | null };
  username: string | null;
  loginPhone: string | null;
  loginEmail: string | null;
  userType: RegisteredUserType;
  status: 'ACTIVE' | 'INACTIVE';
  /** Staff memberships across businesses; empty for a pure patient. */
  memberships: RegisteredUserMembership[];
}

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwordService: PasswordService,
    private readonly usernameService: UsernameGeneratorService,
    private readonly encryptionService: EncryptionService,
    private readonly branchService: BranchService,
    private readonly authRoleService: AuthRoleService,
    private readonly eventEmitter: EventEmitter2,
    private readonly config: ConfigService,
  ) {}

  /**
   * The stable role key/label for a loaded profile — from the role relation, with
   * a fallback to the (deprecated, transition-only) `profileKey` column.
   */
  private roleView(
    role: AuthRole | null,
    fallbackKey?: string | null,
  ): { key: string; label: string } {
    const key = role?.key ?? fallbackKey ?? '';
    const label =
      role?.name ?? (key ? (PROFILE_LABELS[key as ProfileKey] ?? key) : '');
    return { key, label };
  }

  /**
   * Whether a role is tenant-level (cannot be pinned to a branch). System roles
   * use PROFILE_BRANCH_MATRIX (code); custom roles use their `allowedBranchTypes`.
   */
  private isTenantLevelRole(role: AuthRole): boolean {
    return role.isSystem
      ? (PROFILE_BRANCH_MATRIX[role.key as ProfileKey] ?? []).length === 0
      : role.allowedBranchTypes.length === 0;
  }

  /**
   * Fetch a person by id (platform-level lookup, no tenant scope).
   * @throws PersonNotFoundException if missing
   */
  async findById(personId: string): Promise<Person> {
    const person = await this.prisma.person.findFirst({
      where: { id: personId, deletedAt: null },
    });
    if (!person) {
      throw new PersonNotFoundException(personId);
    }
    return person;
  }

  /**
   * Lightweight `{ id, name }` options for the Create-Order **Radiology
   * Technician** picker. A technician is a Person holding an active radiology
   * technician profile (`RADIOLOGY_TECHNICIAN_ROLE_KEYS`) at the active branch;
   * the returned id is a `personId`, directly usable as an order's
   * `radiology.radiologyTechnicianId`. Resolves in two steps (there is no Person
   * relation on `user_branch_profiles`): the branch's technician personIds, then
   * the active Persons, with a case-insensitive name `search`.
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT profile)
   * @param filters optional search + offset pagination
   * @returns full `{ id, name }[]` when `page` is omitted, else a paginated envelope
   */
  async findRadiologyTechnicianOptions(
    tenantId: string,
    branchId: string,
    filters: { search?: string; page?: number; limit?: number } = {},
  ): Promise<
    | Array<{ id: string; name: string }>
    | PaginatedResult<{ id: string; name: string }>
  > {
    return this.findStaffOptionsByRole(
      tenantId,
      branchId,
      RADIOLOGY_TECHNICIAN_ROLE_KEYS,
      filters,
    );
  }

  /**
   * Lightweight `{ id, name }` options for the Create-Order **Radiologist**
   * picker — the active branch's staff holding the `radiologist` role. The
   * returned id is a `personId`, directly usable as an order's
   * `radiology.radiologistId`.
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT profile)
   * @param filters optional search + offset pagination
   * @returns full `{ id, name }[]` when `page` is omitted, else a paginated envelope
   */
  async findRadiologistOptions(
    tenantId: string,
    branchId: string,
    filters: { search?: string; page?: number; limit?: number } = {},
  ): Promise<
    | Array<{ id: string; name: string }>
    | PaginatedResult<{ id: string; name: string }>
  > {
    return this.findStaffOptionsByRole(
      tenantId,
      branchId,
      RADIOLOGIST_ROLE_KEYS,
      filters,
    );
  }

  /**
   * Lightweight `{ id, name }` options for the Create-Order **Phlebotomist**
   * picker — the active branch's staff holding the `phlebotomist` role. The
   * returned id is a `personId`, directly usable as an order's
   * `diagnostics.phlebotomistId`.
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT profile)
   * @param filters optional search + offset pagination
   * @returns full `{ id, name }[]` when `page` is omitted, else a paginated envelope
   */
  async findPhlebotomistOptions(
    tenantId: string,
    branchId: string,
    filters: { search?: string; page?: number; limit?: number } = {},
  ): Promise<
    | Array<{ id: string; name: string }>
    | PaginatedResult<{ id: string; name: string }>
  > {
    return this.findStaffOptionsByRole(
      tenantId,
      branchId,
      PHLEBOTOMIST_ROLE_KEYS,
      filters,
    );
  }

  /**
   * Lightweight `{ id, name }` options — the active branch's lab technicians,
   * optionally filtered by a name `search`. Backs the Technician Reporting
   * "Schedule/Reschedule Test" Assign To picker (LABORATORY.docx §5.6), which
   * had no options source at all before this — the returned `id` is a
   * `personId`, directly usable as `ScheduleTestDto.assignedToId`.
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT profile)
   * @param filters optional search + offset pagination
   * @returns full `{ id, name }[]` when `page` is omitted, else a paginated envelope
   */
  async findLabTechnicianOptions(
    tenantId: string,
    branchId: string,
    filters: { search?: string; page?: number; limit?: number } = {},
  ): Promise<
    | Array<{ id: string; name: string }>
    | PaginatedResult<{ id: string; name: string }>
  > {
    return this.findStaffOptionsByRole(
      tenantId,
      branchId,
      LAB_TECHNICIAN_ROLE_KEYS,
      filters,
    );
  }

  /**
   * Assert that `personId` is an active Person holding one of `roleKeys` at the
   * given branch (a valid staff pick for an order section). Used by OrderService
   * to validate radiologist/phlebotomist references now that they are Persons.
   * @param tenantId tenant scope
   * @param branchId branch the role must be held at (null → tenant-level only)
   * @param personId the candidate person id
   * @param roleKeys acceptable AuthRole keys
   * @throws PersonNotFoundException if no active matching profile exists
   */
  async assertBranchRole(
    tenantId: string,
    branchId: string | null,
    personId: string,
    roleKeys: string[],
  ): Promise<void> {
    const profile = await this.prisma.userBranchProfile.findFirst({
      where: {
        tenantId,
        branchId,
        personId,
        deletedAt: null,
        branchStatus: StaffStatus.ACTIVE,
        authRole: { key: { in: roleKeys } },
      },
      select: { id: true },
    });
    if (!profile) {
      throw new PersonNotFoundException(personId);
    }
  }

  /**
   * Shared resolver for the branch-staff-by-role option pickers. Resolves in two
   * steps (there is no Person relation on `user_branch_profiles`): the branch's
   * active personIds holding one of `roleKeys`, then the active Persons, with a
   * case-insensitive name `search`.
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT profile)
   * @param roleKeys AuthRole keys that qualify
   * @param filters optional search + offset pagination
   * @returns full `{ id, name }[]` when `page` is omitted, else a paginated envelope
   */
  private async findStaffOptionsByRole(
    tenantId: string,
    branchId: string,
    roleKeys: string[],
    filters: { search?: string; page?: number; limit?: number } = {},
  ): Promise<
    | Array<{ id: string; name: string }>
    | PaginatedResult<{ id: string; name: string }>
  > {
    const limit = filters.limit ?? 20;
    const profiles = await this.prisma.userBranchProfile.findMany({
      where: {
        tenantId,
        branchId,
        deletedAt: null,
        branchStatus: StaffStatus.ACTIVE,
        authRole: { key: { in: roleKeys } },
      },
      select: { personId: true },
      distinct: ['personId'],
    });
    const personIds = profiles.map((p) => p.personId);
    if (personIds.length === 0) {
      return filters.page === undefined
        ? []
        : { data: [], total: 0, page: filters.page, limit };
    }

    const where: Prisma.PersonWhereInput = {
      id: { in: personIds },
      deletedAt: null,
      isActive: true,
    };
    const term = filters.search?.trim();
    if (term) {
      where.OR = [
        { firstName: { contains: term, mode: 'insensitive' } },
        { lastName: { contains: term, mode: 'insensitive' } },
      ];
    }

    const select = { id: true, firstName: true, lastName: true } as const;
    const orderBy = { firstName: 'asc' } as const;
    const toOption = (r: {
      id: string;
      firstName: string;
      lastName: string | null;
    }) => ({
      id: r.id,
      name: [r.firstName, r.lastName].filter(Boolean).join(' '),
    });

    if (filters.page === undefined) {
      const rows = await this.prisma.person.findMany({
        where,
        select,
        orderBy,
      });
      return rows.map(toOption);
    }

    const page = filters.page;
    const [rows, total] = await Promise.all([
      this.prisma.person.findMany({
        where,
        select,
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.person.count({ where }),
    ]);
    return { data: rows.map(toOption), total, page, limit };
  }

  /**
   * Lightweight `{ id, name }` options listing **every active user** at the active
   * branch, regardless of role — used by the Create-Order Radiology section's
   * Technician picker (which must offer all branch staff, not only radiology
   * technicians). Like {@link findRadiologyTechnicianOptions} but without the
   * role filter: any Person holding an active `user_branch_profiles` row at the
   * branch qualifies. Resolves in two steps (there is no Person relation on
   * `user_branch_profiles`): the branch's active personIds, then the active
   * Persons, with a case-insensitive name `search`.
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT profile)
   * @param filters optional search + offset pagination
   * @returns full `{ id, name }[]` when `page` is omitted, else a paginated envelope
   */
  async findActiveBranchUserOptions(
    tenantId: string,
    branchId: string,
    filters: { search?: string; page?: number; limit?: number } = {},
  ): Promise<
    | Array<{ id: string; name: string }>
    | PaginatedResult<{ id: string; name: string }>
  > {
    const limit = filters.limit ?? 20;
    const profiles = await this.prisma.userBranchProfile.findMany({
      where: {
        tenantId,
        branchId,
        deletedAt: null,
        branchStatus: StaffStatus.ACTIVE,
      },
      select: { personId: true },
      distinct: ['personId'],
    });
    const personIds = profiles.map((p) => p.personId);
    if (personIds.length === 0) {
      return filters.page === undefined
        ? []
        : { data: [], total: 0, page: filters.page, limit };
    }

    const where: Prisma.PersonWhereInput = {
      id: { in: personIds },
      deletedAt: null,
      isActive: true,
    };
    const term = filters.search?.trim();
    if (term) {
      where.OR = [
        { firstName: { contains: term, mode: 'insensitive' } },
        { lastName: { contains: term, mode: 'insensitive' } },
      ];
    }

    const select = { id: true, firstName: true, lastName: true } as const;
    const orderBy = { firstName: 'asc' } as const;
    const toOption = (r: {
      id: string;
      firstName: string;
      lastName: string | null;
    }) => ({
      id: r.id,
      name: [r.firstName, r.lastName].filter(Boolean).join(' '),
    });

    if (filters.page === undefined) {
      const rows = await this.prisma.person.findMany({
        where,
        select,
        orderBy,
      });
      return rows.map(toOption);
    }

    const page = filters.page;
    const [rows, total] = await Promise.all([
      this.prisma.person.findMany({
        where,
        select,
        orderBy,
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.person.count({ where }),
    ]);
    return { data: rows.map(toOption), total, page, limit };
  }

  /**
   * Staff **names** across the whole tenant (or one branch), for pickers that are not
   * limited to the caller's branch. Lists the same people in the same order as
   * {@link listUsers}, but returns only the id, name and user code, and searches only
   * those — never contact, role or branch details.
   * @param tenantId tenant scope (from the JWT)
   * @param query optional `search` / `branchId` + pagination
   */
  async findStaffOptions(
    tenantId: string,
    query: StaffOptionsQueryDto,
  ): Promise<PaginatedResult<{ id: string; name: string; userCode: string }>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const memberships = await this.prisma.tenantStaffMembership.findMany({
      where: {
        tenantId,
        deletedAt: null,
        ...(query.branchId && {
          personId: {
            in: await this.findBranchPersonIds(tenantId, query.branchId),
          },
        }),
      },
      select: { personId: true, userCode: true },
      orderBy: { createdAt: 'asc' },
    });
    const persons = await this.prisma.person.findMany({
      where: { id: { in: memberships.map((m) => m.personId) } },
      select: { id: true, firstName: true },
    });
    const nameById = new Map(persons.map((p) => [p.id, p.firstName]));

    const term = query.search?.trim().toLowerCase() ?? '';
    const options = memberships
      .map((m) => ({
        id: m.personId,
        name: nameById.get(m.personId) ?? '',
        userCode: m.userCode,
      }))
      .filter(
        (o) =>
          o.name.toLowerCase().includes(term) ||
          o.userCode.toLowerCase().includes(term),
      );
    return {
      data: options.slice((page - 1) * limit, page * limit),
      total: options.length,
      page,
      limit,
    };
  }

  /**
   * Whether a user belongs to a branch: holds an active assignment there. An
   * assignment paused with `branchStatus = INACTIVE` still counts, so the branch can
   * see and re-activate it.
   */
  async isUserAtBranch(
    tenantId: string,
    personId: string,
    branchId: string,
  ): Promise<boolean> {
    const profile = await this.prisma.userBranchProfile.findFirst({
      where: { tenantId, personId, branchId, isActive: true, deletedAt: null },
      select: { id: true },
    });
    return profile !== null;
  }

  /** Ids of every user assigned to a branch (same rule as {@link isUserAtBranch}). */
  private async findBranchPersonIds(
    tenantId: string,
    branchId: string,
  ): Promise<string[]> {
    const profiles = await this.prisma.userBranchProfile.findMany({
      where: { tenantId, branchId, isActive: true, deletedAt: null },
      select: { personId: true },
      distinct: ['personId'],
    });
    return profiles.map((p) => p.personId);
  }

  /** The assignments a caller may see: all of them, or only its own branch's. */
  private profilesInScope(
    profiles: UserBranchProfileWithRole[],
    scopeBranchId: string | null,
  ): UserBranchProfileWithRole[] {
    return scopeBranchId
      ? profiles.filter((p) => p.branchId === scopeBranchId)
      : profiles;
  }

  /**
   * Whether a person is an active staff member of a tenant — i.e. holds at least one
   * active branch/tenant-level profile (`user_branch_profiles`) in that tenant and is
   * an active, non-deleted person. Used by other modules to validate an employee link.
   * @param personId the person to check
   * @param tenantId the tenant the person must belong to as staff
   * @returns true when the person is active staff of the tenant
   */
  async isActiveStaffOfTenant(
    personId: string,
    tenantId: string,
  ): Promise<boolean> {
    // No Prisma relation exists between UserBranchProfile and Person, so check both
    // independently: the person must be active staff, and hold an active profile in
    // the tenant.
    const [person, profile] = await Promise.all([
      this.prisma.person.findFirst({
        where: {
          id: personId,
          isStaff: true,
          isActive: true,
          deletedAt: null,
        },
        select: { id: true },
      }),
      this.prisma.userBranchProfile.findFirst({
        where: { personId, tenantId, isActive: true, deletedAt: null },
        select: { id: true },
      }),
    ]);
    return person !== null && profile !== null;
  }

  /**
   * All active profile assignments for a person, each with its role relation
   * loaded (used to build the JWT — `authRole.key`/`.name` feed `profile_key`/
   * `profile_label`).
   */
  async getPersonProfiles(
    personId: string,
  ): Promise<UserBranchProfileWithRole[]> {
    return this.prisma.userBranchProfile.findMany({
      where: { personId, isActive: true, deletedAt: null },
      include: PROFILE_WITH_ROLE,
    });
  }

  // ── User Management v2.0 ────────────────────────────────────────────────────

  /**
   * Create a staff user (v2.0). Identity → Person, credentials →
   * PersonCredentials (username + chosen password), employment →
   * TenantStaffMembership (sequential `userCode`, type, optional primary role,
   * global status). The authoritative role is assigned **per branch** on
   * UserBranchProfile; a user may be created with no role and assigned to
   * branches later. Aadhaar is encrypted at rest.
   * @returns the person, membership, generated user code, and login identifier
   */
  async createUser(
    tenantId: string,
    dto: CreateUserDto,
    createdBy: string,
  ): Promise<{
    person: Person;
    membership: TenantStaffMembership & { roleKey: string | null };
    userCode: string;
    loginIdentifier: string;
  }> {
    this.assertAdult(dto.dateOfBirth);
    // Resolve the optional primary role to a role row (throws if unknown).
    const primaryRole = dto.roleKey
      ? await this.authRoleService.resolveByKey(tenantId, dto.roleKey)
      : null;
    // Reuse an existing identity (e.g. a patient) with the same phone instead of
    // rejecting it; blocks only a duplicate staff membership in THIS tenant.
    const personLink = await this.resolveStaffPersonForCreate(
      tenantId,
      dto.mobileNumber,
      dto.email,
    );
    await this.assertUsernameUnique(
      dto.username,
      personLink.mode === 'reuse' ? personLink.personId : undefined,
    );

    const prepared = await this.prepareBranchAssignments(
      tenantId,
      dto.roleKey ?? null,
      dto.branches ?? [],
    );

    const passwordHash = await this.passwordService.hash(dto.password);
    const aadhaarEnc = dto.aadhaarNumber
      ? this.encryptionService.encrypt(dto.aadhaarNumber)
      : null;
    const status = dto.status ?? StaffStatus.ACTIVE;
    const isTenantLevelRole = primaryRole
      ? this.isTenantLevelRole(primaryRole)
      : false;

    const result = await this.prisma
      .withTenant(tenantId, async (tx) => {
        const tenant = await tx.tenant.update({
          where: { id: tenantId },
          data: { staffCounter: { increment: 1 } },
          select: { staffCounter: true },
        });
        const userCode = `USR-${String(tenant.staffCounter).padStart(5, '0')}`;

        // Reuse the existing person (flag it staff, keep its identity intact) or
        // create a fresh one. Reuse is how "patient first, then staff with the same
        // phone" is supported without a duplicate-phone conflict.
        const person =
          personLink.mode === 'reuse'
            ? await tx.person.update({
                where: { id: personLink.personId },
                data: { isStaff: true },
              })
            : await tx.person.create({
                data: {
                  platformMrn: this.generatePlatformMrn(),
                  firstName: dto.employeeName,
                  lastName: null,
                  dateOfBirth: new Date(dto.dateOfBirth),
                  gender: dto.gender,
                  bloodGroup: dto.bloodGroup ?? null,
                  phone: personLink.phone,
                  email: dto.email,
                  address: (dto.address ??
                    Prisma.JsonNull) as Prisma.InputJsonValue,
                  nationality: dto.nationality ?? 'Indian',
                  fatherName: dto.fatherName ?? null,
                  motherName: dto.motherName ?? null,
                  aadhaarNumber: aadhaarEnc,
                  panNumber: dto.panNumber ?? null,
                  emergencyContactName: dto.emergencyContactName ?? null,
                  emergencyContactNumber: dto.emergencyContactNumber ?? null,
                  ownerTenantId: tenantId,
                  isPatient: false,
                  isStaff: true,
                  isActive: true,
                },
              });

        // Reserve the email on the shared identity when it has none yet, so email
        // stays a global de-dup key across patient + staff for the same person.
        if (personLink.mode === 'reuse' && dto.email) {
          await tx.person.updateMany({
            where: { id: person.id, email: null },
            data: { email: dto.email },
          });
        }

        await this.upsertStaffCredentials(tx, person.id, {
          phone:
            personLink.mode === 'create' ? personLink.phone : dto.mobileNumber,
          email: dto.email,
          username: dto.username,
          passwordHash,
          isTempPassword: false,
          isSystemGeneratedUsername: false,
        });

        const membership = await tx.tenantStaffMembership.create({
          data: {
            tenantId,
            personId: person.id,
            userCode,
            userType: dto.userType,
            authRoleId: primaryRole?.id ?? null,
            status,
          },
        });

        if (prepared.length > 0) {
          for (const a of prepared) {
            await tx.userBranchProfile.create({
              data: {
                tenantId,
                personId: person.id,
                branchId: a.branchId,
                authRoleId: a.authRoleId,
                branchStatus: a.branchStatus,
                defaultModuleId: a.defaultModuleId,
                enabledModules: a.enabledModules,
                isDefault: a.isDefault,
                isActive: true,
                assignedAt: new Date(),
                assignedBy: createdBy,
              },
            });
          }
        } else if (isTenantLevelRole && primaryRole) {
          // Tenant-level role with no branch list: create the tenant-level profile
          // so the auth/JWT path has a profile to land on.
          await tx.userBranchProfile.create({
            data: {
              tenantId,
              personId: person.id,
              branchId: null,
              authRoleId: primaryRole.id,
              isDefault: true,
              isActive: true,
              assignedAt: new Date(),
              assignedBy: createdBy,
            },
          });
        }

        return { person, membership, userCode };
      })
      .catch((e: unknown) =>
        this.rethrowIdentityConflict(e, dto.mobileNumber, dto.email),
      );

    await this.eventEmitter.emitAsync('users.user.created', {
      personId: result.person.id,
      tenantId,
      userCode: result.userCode,
      createdBy,
    });
    return {
      person: result.person,
      membership: {
        ...result.membership,
        roleKey: primaryRole?.key ?? null,
      },
      userCode: result.userCode,
      loginIdentifier: dto.mobileNumber,
    };
  }

  /**
   * Quick staff-add for the Create-Order page's Radiologist/Phlebotomist "+"
   * buttons. Creates a real staff Person with auto-generated login credentials
   * (system username + temp password) and a single UserBranchProfile at the
   * **active branch** (from the JWT — never the body) holding `dto.role` with
   * `enabledModules`. Only the in-flow fields are captured; the rest of the staff
   * profile is completed later by the Branch Admin. The returned `id` is the
   * `personId`, directly usable as an order's `radiologistId` / `phlebotomistId`.
   * @param tenantId tenant scope (from JWT)
   * @param branchId active branch (from JWT profile); required
   * @param dto the quick-add fields
   * @param createdBy actor person id (for the assignment trail)
   * @returns `{ id, name }` of the created staff person
   * @throws ProfileInvalidForBranchException if the role is tenant-level or not
   *   valid for the active branch's type
   * @throws InvalidModuleKeyException if a supplied module key is unknown
   */
  async createQuickStaff(
    tenantId: string,
    branchId: string,
    dto: CreateQuickStaffDto,
    createdBy: string,
  ): Promise<{ id: string; name: string }> {
    // Resolve the role (throws if unknown) and validate it against the branch.
    const role = await this.authRoleService.resolveByKey(tenantId, dto.role);
    const branch = await this.branchService.findById(branchId, tenantId);
    if (
      role.isSystem &&
      !isProfileValidForBranch(role.key as ProfileKey, branch.branchType)
    ) {
      throw new ProfileInvalidForBranchException(role.key, branch.branchType);
    }

    // Resolve enabled modules: caller override, else a per-role default.
    const enabledModules = (dto.modules ?? this.defaultQuickModules(dto.role))
      .map((m) => m.trim())
      .filter((m) => m.length > 0);
    for (const key of enabledModules) {
      if (!isValidModuleKey(key)) {
        throw new InvalidModuleKeyException(key);
      }
    }

    // Reuse an existing identity (e.g. a patient) with the same phone instead of
    // rejecting it; blocks only a duplicate staff membership in THIS tenant.
    const personLink = await this.resolveStaffPersonForCreate(
      tenantId,
      dto.mobileNumber,
      dto.email,
    );

    const [firstName, ...rest] = dto.name.trim().split(/\s+/);
    const lastName = rest.length > 0 ? rest.join(' ') : null;
    const username = await this.usernameService.generate();
    const passwordHash = await this.passwordService.hash(
      this.passwordService.generateTempPassword(),
    );

    const person = await this.prisma
      .withTenant(tenantId, async (tx) => {
        const tenant = await tx.tenant.update({
          where: { id: tenantId },
          data: { staffCounter: { increment: 1 } },
          select: { staffCounter: true },
        });
        const userCode = `USR-${String(tenant.staffCounter).padStart(5, '0')}`;

        // Reuse the existing person (flag it staff, keep its identity) or create one.
        const created =
          personLink.mode === 'reuse'
            ? await tx.person.update({
                where: { id: personLink.personId },
                data: { isStaff: true },
              })
            : await tx.person.create({
                data: {
                  platformMrn: this.generatePlatformMrn(),
                  firstName: firstName ?? dto.name.trim(),
                  lastName,
                  dateOfBirth: new Date('1990-01-01'),
                  gender: Gender.PREFER_NOT_TO_SAY,
                  phone: personLink.phone,
                  email: dto.email ?? null,
                  nationality: 'Indian',
                  ownerTenantId: tenantId,
                  isPatient: false,
                  isStaff: true,
                  isActive: true,
                },
              });

        // Reserve the email on the shared identity when it has none yet (see createUser).
        if (personLink.mode === 'reuse' && dto.email) {
          await tx.person.updateMany({
            where: { id: created.id, email: null },
            data: { email: dto.email },
          });
        }

        await this.upsertStaffCredentials(tx, created.id, {
          phone:
            personLink.mode === 'create'
              ? personLink.phone
              : (dto.mobileNumber ?? null),
          email: dto.email ?? null,
          username,
          passwordHash,
          isTempPassword: true,
          isSystemGeneratedUsername: true,
        });

        await tx.tenantStaffMembership.create({
          data: {
            tenantId,
            personId: created.id,
            userCode,
            userType: UserType.INTERNAL,
            authRoleId: role.id,
            status: StaffStatus.ACTIVE,
          },
        });

        await tx.userBranchProfile.create({
          data: {
            tenantId,
            personId: created.id,
            branchId,
            authRoleId: role.id,
            branchStatus: StaffStatus.ACTIVE,
            enabledModules,
            defaultModuleId: this.defaultQuickLandingModule(
              dto.role,
              enabledModules,
            ),
            isDefault: true,
            isActive: true,
            assignedAt: new Date(),
            assignedBy: createdBy,
          },
        });

        return created;
      })
      .catch((e: unknown) =>
        this.rethrowIdentityConflict(e, dto.mobileNumber, dto.email),
      );

    await this.eventEmitter.emitAsync('users.user.created', {
      personId: person.id,
      tenantId,
      createdBy,
    });

    return {
      id: person.id,
      name: [person.firstName, person.lastName].filter(Boolean).join(' '),
    };
  }

  /**
   * Per-role default `enabledModules` for the quick staff-add flow.
   * @param roleKey the staff role key
   */
  private defaultQuickModules(roleKey: string): string[] {
    switch (roleKey) {
      case 'phlebotomist':
        return ['phlebotomist', 'registration', 'accession'];
      case 'radiologist':
        return ['radiology'];
      default:
        return [];
    }
  }

  /**
   * Pick the landing (default) module for a quick-added staff member, stored on
   * `UserBranchProfile.defaultModuleId`. Prefers the module whose key equals the
   * role key when it is a valid, enabled module (→ `phlebotomist` for a
   * phlebotomist, `radiology` for a radiologist); otherwise falls back to the
   * first enabled module, or `null` when none are enabled.
   * @param roleKey the staff role key
   * @param enabledModules the module keys granted at the branch
   * @returns the default module key, or `null` if none applies
   */
  private defaultQuickLandingModule(
    roleKey: string,
    enabledModules: string[],
  ): string | null {
    if (isValidModuleKey(roleKey) && enabledModules.includes(roleKey)) {
      return roleKey;
    }
    return enabledModules[0] ?? null;
  }

  /**
   * Edit a staff user (v2.0). Updates identity, password, optional primary role
   * and global status. `username`/`email`/`userCode` are immutable (absent from
   * the DTO). The primary `roleKey` is informational — it is **not** propagated to
   * branch assignments (per-branch roles are managed via Assign/Update Branch).
   */
  async updateUser(
    personId: string,
    tenantId: string,
    dto: UpdateUserDto,
    updatedBy: string,
  ): Promise<{
    person: Person;
    membership: TenantStaffMembership & { roleKey: string | null };
  }> {
    const person = await this.findById(personId);
    this.assertCanEdit(person, tenantId, updatedBy);
    const membership = await this.getMembership(tenantId, personId);

    // The primary business admin can never be deactivated — guard the edit-form
    // status path too, not just the dedicated deactivate endpoint.
    if (dto.status === StaffStatus.INACTIVE && membership.isPrimaryAdmin) {
      throw new CannotDeactivatePrimaryAdminException(personId, tenantId);
    }

    if (dto.dateOfBirth !== undefined) {
      this.assertAdult(dto.dateOfBirth);
    }
    if (dto.mobileNumber && dto.mobileNumber !== person.phone) {
      await this.assertPhoneUnique(dto.mobileNumber, personId);
    }
    // Resolve the optional new primary role (throws if unknown).
    const newPrimaryRole =
      dto.roleKey !== undefined
        ? await this.authRoleService.resolveByKey(tenantId, dto.roleKey)
        : null;

    const data: Prisma.PersonUpdateInput = {};
    if (dto.employeeName !== undefined) data.firstName = dto.employeeName;
    if (dto.dateOfBirth !== undefined) {
      data.dateOfBirth = new Date(dto.dateOfBirth);
    }
    if (dto.gender !== undefined) data.gender = dto.gender;
    if (dto.bloodGroup !== undefined) data.bloodGroup = dto.bloodGroup ?? null;
    if (dto.nationality !== undefined) data.nationality = dto.nationality;
    if (dto.fatherName !== undefined) data.fatherName = dto.fatherName ?? null;
    if (dto.motherName !== undefined) data.motherName = dto.motherName ?? null;
    if (dto.aadhaarNumber !== undefined) {
      data.aadhaarNumber = dto.aadhaarNumber
        ? this.encryptionService.encrypt(dto.aadhaarNumber)
        : null;
    }
    if (dto.panNumber !== undefined) data.panNumber = dto.panNumber ?? null;
    if (dto.address !== undefined) {
      data.address = dto.address ?? Prisma.JsonNull;
    }
    if (dto.mobileNumber !== undefined) data.phone = dto.mobileNumber;
    if (dto.emergencyContactName !== undefined) {
      data.emergencyContactName = dto.emergencyContactName ?? null;
    }
    if (dto.emergencyContactNumber !== undefined) {
      data.emergencyContactNumber = dto.emergencyContactNumber ?? null;
    }

    const passwordHash = dto.password
      ? await this.passwordService.hash(dto.password)
      : null;

    const updated = await this.prisma
      .withTenant(tenantId, async (tx) => {
        const updatedPerson = await tx.person.update({
          where: { id: personId },
          data,
        });
        if (passwordHash) {
          await tx.personCredentials.update({
            where: { personId },
            data: { passwordHash, isTempPassword: false },
          });
        }
        const membershipData: Prisma.TenantStaffMembershipUpdateInput = {};
        if (dto.userType !== undefined) membershipData.userType = dto.userType;
        if (dto.status !== undefined) membershipData.status = dto.status;
        // Primary role is informational only — never propagated to branch profiles.
        if (newPrimaryRole) {
          membershipData.authRole = { connect: { id: newPrimaryRole.id } };
        }
        const updatedMembership = await tx.tenantStaffMembership.update({
          where: { id: membership.id },
          data: membershipData,
        });
        return { person: updatedPerson, membership: updatedMembership };
      })
      .catch((e: unknown) =>
        this.rethrowIdentityConflict(e, dto.mobileNumber, null),
      );

    await this.eventEmitter.emitAsync('users.user.updated', {
      personId,
      tenantId,
      updatedBy,
      changes: Object.keys(dto),
    });
    const roleKey = newPrimaryRole?.key ?? membership.authRole?.key ?? null;
    return {
      person: updated.person,
      membership: { ...updated.membership, roleKey },
    };
  }

  /**
   * Store an uploaded profile photo (JPG/JPEG/PNG, ≤ configured max). Writes the
   * file under UPLOAD_DIR and records the path on `Person.photoUrl`.
   * @returns the stored photo path
   */
  async uploadProfilePhoto(
    personId: string,
    tenantId: string,
    file: Express.Multer.File,
    actorId: string,
  ): Promise<{ photoUrl: string }> {
    const person = await this.findById(personId);
    this.assertCanEdit(person, tenantId, actorId);

    const dir = this.config.get<string>('UPLOAD_DIR', './uploads');
    await mkdir(dir, { recursive: true });
    const ext = extname(file.originalname) || '.jpg';
    const fileName = `${personId}-${randomBytes(6).toString('hex')}${ext}`;
    const fullPath = join(dir, fileName);
    await writeFile(fullPath, file.buffer);

    const photoUrl = `${dir.replace(/\\/g, '/')}/${fileName}`.replace(
      /^\.\//,
      '/',
    );
    await this.prisma.person.update({
      where: { id: personId },
      data: { photoUrl },
    });
    return { photoUrl };
  }

  /**
   * List staff users for a tenant (v2.0): paginated, filterable (search, branch,
   * role, module) and sortable on the spec's columns.
   * @param tenantId tenant scope (from the JWT)
   * @param query search, filters, sorting and pagination
   * @param scopeBranchId when set, only users assigned to this branch exist for the
   *   caller: rows, search, filters, `total` and pages are all taken from them
   */
  async listUsers(
    tenantId: string,
    query: ListUsersQueryDto,
    scopeBranchId: string | null = null,
  ): Promise<PaginatedResult<UserListRow>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const memberships = await this.prisma.tenantStaffMembership.findMany({
      where: {
        tenantId,
        deletedAt: null,
        ...(scopeBranchId && {
          personId: {
            in: await this.findBranchPersonIds(tenantId, scopeBranchId),
          },
        }),
      },
      include: { authRole: true },
      orderBy: { createdAt: 'asc' },
    });
    if (memberships.length === 0) {
      return { data: [], total: 0, page, limit };
    }

    const personIds = memberships.map((m) => m.personId);
    const [persons, credentials, profiles] = await Promise.all([
      this.prisma.person.findMany({ where: { id: { in: personIds } } }),
      this.prisma.personCredentials.findMany({
        where: { personId: { in: personIds } },
      }),
      this.prisma.userBranchProfile.findMany({
        where: {
          tenantId,
          personId: { in: personIds },
          isActive: true,
          deletedAt: null,
        },
        include: PROFILE_WITH_ROLE,
      }),
    ]);
    const branchIds = [
      ...new Set(
        profiles.map((p) => p.branchId).filter((b): b is string => !!b),
      ),
    ];
    const branches = await this.prisma.branch.findMany({
      where: { id: { in: branchIds }, tenantId },
    });

    const personMap = new Map(persons.map((p) => [p.id, p]));
    const credMap = new Map(credentials.map((c) => [c.personId, c]));
    const branchNameMap = new Map(branches.map((b) => [b.id, b.name]));
    const profilesByPerson = new Map<string, UserBranchProfileWithRole[]>();
    for (const p of profiles) {
      const list = profilesByPerson.get(p.personId) ?? [];
      list.push(p);
      profilesByPerson.set(p.personId, list);
    }

    let rows: UserListRow[] = memberships.map((m) => {
      const person = personMap.get(m.personId);
      const cred = credMap.get(m.personId);
      const mProfiles = profilesByPerson.get(m.personId) ?? [];
      const branchProfiles = this.profilesInScope(
        mProfiles,
        scopeBranchId,
      ).filter((p) => p.branchId);
      const defaultProfile =
        mProfiles.find((p) => p.isDefault) ?? mProfiles[0] ?? null;
      const defaultBranchName =
        defaultProfile?.branchId != null
          ? (branchNameMap.get(defaultProfile.branchId) ?? null)
          : null;
      // Role now lives per-branch; show the membership's optional primary role
      // (else the default profile's role) as the row's primary role.
      const primary = this.roleView(
        m.authRole ?? defaultProfile?.authRole ?? null,
      );
      return {
        id: m.personId,
        userCode: m.userCode,
        employeeName: person?.firstName ?? '',
        username: cred?.systemUsername ?? null,
        email: person?.email ?? null,
        mobile: person?.phone ?? null,
        role: primary.key,
        roleLabel: primary.label,
        assignedBranches: branchProfiles
          .map((p) => (p.branchId ? branchNameMap.get(p.branchId) : null))
          .filter((n): n is string => !!n),
        branches: this.profilesInScope(mProfiles, scopeBranchId).map((p) => {
          const rv = this.roleView(p.authRole);
          return {
            branchId: p.branchId,
            branchName: p.branchId
              ? (branchNameMap.get(p.branchId) ?? null)
              : null,
            roleKey: rv.key,
            roleLabel: rv.label,
            branchStatus: p.branchStatus,
            isDefault: p.isDefault,
            moduleId: p.defaultModuleId,
            moduleLabel: p.defaultModuleId
              ? moduleLabel(p.defaultModuleId)
              : null,
          };
        }),
        defaultBranch: defaultBranchName,
        defaultModule: defaultProfile?.defaultModuleId
          ? moduleLabel(defaultProfile.defaultModuleId)
          : null,
        status: m.status,
        isPrimaryAdmin: m.isPrimaryAdmin,
      };
    });

    // The filters look at the roles/modules held inside the caller's scope only.
    const scopedProfiles = new Map(
      [...profilesByPerson].map(([personId, list]) => [
        personId,
        this.profilesInScope(list, scopeBranchId),
      ]),
    );
    rows = this.applyUserListFilters(rows, query, scopedProfiles);
    rows = this.sortUserRows(rows, query.sortBy, query.sortOrder);

    const total = rows.length;
    const data = rows.slice((page - 1) * limit, (page - 1) * limit + limit);
    return { data, total, page, limit };
  }

  /**
   * Full detail for one staff user: person identity (Aadhaar masked), the tenant
   * membership, and all active branch assignments with role/branch/module labels.
   * @param tenantId tenant scope (from the JWT)
   * @param personId the staff user
   * @param scopeBranchId when set, only the assignment at this branch is returned
   */
  async getUser(
    tenantId: string,
    personId: string,
    scopeBranchId: string | null = null,
  ): Promise<{
    person: Omit<Person, 'aadhaarNumber'> & { aadhaarMasked: string | null };
    membership: TenantStaffMembership & { roleKey: string | null };
    username: string | null;
    branches: Array<{
      id: string;
      branchId: string | null;
      branchName: string | null;
      roleKey: string;
      roleLabel: string;
      branchStatus: StaffStatus;
      isDefault: boolean;
      moduleId: string | null;
      moduleLabel: string | null;
      enabledModules: string[];
    }>;
  }> {
    const person = await this.findById(personId);
    const membership = await this.getMembership(tenantId, personId);
    const cred = await this.prisma.personCredentials.findUnique({
      where: { personId },
    });
    const profiles = await this.prisma.userBranchProfile.findMany({
      where: {
        tenantId,
        personId,
        isActive: true,
        deletedAt: null,
        ...(scopeBranchId && { branchId: scopeBranchId }),
      },
      include: PROFILE_WITH_ROLE,
    });
    const branchIds = profiles
      .map((p) => p.branchId)
      .filter((b): b is string => !!b);
    const branches = await this.prisma.branch.findMany({
      where: { id: { in: branchIds }, tenantId, deletedAt: null },
    });
    const branchNameMap = new Map(branches.map((b) => [b.id, b.name]));
    // Assignments on a soft-deleted branch grant nothing (permission resolution
    // and profile switching reject the branch) and can't be edited — the branch
    // is gone from every picker — so they're left out of the edit form.
    const liveProfiles = profiles.filter(
      (p) => !p.branchId || branchNameMap.has(p.branchId),
    );

    const { aadhaarNumber, ...rest } = person;
    return {
      person: {
        ...rest,
        aadhaarMasked: this.maskAadhaar(aadhaarNumber),
      },
      membership: this.membershipResponse(membership),
      username: cred?.systemUsername ?? null,
      branches: liveProfiles.map((p) => {
        const rv = this.roleView(p.authRole);
        return {
          id: p.id,
          branchId: p.branchId,
          branchName: p.branchId
            ? (branchNameMap.get(p.branchId) ?? null)
            : null,
          roleKey: rv.key,
          roleLabel: rv.label,
          branchStatus: p.branchStatus,
          isDefault: p.isDefault,
          moduleId: p.defaultModuleId,
          moduleLabel: p.defaultModuleId
            ? moduleLabel(p.defaultModuleId)
            : null,
          enabledModules: p.enabledModules,
        };
      }),
    };
  }

  /**
   * Assign (or update) the user's branch assignments in bulk. Each item carries
   * its own role and optional module access: `{ branchId, role, modules?,
   * defaultModule?, defaultBranch?, status? }`. One role per branch — an
   * existing assignment for a branch is re-roled in place. Enforces a single
   * default branch. With `shouldRevokeUnlisted`, the list is the user's complete
   * branch set and every other branch-level assignment is revoked in the same
   * transaction (see {@link revokeAssignments}).
   */
  async assignBranches(
    tenantId: string,
    personId: string,
    branches: BranchAssignmentItemDto[],
    actorId: string,
    shouldRevokeUnlisted = false,
  ): Promise<void> {
    const membership = await this.getMembership(tenantId, personId);
    const prepared = await this.prepareBranchAssignments(
      tenantId,
      membership.authRole?.key ?? null,
      branches,
    );

    const revokedBranchIds = await this.prisma.withTenant(
      tenantId,
      async (tx) => {
        let revoked: string[] = [];
        if (shouldRevokeUnlisted) {
          const unlisted = await tx.userBranchProfile.findMany({
            where: {
              tenantId,
              personId,
              deletedAt: null,
              branchId: { not: null, notIn: prepared.map((a) => a.branchId) },
            },
            select: { branchId: true },
          });
          revoked = unlisted
            .map((p) => p.branchId)
            .filter((b): b is string => b !== null);
          await this.revokeAssignments(
            tx,
            tenantId,
            personId,
            revoked,
            actorId,
          );
        }
        if (prepared.some((a) => a.isDefault)) {
          await tx.userBranchProfile.updateMany({
            where: { tenantId, personId, isDefault: true },
            data: { isDefault: false },
          });
        }
        for (const a of prepared) {
          // One role per branch: match on (tenant, person, branch), not role.
          const existing = await tx.userBranchProfile.findFirst({
            where: {
              tenantId,
              personId,
              branchId: a.branchId,
              deletedAt: null,
            },
          });
          if (existing) {
            if (
              existing.authRoleId !== a.authRoleId ||
              !this.sameModuleSet(existing.enabledModules, a.enabledModules)
            ) {
              await this.pruneOverridesOutsideModules(
                tx,
                tenantId,
                personId,
                a.branchId,
                a.roleKey,
                a.enabledModules,
              );
            }
            await tx.userBranchProfile.update({
              where: { id: existing.id },
              data: {
                authRoleId: a.authRoleId,
                isActive: true,
                branchStatus: a.branchStatus,
                defaultModuleId: a.defaultModuleId,
                enabledModules: a.enabledModules,
                isDefault: a.isDefault,
                revokedAt: null,
                revokedBy: null,
              },
            });
          } else {
            // Overrides left over from a previously revoked assignment are stale.
            await this.pruneOverridesOutsideModules(
              tx,
              tenantId,
              personId,
              a.branchId,
              a.roleKey,
              a.enabledModules,
            );
            await tx.userBranchProfile.create({
              data: {
                tenantId,
                personId,
                branchId: a.branchId,
                authRoleId: a.authRoleId,
                branchStatus: a.branchStatus,
                defaultModuleId: a.defaultModuleId,
                enabledModules: a.enabledModules,
                isDefault: a.isDefault,
                isActive: true,
                assignedAt: new Date(),
                assignedBy: actorId,
              },
            });
          }
        }
        await tx.person.update({
          where: { id: personId },
          data: { isStaff: true },
        });
        return revoked;
      },
    );
    for (const branchId of revokedBranchIds) {
      await this.eventEmitter.emitAsync('users.branch.assignment.updated', {
        tenantId,
        personId,
        branchId,
        actorId,
      });
    }
  }

  /**
   * List the departments a staff user is currently assigned to (tenant-wide).
   * Reads the dedicated `UserDepartmentAssignment` membership table (distinct from
   * the signatory `DepartmentPersonMapping`).
   * Each row carries the department's `name` so the frontend can render the
   * already-selected departments (as chips) without re-fetching the catalogue.
   * @param tenantId tenant scope (from JWT)
   * @param personId the staff user
   * @returns the assigned departments (id + name + default flag) and which one
   *   (if any) is the default
   * @throws StaffMembershipNotFoundException if the person is not tenant staff
   */
  async getDepartmentAssignments(
    tenantId: string,
    personId: string,
  ): Promise<{
    departments: { id: string; name: string; isDefault: boolean }[];
    defaultDepartmentId: string | null;
  }> {
    await this.getMembership(tenantId, personId);
    const rows = await this.prisma.userDepartmentAssignment.findMany({
      where: {
        tenantId,
        personId,
        deletedAt: null,
        // Skip assignments whose department was soft-deleted — they can't be shown
        // or re-selected, and the next save drops them anyway.
        department: { deletedAt: null },
      },
      select: {
        departmentId: true,
        isDefault: true,
        department: { select: { name: true } },
      },
      orderBy: { department: { name: 'asc' } },
    });
    const defaultRow = rows.find((r) => r.isDefault);
    return {
      departments: rows.map((r) => ({
        id: r.departmentId,
        name: r.department.name,
        isDefault: r.isDefault,
      })),
      defaultDepartmentId: defaultRow?.departmentId ?? null,
    };
  }

  /**
   * Assign (replace) the set of departments a staff user belongs to, tenant-wide.
   * Membership lives in the dedicated `UserDepartmentAssignment` table — separate
   * from the signatory `DepartmentPersonMapping`, so assigning a department never
   * makes a user a report signatory. The write is a **diff**, not a blunt replace:
   * departments already assigned are left in place, newly-selected ones are
   * created, and deselected ones are soft-deleted. At most one department is
   * flagged as the user's default.
   * The actor trail is captured by the controller's `@Audit` decorator (this
   * junction has no `assignedBy` column, unlike `UserBranchProfile`).
   * @param tenantId tenant scope (from JWT, never the body)
   * @param personId the staff user
   * @param dto the full desired department set + optional default
   * @throws StaffMembershipNotFoundException if the person is not tenant staff
   * @throws InvalidDepartmentAssignmentException if a department id is not an
   *   active department of this tenant
   * @throws DefaultDepartmentNotSelectedException if the default is not selected
   */
  async assignDepartments(
    tenantId: string,
    personId: string,
    dto: AssignDepartmentsDto,
  ): Promise<{ departmentIds: string[]; defaultDepartmentId: string | null }> {
    await this.getMembership(tenantId, personId);

    // De-duplicate the desired set.
    const desiredIds = [...new Set(dto.departmentIds)];
    const defaultId = dto.defaultDepartmentId ?? null;
    if (defaultId && !desiredIds.includes(defaultId)) {
      throw new DefaultDepartmentNotSelectedException(defaultId);
    }

    // Validate every id is an active department of this tenant (§4.7 — never
    // trust ids from the body). Done on the base client before the RLS tx.
    if (desiredIds.length > 0) {
      const found = await this.prisma.department.findMany({
        where: {
          id: { in: desiredIds },
          tenantId,
          isActive: true,
          deletedAt: null,
        },
        select: { id: true },
      });
      const foundIds = new Set(found.map((d) => d.id));
      for (const id of desiredIds) {
        if (!foundIds.has(id)) {
          throw new InvalidDepartmentAssignmentException(id);
        }
      }
    }

    await this.prisma.withTenant(tenantId, async (tx) => {
      const existing = await tx.userDepartmentAssignment.findMany({
        where: {
          tenantId,
          personId,
          deletedAt: null,
        },
        select: { id: true, departmentId: true },
      });
      const existingByDept = new Map(
        existing.map((r) => [r.departmentId, r.id]),
      );
      const desiredSet = new Set(desiredIds);

      // Remove: assigned before but no longer selected → soft-delete.
      const toRemove = existing.filter((r) => !desiredSet.has(r.departmentId));
      if (toRemove.length > 0) {
        await tx.userDepartmentAssignment.updateMany({
          where: { id: { in: toRemove.map((r) => r.id) } },
          data: { deletedAt: new Date() },
        });
      }

      // Add: newly-selected departments get a fresh membership row; `isDefault`
      // is set below in a single pass.
      const toAdd = desiredIds.filter((id) => !existingByDept.has(id));
      for (const departmentId of toAdd) {
        await tx.userDepartmentAssignment.create({
          data: {
            tenantId,
            departmentId,
            personId,
            isDefault: false,
          },
        });
      }

      // Single default: clear it on all of this person's rows, then set it on the
      // chosen department (its row now exists after the add pass).
      await tx.userDepartmentAssignment.updateMany({
        where: {
          tenantId,
          personId,
          deletedAt: null,
          isDefault: true,
        },
        data: { isDefault: false },
      });
      if (defaultId) {
        await tx.userDepartmentAssignment.updateMany({
          where: {
            tenantId,
            personId,
            departmentId: defaultId,
            deletedAt: null,
          },
          data: { isDefault: true },
        });
      }
    });

    return { departmentIds: desiredIds, defaultDepartmentId: defaultId };
  }

  /**
   * Patch a single (user + branch) assignment: per-branch role, status, default
   * flag, and module. Validates the role for the branch type and the module is
   * enabled for the branch (and linked to the role template, when it links any).
   */
  async updateBranchAssignment(
    tenantId: string,
    personId: string,
    branchId: string,
    dto: UpdateBranchAssignmentDto,
    actorId: string,
  ): Promise<UserBranchProfile> {
    await this.getMembership(tenantId, personId);
    const existing = await this.prisma.userBranchProfile.findFirst({
      where: { tenantId, personId, branchId, isActive: true, deletedAt: null },
      include: PROFILE_WITH_ROLE,
    });
    if (!existing) {
      throw new ProfileNotFoundException(personId, branchId);
    }

    const branch = await this.branchService.findById(branchId, tenantId);
    // Resolve the new role if one is supplied (throws if unknown); else keep the
    // existing one. Branch-type restriction is lifted (any branch-level role may
    // be assigned to any branch type); tenant-level roles still can't be pinned.
    const newRole = dto.role
      ? await this.authRoleService.resolveByKey(tenantId, dto.role)
      : null;
    if (newRole && this.isTenantLevelRole(newRole)) {
      throw new ProfileInvalidForBranchException(
        newRole.key,
        'none — this is a tenant-level role and cannot be assigned to a branch',
      );
    }
    const targetRoleKey = newRole?.key ?? existing.authRole?.key ?? '';

    // Validate the module access. When `modules` is supplied it replaces the
    // set (validated against the branch type + enablement, and each module must
    // be linked to the role template when the template links any); otherwise the
    // existing set stands. The default module must be one of the effective set.
    if (dto.modules !== undefined && dto.modules.length > 0) {
      await this.assertModulesValidForBranch(tenantId, branch, dto.modules);
      for (const moduleKey of dto.modules) {
        this.assertModuleAssignableToRole(targetRoleKey, moduleKey);
      }
    }
    const effectiveModules = dto.modules ?? existing.enabledModules;
    await this.assertGrantsModuleAccess(
      tenantId,
      branchId,
      targetRoleKey,
      effectiveModules,
    );
    if (dto.defaultModule !== undefined && dto.defaultModule !== null) {
      if (!effectiveModules.includes(dto.defaultModule)) {
        throw new DefaultModuleNotInModulesException(dto.defaultModule);
      }
      this.assertModuleAssignableToRole(targetRoleKey, dto.defaultModule);
    }

    return this.prisma.withTenant(tenantId, async (tx) => {
      if (dto.defaultBranch === true) {
        await tx.userBranchProfile.updateMany({
          where: { tenantId, personId, isDefault: true },
          data: { isDefault: false },
        });
      }
      const data: Prisma.UserBranchProfileUpdateInput = {};
      if (newRole) data.authRole = { connect: { id: newRole.id } };
      if (dto.status !== undefined) data.branchStatus = dto.status;
      if (dto.defaultBranch !== undefined) data.isDefault = dto.defaultBranch;
      if (dto.modules !== undefined) {
        data.enabledModules = { set: dto.modules };
      }
      if (dto.defaultModule !== undefined) {
        data.defaultModuleId = dto.defaultModule ?? null;
      }
      if (
        (newRole && newRole.id !== existing.authRoleId) ||
        (dto.modules !== undefined &&
          !this.sameModuleSet(existing.enabledModules, dto.modules))
      ) {
        await this.pruneOverridesOutsideModules(
          tx,
          tenantId,
          personId,
          branchId,
          targetRoleKey,
          effectiveModules,
        );
      }
      const updated = await tx.userBranchProfile.update({
        where: { id: existing.id },
        data,
      });
      await this.eventEmitter.emitAsync('users.branch.assignment.updated', {
        tenantId,
        personId,
        branchId,
        actorId,
      });
      return updated;
    });
  }

  /**
   * Revoke (remove) a single (user + branch) assignment. Soft-deletes the active
   * `UserBranchProfile` for the (tenant, person, branch): sets `deletedAt`,
   * `isActive = false`, stamps `revokedAt`/`revokedBy`, and drops the user's
   * permission overrides at that branch. Idempotent from the
   * caller's view — throws {@link ProfileNotFoundException} if no active
   * assignment exists for that branch.
   * @param tenantId tenant scope (from the JWT)
   * @param personId the staff user's person id
   * @param branchId the branch whose assignment is being removed
   * @param actorId the acting admin's person id (recorded as the revoker)
   */
  async revokeBranchAssignment(
    tenantId: string,
    personId: string,
    branchId: string,
    actorId: string,
  ): Promise<void> {
    await this.getMembership(tenantId, personId);
    const existing = await this.prisma.userBranchProfile.findFirst({
      where: { tenantId, personId, branchId, isActive: true, deletedAt: null },
    });
    if (!existing) {
      throw new ProfileNotFoundException(personId, branchId);
    }

    await this.prisma.withTenant(tenantId, async (tx) => {
      await this.revokeAssignments(tx, tenantId, personId, [branchId], actorId);
      await this.eventEmitter.emitAsync('users.branch.assignment.updated', {
        tenantId,
        personId,
        branchId,
        actorId,
      });
    });
  }

  /**
   * Revoke (soft-delete) a user's active assignments at the given branches and
   * drop their permission overrides there, so a later re-assignment to the same
   * branch starts clean instead of reviving old grants.
   * @param tx a tenant-scoped transaction client
   */
  private async revokeAssignments(
    tx: Prisma.TransactionClient,
    tenantId: string,
    personId: string,
    branchIds: string[],
    actorId: string,
  ): Promise<void> {
    if (branchIds.length === 0) return;
    const now = new Date();
    await tx.userBranchProfile.updateMany({
      where: {
        tenantId,
        personId,
        branchId: { in: branchIds },
        deletedAt: null,
      },
      data: {
        isActive: false,
        isDefault: false,
        deletedAt: now,
        revokedAt: now,
        revokedBy: actorId,
      },
    });
    await tx.userBranchPermission.deleteMany({
      where: { tenantId, personId, branchId: { in: branchIds } },
    });
  }

  /**
   * Global deactivate: set the tenant-global membership status to INACTIVE,
   * blocking login tenant-wide. Branch statuses and all records are preserved.
   *
   * The tenant's default (primary) business admin can never be deactivated —
   * doing so would lock the business out of its own account.
   *
   * @throws CannotDeactivatePrimaryAdminException if the target is the primary admin
   */
  async deactivateUser(
    tenantId: string,
    personId: string,
    actorId: string,
  ): Promise<TenantStaffMembership> {
    const membership = await this.getMembership(tenantId, personId);
    if (membership.isPrimaryAdmin) {
      throw new CannotDeactivatePrimaryAdminException(personId, tenantId);
    }
    return this.setMembershipStatus(
      tenantId,
      personId,
      StaffStatus.INACTIVE,
      actorId,
    );
  }

  /** Global activate: restore the membership status to ACTIVE. */
  async activateUser(
    tenantId: string,
    personId: string,
    actorId: string,
  ): Promise<TenantStaffMembership> {
    return this.setMembershipStatus(
      tenantId,
      personId,
      StaffStatus.ACTIVE,
      actorId,
    );
  }

  /**
   * The modules a user can actually access at a branch, and the permission keys
   * those modules grant (the effective baseline).
   *
   * The user's explicitly-assigned modules (`UserBranchProfile.enabledModules` —
   * the checkboxes ticked on the "Assigned Branches and Modules" screen) are the
   * source of truth for access. When a profile has **no** modules assigned
   * (legacy rows, or a tenant-level profile like `business_admin` seeded without
   * a module list) we fall back to the role template's default modules so
   * existing behaviour is preserved. This is why a role with an empty
   * role→module config (e.g. `doctor`) still works: access follows the per-user
   * module selection, not the (empty) role baseline.
   *
   * @param roleKey the role held at the branch
   * @param assignedModules `UserBranchProfile.enabledModules` for the profile
   * @returns the effective module-key set and the permission keys they grant
   */
  private resolveEffectiveModules(
    roleKey: string,
    assignedModules: string[],
  ): { moduleKeys: Set<string>; permissions: Set<string> } {
    const moduleKeys = new Set(
      assignedModules.length > 0
        ? assignedModules
        : roleTemplateModules(roleKey),
    );
    // B2B Referring Panel: a curated baseline (only its five navigation keys),
    // NOT the full expansion of its three modules. The module keys still drive
    // module-level access (so the Registration/Finance/Technician tabs show), but
    // the fine-grained permissions are restricted to the five allowed screens so
    // the permission-driven sidebar hides every sibling item. Without this the
    // baseline would grant every permission of the three modules.
    if (roleKey === 'b2b_referring_panel') {
      return { moduleKeys, permissions: new Set(B2B_BASELINE_PERMISSION_KEYS) };
    }
    const permissions = new Set<string>();
    for (const entry of MODULE_PERMISSION_CATALOG) {
      if (moduleKeys.has(entry.moduleKey)) {
        permissions.add(entry.permissionKey);
      }
    }
    return { moduleKeys, permissions };
  }

  /** Whether two module-key lists hold the same set (order-insensitive). */
  private sameModuleSet(a: string[], b: string[]): boolean {
    const setA = new Set(a);
    return setA.size === new Set(b).size && b.every((m) => setA.has(m));
  }

  /**
   * Drop a user's permission overrides at a branch for modules outside the
   * assignment's effective modules. Called when the role or module set changes.
   * Such overrides are already inert (assigned modules gate access — see
   * {@link getMyPermissions}); pruning keeps the table from carrying dead grants
   * that would silently come back if the module were re-assigned later.
   * Miscellaneous items belong to no module, so they are always kept.
   */
  private async pruneOverridesOutsideModules(
    tx: Prisma.TransactionClient,
    tenantId: string,
    personId: string,
    branchId: string,
    roleKey: string,
    enabledModules: string[],
  ): Promise<void> {
    const { moduleKeys } = this.resolveEffectiveModules(
      roleKey,
      enabledModules,
    );
    await tx.userBranchPermission.deleteMany({
      where: {
        tenantId,
        personId,
        branchId,
        moduleKey: { notIn: [...moduleKeys, MISCELLANEOUS_MODULE_KEY] },
      },
    });
  }

  /**
   * Resolve the module-grouped permissions for a (user + branch). The baseline is
   * the set of modules **assigned to the user** at that branch (falling back to
   * the role template when none are assigned — see {@link resolveEffectiveModules}).
   * Only modules that are both enabled for the branch AND assigned to the user
   * are returned (assigned modules are the ceiling — overrides can't add one);
   * effective `allowed` = override ?? the baseline.
   */
  async getBranchPermissions(
    tenantId: string,
    personId: string,
    branchId: string,
  ): Promise<ResolvedBranchPermission[]> {
    await this.getMembership(tenantId, personId);
    await this.branchService.findById(branchId, tenantId);
    const profile = await this.prisma.userBranchProfile.findFirst({
      where: { tenantId, personId, branchId, isActive: true, deletedAt: null },
      include: PROFILE_WITH_ROLE,
    });
    if (!profile) {
      return [];
    }
    const enabledModules = await this.getActiveBranchModuleKeys(
      tenantId,
      branchId,
    );
    if (enabledModules.size === 0) {
      return [];
    }
    const { moduleKeys: assignedModules, permissions: baseline } =
      this.resolveEffectiveModules(
        profile.authRole?.key ?? '',
        profile.enabledModules,
      );
    const overrides = await this.prisma.userBranchPermission.findMany({
      where: { tenantId, personId, branchId, deletedAt: null },
    });
    const overrideMap = new Map(
      overrides.map((o) => [o.permissionKey, o.allowed]),
    );
    // Tier-2: branch-level role overrides for this branch + role. Resolution is
    // user override ?? branch-role override ?? role baseline (§ permission plan).
    const branchRoleOverrides = await this.getBranchRoleOverrides(
      tenantId,
      branchId,
      profile.authRoleId,
    );
    const branchRoleMap = new Map(
      branchRoleOverrides.map((o) => [o.permissionKey, o.allowed]),
    );

    // A dependency's effective value for a derived default (CR-04 "Release provisional report").
    const effectiveOf = (permissionKey: string): boolean =>
      overrideMap.get(permissionKey) ??
      branchRoleMap.get(permissionKey) ??
      baseline.has(permissionKey);

    const modulePermissions = MODULE_PERMISSION_CATALOG.filter(
      (e) =>
        enabledModules.has(e.moduleKey) && assignedModules.has(e.moduleKey),
    ).map((e) => {
      const base = baseline.has(e.permissionKey);
      return {
        moduleKey: e.moduleKey,
        moduleLabel: moduleLabel(e.moduleKey),
        section: e.section,
        sectionLabel: e.sectionLabel,
        permissionKey: e.permissionKey,
        label: e.label,
        baseline: base,
        allowed:
          overrideMap.get(e.permissionKey) ??
          branchRoleMap.get(e.permissionKey) ??
          derivedDefaultAllowed(e.permissionKey, effectiveOf, base) ??
          base,
      };
    });
    // Miscellaneous is not a module, so it is always last and never gated by the
    // branch's or the user's modules.
    return [
      ...modulePermissions,
      ...resolveMiscellaneousPermissions(overrides, branchRoleOverrides),
    ];
  }

  /**
   * Tier-2 permission map for a (branch + role): the branch-level overrides that
   * sit between a user's own overrides and the static role baseline. Returns
   * `permissionKey → allowed`; an absent key means "inherit the baseline".
   */
  private async getBranchRoleOverrideMap(
    tenantId: string,
    branchId: string,
    authRoleId: string | null | undefined,
  ): Promise<Map<string, boolean>> {
    const rows = await this.getBranchRoleOverrides(
      tenantId,
      branchId,
      authRoleId,
    );
    return new Map(rows.map((r) => [r.permissionKey, r.allowed]));
  }

  /** The stored tier-2 override rows for a (branch + role); none without a role. */
  private async getBranchRoleOverrides(
    tenantId: string,
    branchId: string,
    authRoleId: string | null | undefined,
  ): Promise<StoredPermissionOverride[]> {
    if (!authRoleId) return [];
    return this.prisma.branchRolePermission.findMany({
      where: { tenantId, branchId, authRoleId, deletedAt: null },
    });
  }

  /**
   * Resolve the **current user's** effective permissions **at a specific branch**,
   * across the **full** system catalogue (all 14 modules, every action), grouped
   * by module, plus a flat list of granted keys the frontend uses to show/hide
   * features. Every permission is returned with `allowed: true | false` so the
   * frontend can render a complete permission grid.
   *
   * The role is the one the user holds **at that branch** (a branch-level
   * `UserBranchProfile`, else a tenant-level one — `branchId = null`, e.g.
   * `business_admin`/`administrator` — which applies at every branch). Effective
   * `allowed` = `(module enabled for the branch) AND (branch override ?? role
   * baseline)`. The "special" overrides come from `user_branch_permissions` for
   * **this branch only**, so the same user can have different permissions per
   * branch. If the user has no assignment at the branch, every permission is
   * `false` (all-false catalog).
   *
   * The response also carries the **role** driving the permissions at the branch
   * (`{ key, label }`, or `null` when unassigned) and **`branchModules`** — the
   * modules enabled for that branch — so the frontend has the full context in one
   * call.
   *
   * @param tenantId the caller's tenant (from the JWT)
   * @param personId the caller's person id (from the JWT)
   * @param branchId the branch to resolve for (validated against the tenant)
   * @returns the role, the branch's enabled modules, the grouped modules, and a
   *   flat `allowed` key list
   */
  async getMyPermissions(
    tenantId: string,
    personId: string,
    branchId: string,
  ): Promise<MyPermissions> {
    await this.getMembership(tenantId, personId);
    await this.branchService.findById(branchId, tenantId);

    // Modules enabled for the branch (needed for branchModules + the gate), in
    // canonical SYSTEM_MODULES order, independent of the user's role.
    const moduleFilter = await this.getActiveBranchModuleKeys(
      tenantId,
      branchId,
    );
    const branchModules = SYSTEM_MODULES.filter((m) =>
      moduleFilter.has(m.key),
    ).map((m) => ({ moduleKey: m.key, label: m.label }));

    // Role applicable to this branch: prefer a branch-level profile, else a
    // tenant-level one (branchId = null), which applies at every branch.
    const profiles = await this.prisma.userBranchProfile.findMany({
      where: {
        tenantId,
        personId,
        isActive: true,
        deletedAt: null,
        OR: [{ branchId }, { branchId: null }],
      },
      include: PROFILE_WITH_ROLE,
    });
    const activeProfile =
      profiles.find((p) => p.branchId === branchId) ??
      profiles.find((p) => p.branchId === null) ??
      null;
    const roleKey = activeProfile?.authRole?.key ?? null;
    const role: ResolvedRole | null = roleKey
      ? this.roleView(activeProfile?.authRole ?? null)
      : null;

    // Effective access is driven by the modules ASSIGNED to the user at this
    // branch (UserBranchProfile.enabledModules), gated by what the branch itself
    // enables. This is why a role with an empty role→module config (e.g. doctor)
    // still works: the per-user module selection — not the (empty) role baseline
    // — grants access. `user_branch_permissions` then fine-tunes individual keys.
    //
    // No role at this branch → empty baseline + gate, so every permission
    // resolves to false (all-false catalog), while branchModules still reflects
    // the branch's enabled modules.
    let baseline = new Set<string>();
    let overrideMap = new Map<string, boolean>();
    let branchRoleMap = new Map<string, boolean>();
    let permGate = new Set<string>();
    if (roleKey) {
      const effective = this.resolveEffectiveModules(
        roleKey,
        activeProfile?.enabledModules ?? [],
      );
      baseline = effective.permissions;
      const overrides = await this.prisma.userBranchPermission.findMany({
        where: { tenantId, personId, branchId, deletedAt: null },
      });
      overrideMap = new Map(overrides.map((o) => [o.permissionKey, o.allowed]));
      // Tier-2: branch-level role overrides (branch + role) — the layer between
      // the user's own overrides and the role baseline.
      branchRoleMap = await this.getBranchRoleOverrideMap(
        tenantId,
        branchId,
        activeProfile?.authRoleId,
      );
      // Gate = branch-enabled ∩ assigned modules. The modules assigned to the
      // user are a hard ceiling: overrides at either tier only fine-tune keys
      // INSIDE those modules and can never surface a module the user wasn't
      // assigned (a stale allow override would otherwise show it in the nav).
      permGate = new Set(
        [...effective.moduleKeys].filter((k) => moduleFilter.has(k)),
      );
    }

    const grouped = this.groupResolvedPermissions(
      baseline,
      overrideMap,
      branchRoleMap,
      permGate,
    );

    // Enablement-only modules (no fine-grained permission keys of their own —
    // e.g. `inventory_app`) that the user can actually reach: assigned to them
    // AND enabled for the branch. `permGate` already holds exactly that set
    // (assigned modules ∩ branch-enabled). They mint no permission keys, so they
    // never appear in `grouped.modules`; we surface them here as allowed groups
    // with an empty `permissions` list so the frontend's module-visibility gate
    // (branch-enabled ∩ moduleAllowed) treats them identically to a
    // permission-bearing module — no client-side special-casing.
    const enablementOnlyModules: PermissionModuleGroup[] =
      SYSTEM_MODULES.filter(
        (m) => m.hasPermissions === false && permGate.has(m.key),
      ).map((m) => ({
        moduleKey: m.key,
        moduleLabel: m.label,
        moduleAllowed: true,
        permissions: [],
      }));

    return {
      role,
      branchModules,
      defaultModule: activeProfile?.defaultModuleId ?? null,
      modules: [...grouped.modules, ...enablementOnlyModules],
      allowed: grouped.allowed,
    };
  }

  /**
   * The flat set of effective permission keys a user holds at a branch — the
   * same `allowed` list {@link getMyPermissions} returns, as a Set for O(1)
   * membership checks. Used by the business permission guard (@RequirePermission).
   */
  async getEffectivePermissionKeys(
    tenantId: string,
    personId: string,
    branchId: string,
  ): Promise<Set<string>> {
    const { allowed } = await this.getMyPermissions(
      tenantId,
      personId,
      branchId,
    );
    return new Set(allowed);
  }

  /**
   * Resolve the permission catalogue into module groups of **allowed** keys,
   * plus a flat list of those same keys. Effective `allowed` is gated by module
   * enablement: a permission whose module is not in `moduleFilter` (not enabled
   * for the branch / not in the role's modules) is always denied; otherwise
   * `allowed` = override ?? baseline. Only allowed `permissionKey`s appear in the
   * output, so a module with no granted permission is omitted entirely (every
   * emitted group therefore has `moduleAllowed: true`). Catalogue order is
   * preserved.
   */
  private groupResolvedPermissions(
    baseline: Set<string>,
    overrideMap: Map<string, boolean>,
    branchRoleMap: Map<string, boolean>,
    moduleFilter: Set<string>,
  ): GroupedPermissions {
    const groups = new Map<string, PermissionModuleGroup>();
    const allowed: string[] = [];

    // A dependency's effective value for a derived default (CR-04 "Release provisional report"):
    // its own user override ?? branch-role override ?? baseline.
    const effectiveOf = (permissionKey: string): boolean =>
      overrideMap.get(permissionKey) ??
      branchRoleMap.get(permissionKey) ??
      baseline.has(permissionKey);

    for (const entry of MODULE_PERMISSION_CATALOG) {
      const moduleEnabled = moduleFilter.has(entry.moduleKey);
      const base = baseline.has(entry.permissionKey);
      // user override ?? branch-role override ?? derived default ?? role baseline
      const isAllowed = moduleEnabled
        ? (overrideMap.get(entry.permissionKey) ??
          branchRoleMap.get(entry.permissionKey) ??
          derivedDefaultAllowed(entry.permissionKey, effectiveOf, base) ??
          base)
        : false;

      if (!isAllowed) continue; // only allowed keys appear in the output

      let group = groups.get(entry.moduleKey);
      if (!group) {
        group = {
          moduleKey: entry.moduleKey,
          moduleLabel: moduleLabel(entry.moduleKey),
          moduleAllowed: true,
          permissions: [],
        };
        groups.set(entry.moduleKey, group);
      }
      group.permissions.push(entry.permissionKey);
      allowed.push(entry.permissionKey);
    }

    return { modules: [...groups.values()], allowed };
  }

  /**
   * Replace the (user + branch) permission grants. Accepts only modules enabled
   * for the branch AND assigned to the user there (an override outside the
   * assigned modules would have no effect — see {@link getMyPermissions});
   * supports Select-All/Deselect-All (client sends the full set).
   */
  async updateBranchPermissions(
    tenantId: string,
    personId: string,
    dto: UpdateBranchPermissionsDto,
    setBy: string,
  ): Promise<void> {
    await this.getMembership(tenantId, personId);
    await this.branchService.findById(dto.branchId, tenantId);
    const enabledModules = await this.getActiveBranchModuleKeys(
      tenantId,
      dto.branchId,
    );
    const profile = await this.prisma.userBranchProfile.findFirst({
      where: {
        tenantId,
        personId,
        branchId: dto.branchId,
        isActive: true,
        deletedAt: null,
      },
      include: PROFILE_WITH_ROLE,
    });
    const assignedModules = profile
      ? this.resolveEffectiveModules(
          profile.authRole?.key ?? '',
          profile.enabledModules,
        ).moduleKeys
      : new Set<string>();
    const validKeys = new Map(
      MODULE_PERMISSION_CATALOG.map((e) => [e.permissionKey, e.moduleKey]),
    );

    for (const item of dto.items) {
      if (item.moduleKey === MISCELLANEOUS_MODULE_KEY) {
        // Not a module: nothing to enable or assign, but the user must still hold a
        // role at the branch and the key must be one of the six items.
        if (!profile) {
          throw new ModuleNotAssignedToUserException(
            item.moduleKey,
            dto.branchId,
          );
        }
        if (!isMiscellaneousPermissionKey(item.permissionKey)) {
          throw new InvalidModuleKeyException(item.moduleKey);
        }
        continue;
      }
      if (!isValidModuleKey(item.moduleKey)) {
        throw new InvalidModuleKeyException(item.moduleKey);
      }
      if (!enabledModules.has(item.moduleKey)) {
        throw new ModuleNotEnabledForBranchException(
          item.moduleKey,
          dto.branchId,
        );
      }
      if (!assignedModules.has(item.moduleKey)) {
        throw new ModuleNotAssignedToUserException(
          item.moduleKey,
          dto.branchId,
        );
      }
      if (validKeys.get(item.permissionKey) !== item.moduleKey) {
        throw new InvalidModuleKeyException(item.moduleKey);
      }
    }

    await this.prisma.withTenant(tenantId, async (tx) => {
      await tx.userBranchPermission.deleteMany({
        where: { tenantId, personId, branchId: dto.branchId },
      });
      if (dto.items.length > 0) {
        await tx.userBranchPermission.createMany({
          data: dto.items.map((item) => ({
            tenantId,
            personId,
            branchId: dto.branchId,
            moduleKey: item.moduleKey,
            permissionKey: item.permissionKey,
            allowed: item.allowed,
            numberValue: permissionNumberValue(item),
            setBy,
          })),
        });
      }
    });
    this.logger.log(
      `Branch permissions updated for person ${personId} branch ${dto.branchId} by ${setBy}`,
    );
  }

  /**
   * Permissions screen listing: one row per (globally-Active user + branch).
   * Status is always Active in this view (inactive users are excluded).
   * @param tenantId tenant scope (from the JWT)
   * @param scopeBranchId when set, only this branch's rows are returned
   */
  async listProfilePermissions(
    tenantId: string,
    scopeBranchId: string | null = null,
  ): Promise<ProfilePermissionRow[]> {
    const memberships = await this.prisma.tenantStaffMembership.findMany({
      where: { tenantId, deletedAt: null, status: StaffStatus.ACTIVE },
    });
    if (memberships.length === 0) {
      return [];
    }
    const personIds = memberships.map((m) => m.personId);
    const membershipMap = new Map(memberships.map((m) => [m.personId, m]));
    const [credentials, profiles] = await Promise.all([
      this.prisma.personCredentials.findMany({
        where: { personId: { in: personIds } },
      }),
      this.prisma.userBranchProfile.findMany({
        where: {
          tenantId,
          personId: { in: personIds },
          isActive: true,
          deletedAt: null,
          branchId: scopeBranchId ?? { not: null },
        },
        include: PROFILE_WITH_ROLE,
      }),
    ]);
    const credMap = new Map(credentials.map((c) => [c.personId, c]));
    const branchIds = [
      ...new Set(
        profiles.map((p) => p.branchId).filter((b): b is string => !!b),
      ),
    ];
    const branches = await this.prisma.branch.findMany({
      where: { id: { in: branchIds }, tenantId },
    });
    const branchNameMap = new Map(branches.map((b) => [b.id, b.name]));

    return profiles.map((p) => {
      const m = membershipMap.get(p.personId);
      const cred = credMap.get(p.personId);
      const rv = this.roleView(p.authRole);
      return {
        id: p.id,
        userCode: m?.userCode ?? '',
        username: cred?.systemUsername ?? null,
        role: rv.key,
        roleLabel: rv.label,
        branch: p.branchId ? (branchNameMap.get(p.branchId) ?? '') : '',
        status: StaffStatus.ACTIVE,
      };
    });
  }

  // ── SiteAdmin: Registered Users (cross-portal) ──────────────────────────────

  /**
   * List every registered person across the whole portal (SiteAdmin surface,
   * no tenant filtering). `persons` / `person_credentials` are platform-level
   * (no RLS), so this is a normal paginated DB query. `search` matches the
   * person's email or login username (case-insensitive); `status` maps to
   * `Person.isActive`. `userType` is derived from the `isStaff` / `isPatient`
   * flags.
   * @param query pagination + optional `search` / `status`
   * @returns `{ data, total, page, limit }` for the `meta` envelope
   */
  async listRegisteredUsers(
    query: ListRegisteredUsersQueryDto,
  ): Promise<PaginatedResult<RegisteredUserRow>> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where: Prisma.PersonWhereInput = { deletedAt: null };
    if (query.status) {
      where.isActive = query.status === 'active';
    }
    const search = query.search?.trim();
    if (search) {
      // No Person↔PersonCredentials Prisma relation exists, so resolve
      // username matches to person ids first, then OR with the email match.
      const credMatches = await this.prisma.personCredentials.findMany({
        where: {
          systemUsername: { contains: search, mode: 'insensitive' },
          deletedAt: null,
        },
        select: { personId: true },
      });
      where.OR = [
        { email: { contains: search, mode: 'insensitive' } },
        { id: { in: credMatches.map((c) => c.personId) } },
      ];
    }

    // `persons` is platform-level (no tenant_id / RLS), so array-form is safe.
    // eslint-disable-next-line no-restricted-syntax -- platform table, not tenant-scoped
    const [persons, total] = await this.prisma.$transaction([
      this.prisma.person.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.person.count({ where }),
    ]);

    const credentials = await this.prisma.personCredentials.findMany({
      where: { personId: { in: persons.map((p) => p.id) } },
      select: { personId: true, systemUsername: true },
    });
    const usernameMap = new Map(
      credentials.map((c) => [c.personId, c.systemUsername]),
    );

    const data: RegisteredUserRow[] = persons.map((p) => ({
      id: p.id,
      name: [p.firstName, p.lastName].filter(Boolean).join(' '),
      username: usernameMap.get(p.id) ?? null,
      email: p.email,
      userType: p.isStaff ? 'STAFF' : 'PATIENT',
      status: p.isActive ? 'ACTIVE' : 'INACTIVE',
    }));
    return { data, total, page, limit };
  }

  /**
   * Full read-only detail for one registered person (SiteAdmin surface): the
   * person's identity (Aadhaar masked), login identifiers, and all staff
   * memberships across businesses with per-branch roles. Membership/role data
   * lives in RLS-protected tables, so each business is queried under its own
   * `withTenant` context; a pure patient yields an empty `memberships` array.
   * @param personId the person to load
   * @returns the person, login identifiers, and business memberships
   * @throws PersonNotFoundException if the person is missing
   */
  async getRegisteredUser(personId: string): Promise<RegisteredUserDetail> {
    const person = await this.findById(personId);
    const cred = await this.prisma.personCredentials.findUnique({
      where: { personId },
    });

    const tenants = await this.prisma.tenant.findMany({
      where: { deletedAt: null },
      select: { id: true, name: true },
    });

    const memberships: RegisteredUserMembership[] = [];
    for (const tenant of tenants) {
      const scoped = await this.prisma.withTenant(tenant.id, async (tx) => {
        const membership = await tx.tenantStaffMembership.findFirst({
          where: { tenantId: tenant.id, personId, deletedAt: null },
          include: { authRole: true },
        });
        if (!membership) {
          return null;
        }
        const profiles = await tx.userBranchProfile.findMany({
          where: {
            tenantId: tenant.id,
            personId,
            isActive: true,
            deletedAt: null,
          },
          include: PROFILE_WITH_ROLE,
        });
        const branchIds = profiles
          .map((p) => p.branchId)
          .filter((b): b is string => !!b);
        const branches = branchIds.length
          ? await tx.branch.findMany({
              where: { tenantId: tenant.id, id: { in: branchIds } },
            })
          : [];
        return { membership, profiles, branches };
      });
      if (!scoped) {
        continue;
      }

      const branchNameMap = new Map(scoped.branches.map((b) => [b.id, b.name]));
      const defaultProfile =
        scoped.profiles.find((p) => p.isDefault) ?? scoped.profiles[0] ?? null;
      const primary = this.roleView(
        scoped.membership.authRole ?? defaultProfile?.authRole ?? null,
      );

      memberships.push({
        tenantId: tenant.id,
        tenantName: tenant.name,
        userCode: scoped.membership.userCode,
        userType: scoped.membership.userType,
        status: scoped.membership.status,
        roleKey: primary.key || null,
        roleLabel: primary.label || null,
        branches: scoped.profiles.map((p) => {
          const rv = this.roleView(p.authRole);
          return {
            branchId: p.branchId,
            branchName: p.branchId
              ? (branchNameMap.get(p.branchId) ?? null)
              : null,
            roleKey: rv.key,
            roleLabel: rv.label,
            branchStatus: p.branchStatus,
            isDefault: p.isDefault,
            moduleLabel: p.defaultModuleId
              ? moduleLabel(p.defaultModuleId)
              : null,
          };
        }),
      });
    }

    const { aadhaarNumber, ...rest } = person;
    return {
      person: { ...rest, aadhaarMasked: this.maskAadhaar(aadhaarNumber) },
      username: cred?.systemUsername ?? null,
      loginPhone: cred?.phone ?? null,
      loginEmail: cred?.email ?? null,
      userType: person.isStaff ? 'STAFF' : 'PATIENT',
      status: person.isActive ? 'ACTIVE' : 'INACTIVE',
      memberships,
    };
  }

  // ── v2.0 private helpers ─────────────────────────────────────────────────────

  /** Throw UnderageUserException if the DOB is younger than the minimum age. */
  private assertAdult(dob: string): void {
    const d = new Date(dob);
    const now = new Date();
    const threshold = new Date(
      now.getFullYear() - MIN_USER_AGE,
      now.getMonth(),
      now.getDate(),
    );
    if (Number.isNaN(d.getTime()) || d.getTime() > threshold.getTime()) {
      throw new UnderageUserException(MIN_USER_AGE);
    }
  }

  /** Ownership guard: owner tenant, self, or self-registered. */
  private assertCanEdit(
    person: Person,
    tenantId: string,
    actorId: string,
  ): void {
    const isOwner = person.ownerTenantId === tenantId;
    const isSelf = actorId === person.id;
    const isSelfRegistered = person.ownerTenantId === null;
    if (!isOwner && !isSelf && !isSelfRegistered) {
      throw new NotOwnerTenantException(tenantId, person.id);
    }
  }

  /** Fetch the tenant membership for a person (with its role relation) or throw. */
  private async getMembership(
    tenantId: string,
    personId: string,
  ): Promise<MembershipWithRole> {
    const m = await this.prisma.tenantStaffMembership.findFirst({
      where: { tenantId, personId, deletedAt: null },
      include: { authRole: true },
    });
    if (!m) {
      throw new StaffMembershipNotFoundException(personId, tenantId);
    }
    return m;
  }

  /**
   * Reshape a membership for API responses, re-deriving the informational
   * `roleKey` (dropped as a column; now sourced from the role relation) so the
   * response contract is preserved.
   */
  private membershipResponse(
    m: MembershipWithRole,
  ): TenantStaffMembership & { roleKey: string | null } {
    const { authRole, ...rest } = m;
    return { ...rest, roleKey: authRole?.key ?? null };
  }

  /** Set the tenant-global membership status and emit an event. */
  private async setMembershipStatus(
    tenantId: string,
    personId: string,
    status: StaffStatus,
    actorId: string,
  ): Promise<TenantStaffMembership> {
    const membership = await this.getMembership(tenantId, personId);
    const updated = await this.prisma.tenantStaffMembership.update({
      where: { id: membership.id },
      data: { status },
    });
    await this.eventEmitter.emitAsync('users.user.status.changed', {
      tenantId,
      personId,
      status,
      actorId,
    });
    return updated;
  }

  /**
   * Throw UsernameTakenException if the username is already in use by a DIFFERENT
   * person. `excludePersonId` is passed when reusing an existing identity (staff
   * added onto an existing patient/person), so that person's own credential row
   * doesn't count as a conflict.
   */
  private async assertUsernameUnique(
    username: string,
    excludePersonId?: string,
  ): Promise<void> {
    const existing = await this.prisma.personCredentials.findFirst({
      where: {
        systemUsername: username,
        deletedAt: null,
        ...(excludePersonId ? { NOT: { personId: excludePersonId } } : {}),
      },
      select: { id: true },
    });
    if (existing) {
      throw new UsernameTakenException(username);
    }
  }

  /**
   * Map a unique-index violation (P2002) from a staff write to the typed 409 for the phone or
   * email that clashed; any other error is rethrown unchanged. Never returns. Needed because
   * a number can be held by a row the up-front checks do not see (a soft-deleted staff member
   * keeps its number, a login row can hold a number its person row does not), and two
   * requests can race: without this such a clash surfaced as a raw 500.
   * @param e the error thrown by the transaction
   * @param phone the phone the request tried to use
   * @param email the email the request tried to use
   */
  private rethrowIdentityConflict(
    e: unknown,
    phone?: string | null,
    email?: string | null,
  ): never {
    if (
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === 'P2002'
    ) {
      const target = JSON.stringify(e.meta?.target ?? '');
      if (target.includes('phone') && phone) {
        throw new PersonPhoneTakenException(phone);
      }
      if (target.includes('email') && email) {
        throw new PersonEmailTakenException(email);
      }
    }
    throw e;
  }

  /**
   * Throw PersonPhoneTakenException if the phone belongs to a different STAFF-side person.
   * A patient holding the same number is fine: phone is unique per account type.
   */
  private async assertPhoneUnique(
    phone: string,
    excludePersonId: string,
  ): Promise<void> {
    const existing = await this.prisma.person.findFirst({
      where: staffSidePersons({ phone, deletedAt: null }),
      select: { id: true },
    });
    if (existing && existing.id !== excludePersonId) {
      throw new PersonPhoneTakenException(phone);
    }
  }

  /** The module keys enabled (and not soft-deleted) for a branch. */
  private async getActiveBranchModuleKeys(
    tenantId: string,
    branchId: string,
  ): Promise<Set<string>> {
    const rows = await this.prisma.branchModule.findMany({
      where: { tenantId, branchId, isEnabled: true, deletedAt: null },
      select: { moduleKey: true },
    });
    return new Set(rows.map((r) => r.moduleKey));
  }

  /**
   * Validate every module key for a branch assignment: each must be a known
   * system module, offered by the branch's type (`BRANCH_MODULES` — the source
   * behind `GET /modules?branchType`), and enabled at that specific branch
   * (`branch_modules`). Branch types with no matrix entry fall back to the
   * known-key + enablement checks.
   */
  private async assertModulesValidForBranch(
    tenantId: string,
    branch: Branch,
    moduleKeys: string[],
  ): Promise<void> {
    const catalogue = BRANCH_MODULES[branch.branchType] ?? null;
    const enabled = await this.getActiveBranchModuleKeys(tenantId, branch.id);
    for (const key of moduleKeys) {
      if (!isValidModuleKey(key)) {
        throw new InvalidModuleKeyException(key);
      }
      if (catalogue && !catalogue.includes(key)) {
        throw new ModuleNotValidForBranchTypeException(key, branch.branchType);
      }
      if (!enabled.has(key)) {
        throw new ModuleNotEnabledForBranchException(key, branch.id);
      }
    }
  }

  /**
   * An assignment must grant at least one module at the branch: its effective
   * modules (the chosen ones, else the role's default modules) intersected with
   * the modules the branch enables. Without this an assignment can be saved that
   * shows up in the profile switcher but lands on an empty navigation.
   * @throws NoModuleAccessAtBranchException if nothing would be accessible
   */
  private async assertGrantsModuleAccess(
    tenantId: string,
    branchId: string,
    roleKey: string,
    modules: string[],
  ): Promise<void> {
    const { moduleKeys } = this.resolveEffectiveModules(roleKey, modules);
    const enabled = await this.getActiveBranchModuleKeys(tenantId, branchId);
    if (![...moduleKeys].some((key) => enabled.has(key))) {
      throw new NoModuleAccessAtBranchException(branchId, roleKey);
    }
  }

  /**
   * A module may be assigned to a role only if it is in that role's assignable
   * set (`allowedModulesForRole`). Role selection no longer restricts modules —
   * every role is allowed every available module — so this now accepts any valid
   * catalogue module; the real limiter is branch enablement
   * (`assertModulesValidForBranch`, run first). Kept config-driven so re-adding a
   * per-role restriction later needs no service change.
   */
  private assertModuleAssignableToRole(
    roleKey: string,
    moduleKey: string,
  ): void {
    const allowed = allowedModulesForRole(roleKey);
    if (allowed.length > 0 && !allowed.includes(moduleKey)) {
      throw new ModuleNotInRoleTemplateException(moduleKey, roleKey);
    }
  }

  /**
   * Validate + normalise a list of branch assignments. Each item carries its own
   * role (falling back to the membership's optional primary role); the role must be
   * branch-level and valid for the branch type, the branch must belong to the
   * tenant, any module must be enabled (and linked to the role template), and at
   * most one branch may be default (the first is defaulted when none is flagged).
   */
  private async prepareBranchAssignments(
    tenantId: string,
    fallbackRoleKey: string | null,
    items: BranchAssignmentItemDto[],
  ): Promise<PreparedAssignment[]> {
    if (items.length === 0) {
      return [];
    }

    const byBranch = new Map<string, BranchAssignmentItemDto>();
    for (const it of items) {
      byBranch.set(it.branchId, it);
    }
    const unique = [...byBranch.values()];
    const defaultsCount = unique.filter((i) => i.defaultBranch).length;
    if (defaultsCount > 1) {
      throw new MultipleDefaultBranchException();
    }

    const prepared: PreparedAssignment[] = [];
    for (const [idx, it] of unique.entries()) {
      const roleKey = it.role ?? fallbackRoleKey;
      if (!roleKey) {
        throw new ProfileInvalidForBranchException('none', 'unknown');
      }
      // Resolve the role (throws RoleNotFoundException if unknown — replaces the
      // old static registry check, and now accepts tenant custom roles too).
      const role = await this.authRoleService.resolveByKey(tenantId, roleKey);
      if (this.isTenantLevelRole(role)) {
        throw new ProfileInvalidForBranchException(
          roleKey,
          'none — this is a tenant-level role and cannot be assigned to a branch',
        );
      }
      // Branch-type restriction lifted: any branch-level role may be assigned to
      // any branch type. We still verify the branch belongs to the caller's
      // tenant (findById throws if it doesn't) per the never-trust-client-branchId rule.
      const branch = await this.branchService.findById(it.branchId, tenantId);

      // Validate the user's module access for this branch (type + enablement),
      // and that each module is linked to the role template (when it links any).
      const modules = it.modules ?? [];
      if (modules.length > 0) {
        await this.assertModulesValidForBranch(tenantId, branch, modules);
        for (const moduleKey of modules) {
          this.assertModuleAssignableToRole(role.key, moduleKey);
        }
      }
      await this.assertGrantsModuleAccess(
        tenantId,
        it.branchId,
        role.key,
        modules,
      );

      // The default (landing) module must be one of the enabled modules and
      // linked to the role template (when the template links any).
      let moduleId: string | null = null;
      if (it.defaultModule) {
        if (!modules.includes(it.defaultModule)) {
          throw new DefaultModuleNotInModulesException(it.defaultModule);
        }
        this.assertModuleAssignableToRole(role.key, it.defaultModule);
        moduleId = it.defaultModule;
      }

      prepared.push({
        branchId: it.branchId,
        authRoleId: role.id,
        roleKey: role.key,
        isDefault: defaultsCount === 0 ? idx === 0 : !!it.defaultBranch,
        defaultModuleId: moduleId,
        enabledModules: modules,
        branchStatus: it.status ?? StaffStatus.ACTIVE,
      });
    }
    return prepared;
  }

  /** Apply search/branch/role/module filters to the assembled user rows. */
  private applyUserListFilters(
    rows: UserListRow[],
    query: ListUsersQueryDto,
    profilesByPerson: Map<string, UserBranchProfileWithRole[]>,
  ): UserListRow[] {
    let out = rows;
    if (query.search) {
      const q = query.search.toLowerCase();
      out = out.filter(
        (r) =>
          r.employeeName.toLowerCase().includes(q) ||
          (r.username ?? '').toLowerCase().includes(q) ||
          (r.email ?? '').toLowerCase().includes(q) ||
          r.userCode.toLowerCase().includes(q),
      );
    }
    if (query.branchId) {
      const branchId = query.branchId;
      out = out.filter((r) =>
        (profilesByPerson.get(r.id) ?? []).some((p) => p.branchId === branchId),
      );
    }
    if (query.role) {
      const role = query.role;
      // Role is per-branch: match any of the user's branch roles (or the primary).
      out = out.filter(
        (r) =>
          r.role === role ||
          (profilesByPerson.get(r.id) ?? []).some(
            (p) => p.authRole?.key === role,
          ),
      );
    }
    if (query.moduleKey) {
      const mk = query.moduleKey;
      out = out.filter((r) =>
        (profilesByPerson.get(r.id) ?? []).some(
          (p) => p.defaultModuleId === mk,
        ),
      );
    }
    if (query.status) {
      const status = query.status;
      out = out.filter((r) => r.status === status);
    }
    return out;
  }

  /** Sort user rows by the requested column/direction (in memory). */
  private sortUserRows(
    rows: UserListRow[],
    sortBy?: UserSortField,
    sortOrder?: 'asc' | 'desc',
  ): UserListRow[] {
    if (!sortBy) {
      return rows;
    }
    const dir = sortOrder === 'desc' ? -1 : 1;
    const val = (r: UserListRow): string => {
      switch (sortBy) {
        case 'userCode':
          return r.userCode;
        case 'employeeName':
          return r.employeeName;
        case 'email':
          return r.email ?? '';
        case 'mobile':
          return r.mobile ?? '';
        case 'role':
          return r.roleLabel;
        case 'assignedBranches':
          return r.assignedBranches.join(', ');
        case 'defaultBranch':
          return r.defaultBranch ?? '';
        case 'defaultModule':
          return r.defaultModule ?? '';
        case 'status':
          return r.status;
        default:
          return '';
      }
    };
    return [...rows].sort((a, b) => val(a).localeCompare(val(b)) * dir);
  }

  /** Decrypt and mask an Aadhaar value for display (XXXX-XXXX-1234). */
  private maskAadhaar(enc: string | null): string | null {
    if (!enc) {
      return null;
    }
    try {
      const digits = this.encryptionService.decrypt(enc);
      if (digits.length < 4) {
        return 'XXXX-XXXX-XXXX';
      }
      return `XXXX-XXXX-${digits.slice(-4)}`;
    } catch {
      return null;
    }
  }

  /**
   * Decide how a new staff member connects to the shared `Person` identity, keyed
   * on **phone**, among STAFF-side people only.
   *
   * Phone and email are unique per account type (staff / patient), so a patient who holds
   * the same phone or email is NOT looked at here: the staff member gets their own person and
   * login, with the phone, next to the patient's. A patient and a staff member never share
   * one person (they would share one login: the staff password would open the patient
   * portal), so the staff member is never attached to a patient-only person.
   *
   * - A staff-side person already owns this phone (for example staff of another lab) → `reuse`.
   * - ...and that person is already a staff member of THIS tenant → `PersonAlreadyStaffException`.
   * - A DIFFERENT staff-side person already owns the given email → `PersonEmailTakenException`.
   * - No staff-side person for this phone → `create` a fresh one that keeps the phone.
   *
   * @returns `reuse` with the person to extend, or `create` with the phone the new
   *   person (and its login) will hold
   */
  private async resolveStaffPersonForCreate(
    tenantId: string,
    phone?: string | null,
    email?: string | null,
  ): Promise<
    | { mode: 'create'; phone: string | null }
    | { mode: 'reuse'; personId: string }
  > {
    // Match the patient flow: `Person.phone` is stored normalized (canonical
    // 10-digit), so normalize before looking up or the reuse would miss a person
    // entered with a country code / spaces.
    const normalized = normalizePhone(phone);
    const byPhone = normalized
      ? await this.prisma.person.findFirst({
          where: staffSidePersons({ phone: normalized, deletedAt: null }),
          select: { id: true },
        })
      : null;

    if (byPhone) {
      const membership = await this.prisma.tenantStaffMembership.findFirst({
        where: { tenantId, personId: byPhone.id, deletedAt: null },
        select: { id: true },
      });
      if (membership) {
        throw new PersonAlreadyStaffException(byPhone.id, tenantId);
      }
      if (email) {
        const byEmail = await this.prisma.person.findFirst({
          where: staffSidePersons({ email, deletedAt: null }),
          select: { id: true },
        });
        if (byEmail && byEmail.id !== byPhone.id) {
          throw new PersonEmailTakenException(email);
        }
      }
      return { mode: 'reuse', personId: byPhone.id };
    }

    // No staff person for this phone — an email owned by another staff person still conflicts.
    if (email) {
      const byEmail = await this.prisma.person.findFirst({
        where: staffSidePersons({ email, deletedAt: null }),
        select: { id: true },
      });
      if (byEmail) {
        throw new PersonEmailTakenException(email);
      }
    }
    return { mode: 'create', phone: phone ?? null };
  }

  /**
   * Create or update the person's single `PersonCredentials` row for staff login.
   * On REUSE the person already has credentials (it is staff of another lab; a
   * patient-only person is never reused), so we UPDATE in place: the staff password
   * becomes the shared password (one identity → one password), the staff username is
   * set, and existing login phone/email are preserved (filled only when missing). A
   * `PersonCredentials` row is unique per person, so a plain create would otherwise
   * violate that. A new row is always a STAFF login (`accountKind`).
   */
  private async upsertStaffCredentials(
    tx: Prisma.TransactionClient,
    personId: string,
    data: {
      phone: string | null;
      email: string | null;
      username: string;
      passwordHash: string;
      isTempPassword: boolean;
      isSystemGeneratedUsername: boolean;
    },
  ): Promise<void> {
    const existing = await tx.personCredentials.findUnique({
      where: { personId },
      select: { id: true, phone: true, email: true },
    });
    if (existing) {
      await tx.personCredentials.update({
        where: { personId },
        data: {
          passwordHash: data.passwordHash,
          isTempPassword: data.isTempPassword,
          systemUsername: data.username,
          isSystemGeneratedUsername: data.isSystemGeneratedUsername,
          phone: existing.phone ?? data.phone,
          email: existing.email ?? data.email,
        },
      });
      return;
    }
    await tx.personCredentials.create({
      data: {
        personId,
        accountKind: AccountKind.STAFF,
        phone: data.phone,
        email: data.email,
        systemUsername: data.username,
        isSystemGeneratedUsername: data.isSystemGeneratedUsername,
        passwordHash: data.passwordHash,
        isTempPassword: data.isTempPassword,
      },
    });
  }

  /** Generate a globally-unique platform MRN: `KAL-YYYYMMDD-XXXXXXXX`. */
  private generatePlatformMrn(): string {
    const now = new Date();
    const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    return `KAL-${ymd}-${randomBytes(4).toString('hex').toUpperCase()}`;
  }
}
