import { Injectable } from '@nestjs/common';
import { BranchStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { InvalidIncidentLookupException } from './exceptions/incident-report.exceptions';

/** A branch option for the incident form. */
export interface IncidentLookupBranch {
  id: string;
  name: string;
}

/** A department option. */
export interface IncidentLookupDepartment {
  id: string;
  name: string;
}

/** A subcategory nested under a category. */
export interface IncidentLookupSubcategory {
  id: string;
  name: string;
}

/** A category with its subcategories. */
export interface IncidentLookupCategory {
  id: string;
  name: string;
  departmentId: string | null;
  subcategories: IncidentLookupSubcategory[];
}

/** A subcategory that hangs directly off a department (no parent category). */
export interface IncidentLookupDeptSubcategory {
  id: string;
  name: string;
  departmentId: string;
}

/** Any subcategory of the tenant, with its (nullable) parent links. Covers all
 *  three types — under-category, under-department and independent — so the form
 *  can surface every sub-category the tenant created. */
export interface IncidentLookupSubcategoryFull {
  id: string;
  name: string;
  categoryId: string | null;
  departmentId: string | null;
}

/** A staff member selectable as reporter / assignee. */
export interface IncidentLookupUser {
  id: string;
  name: string;
  designation?: string;
}

/** The full set of lists the incident form needs, built from the host masters. */
export interface IncidentLookups {
  branches: IncidentLookupBranch[];
  branch: IncidentLookupBranch | null;
  departments: IncidentLookupDepartment[];
  categories: IncidentLookupCategory[];
  departmentSubcategories: IncidentLookupDeptSubcategory[];
  /** Every active sub-category of the tenant (all three types), so the form's
   *  dropdown shows independent sub-categories too, not only those under a
   *  category or department. */
  subcategories: IncidentLookupSubcategoryFull[];
  users: IncidentLookupUser[];
  defaultBranchId: string | null;
  /** True when the caller works in one branch: the form shows it but locks it. */
  branchLocked: boolean;
}

/** The names resolved for the ids a form sent (used when creating / editing). */
export interface IncidentPicked {
  branch: IncidentLookupBranch | null;
  department: IncidentLookupDepartment | null;
  category: IncidentLookupCategory | null;
  subcategory: IncidentLookupSubcategory | null;
}

/**
 * Builds the incident form's lists from the tenant's own masters — branches,
 * departments, categories (+ their subcategories), department-level
 * subcategories, and active staff — exactly like the reference module's "local"
 * masters source, but reading the host's catalogue tables directly. Every query
 * is tenant-scoped (CLAUDE.md §4.7).
 */
@Injectable()
export class IncidentLookupsService {
  constructor(private readonly prisma: PrismaService) {}

  async build(
    tenantId: string,
    activeBranchId: string | null,
    requestedBranchId?: string,
  ): Promise<IncidentLookups> {
    const [branchRows, departmentRows, categoryRows, subcatRows, users] =
      await Promise.all([
        this.prisma.branch.findMany({
          where: { tenantId, deletedAt: null, status: BranchStatus.ACTIVE },
          select: { id: true, name: true },
          orderBy: { name: 'asc' },
        }),
        this.prisma.department.findMany({
          where: { tenantId, deletedAt: null, isActive: true },
          select: { id: true, name: true },
          orderBy: { name: 'asc' },
        }),
        this.prisma.category.findMany({
          where: { tenantId, deletedAt: null, isActive: true },
          select: { id: true, name: true, departmentId: true },
          orderBy: { name: 'asc' },
        }),
        // ALL active sub-categories of the tenant, regardless of type
        // (UNDER_CATEGORY / UNDER_DEPARTMENT / INDEPENDENT). The three views the
        // form needs are derived from this single list below, so independent
        // sub-categories (no parent) are no longer dropped.
        this.prisma.subCategory.findMany({
          where: { tenantId, deletedAt: null, isActive: true },
          select: {
            id: true,
            name: true,
            categoryId: true,
            departmentId: true,
          },
          orderBy: { name: 'asc' },
        }),
        this.listStaff(tenantId),
      ]);

    const branches: IncidentLookupBranch[] = branchRows;
    const subcategories: IncidentLookupSubcategoryFull[] = subcatRows.map(
      (s) => ({
        id: s.id,
        name: s.name,
        categoryId: s.categoryId,
        departmentId: s.departmentId,
      }),
    );
    const categories: IncidentLookupCategory[] = categoryRows.map((c) => ({
      id: c.id,
      name: c.name,
      departmentId: c.departmentId,
      subcategories: subcategories
        .filter((s) => s.categoryId === c.id)
        .map((s) => ({ id: s.id, name: s.name })),
    }));
    const departmentSubcategories: IncidentLookupDeptSubcategory[] =
      subcategories
        .filter(
          (s): s is IncidentLookupSubcategoryFull & { departmentId: string } =>
            Boolean(s.departmentId) && !s.categoryId,
        )
        .map((s) => ({ id: s.id, name: s.name, departmentId: s.departmentId }));

    const chosenId =
      requestedBranchId && branches.some((b) => b.id === requestedBranchId)
        ? requestedBranchId
        : activeBranchId && branches.some((b) => b.id === activeBranchId)
          ? activeBranchId
          : (branches[0]?.id ?? null);
    const branch = branches.find((b) => b.id === chosenId) ?? null;

    return {
      branches,
      branch,
      departments: departmentRows,
      categories,
      departmentSubcategories,
      subcategories,
      users,
      defaultBranchId: chosenId,
      // A branch-scoped caller (JWT carries an active branch) is locked to it;
      // tenant-level callers (e.g. business admin) may pick any branch.
      branchLocked: Boolean(activeBranchId),
    };
  }

  /** Active staff of the tenant, as `{ id: personId, name, designation }`. */
  private async listStaff(tenantId: string): Promise<IncidentLookupUser[]> {
    const memberships = await this.prisma.tenantStaffMembership.findMany({
      where: { tenantId, status: 'ACTIVE', deletedAt: null },
      select: { personId: true },
    });
    const personIds = memberships.map((m) => m.personId);
    if (personIds.length === 0) return [];
    const persons = await this.prisma.person.findMany({
      where: { id: { in: personIds }, deletedAt: null },
      select: { id: true, firstName: true, lastName: true, designation: true },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    });
    return persons.map((p) => ({
      id: p.id,
      name: `${p.firstName}${p.lastName ? ` ${p.lastName}` : ''}`.trim(),
      designation: p.designation ?? undefined,
    }));
  }

  /** Resolve names for the ids a form sent, validating each against the lists. */
  pickFrom(
    lists: IncidentLookups,
    ids: {
      branchId?: string | null;
      departmentId?: string | null;
      categoryId?: string | null;
      subcategoryId?: string | null;
    },
  ): IncidentPicked {
    const branch = ids.branchId
      ? (lists.branches.find((b) => b.id === ids.branchId) ??
        fail('branchId', "Not in this tenant's branches"))
      : lists.branch;
    const department = ids.departmentId
      ? (lists.departments.find((d) => d.id === ids.departmentId) ??
        fail('departmentId'))
      : null;
    const category = ids.categoryId
      ? (lists.categories.find((c) => c.id === ids.categoryId) ??
        fail('categoryId'))
      : null;
    // Validate the chosen sub-category against the tenant's FULL sub-category
    // list (all types), so an independent sub-category — or one under a
    // department rather than the chosen category — is accepted, not rejected.
    const subcatMatch = ids.subcategoryId
      ? (lists.subcategories.find((s) => s.id === ids.subcategoryId) ??
        fail('subcategoryId'))
      : null;
    const subcategory: IncidentLookupSubcategory | null = subcatMatch
      ? { id: subcatMatch.id, name: subcatMatch.name }
      : null;
    return { branch: branch ?? null, department, category, subcategory };
  }

  /** Resolve a person (reporter / assignee / reassign target) from the staff list. */
  personFrom(
    lists: IncidentLookups,
    ref: string,
    field: string,
  ): IncidentLookupUser {
    const person = lists.users.find((u) => u.id === ref);
    if (!person) {
      throw new InvalidIncidentLookupException(
        field,
        'Choose a person from the list',
      );
    }
    return person;
  }
}

/** Throw a lookup error for a field; typed `never` so callers can use `?? fail(..)`. */
function fail(field: string, message?: string): never {
  throw new InvalidIncidentLookupException(field, message);
}
