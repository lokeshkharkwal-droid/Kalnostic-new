import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { PaginatedResult } from '../../common/dto/response.dto';
import { B2B_ROLE_KEY } from '../../common/guards/b2b.constants';
import { JwtPayload } from '../auth/types/jwt-payload.type';
import { ReferralListAssignmentService } from '../referral-list/referral-list-assignment.service';
import { BranchLabTestService } from '../branch-lab-test/branch-lab-test.service';
import { BranchLabPanelService } from '../branch-lab-panel/branch-lab-panel.service';
import { BranchLabTestListRow } from '../branch-lab-test/entities/branch-lab-test.entity';
import { BranchLabPanelListRow } from '../branch-lab-panel/entities/branch-lab-panel.entity';
import { ListB2bLabListItemsQueryDto } from './dto/list-b2b-lab-list-items-query.dto';
import {
  B2bLabListContext,
  B2bLabListSummary,
  B2bLabPanelRow,
  B2bLabTestRow,
} from './entities/b2b-lab-list.entity';
import {
  B2bLabListAccessDeniedException,
  B2bLabListNotFoundException,
} from './exceptions/b2b-lab-list.exceptions';

/** The panel's assigned list ids for the session's branch (either may be null). */
interface AssignedListIds {
  testListId: string | null;
  panelListId: string | null;
}

/** Columns read for a list summary row. */
const LIST_SUMMARY_SELECT = {
  id: true,
  name: true,
  isDefault: true,
  priceType: true,
  copyPriceFrom: true,
  copyPercentage: true,
} as const;

/**
 * Finance › Lab List for B2B Referring Panel users: a read-only view of the Lab
 * Test List and Lab Panel List assigned to the caller's own referral panel in the
 * Referring Panel form (`referral_list_assignments`, type PANEL, per branch).
 *
 * Scope comes only from the JWT (`referral_panel_id` + `active_branch_id`), never
 * from the request, so a panel can never read another panel's lists. Rows are the
 * list's orderable rows (active + each group's default) and are mapped to an
 * explicit projection — the raw branch rows (clinical snapshot, internal ids) are
 * never returned.
 */
@Injectable()
export class B2bLabListService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly listAssignmentService: ReferralListAssignmentService,
    private readonly branchLabTestService: BranchLabTestService,
    private readonly branchLabPanelService: BranchLabPanelService,
  ) {}

  /**
   * Resolve the B2B scope from the JWT.
   * @param tenantId tenant from the JWT
   * @param user the authenticated business user
   * @returns tenant, branch and referral panel of the session
   * @throws B2bLabListAccessDeniedException unless the active profile is
   *   `b2b_referring_panel` with a referral panel and a branch
   */
  resolveContext(tenantId: string, user: JwtPayload): B2bLabListContext {
    const branchId = user.active_branch_id;
    const referralPanelId = user.referral_panel_id;
    if (
      user.active_profile_key !== B2B_ROLE_KEY ||
      !referralPanelId ||
      !branchId
    ) {
      throw new B2bLabListAccessDeniedException({
        personId: user.person_id,
        profileKey: user.active_profile_key,
      });
    }
    return { tenantId, branchId, referralPanelId };
  }

  /**
   * The Lab Test List assigned to the caller's referral panel (0 or 1 entry; an
   * array so the contract holds if a panel ever gets more than one).
   * @param ctx the B2B scope from {@link resolveContext}
   */
  async findTestLists(ctx: B2bLabListContext): Promise<B2bLabListSummary[]> {
    const { testListId } = await this.getAssignedListIds(ctx);
    if (!testListId) {
      return [];
    }
    const list = await this.prisma.branchLabTestList.findFirst({
      where: {
        id: testListId,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        deletedAt: null,
      },
      select: LIST_SUMMARY_SELECT,
    });
    if (!list) {
      return [];
    }
    const itemCount = await this.prisma.branchLabTest.count({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        listId: list.id,
        deletedAt: null,
        isActive: true,
        isDefault: true,
      },
    });
    return [{ ...list, itemCount }];
  }

  /**
   * The Lab Panel List assigned to the caller's referral panel (0 or 1 entry).
   * @param ctx the B2B scope from {@link resolveContext}
   */
  async findPanelLists(ctx: B2bLabListContext): Promise<B2bLabListSummary[]> {
    const { panelListId } = await this.getAssignedListIds(ctx);
    if (!panelListId) {
      return [];
    }
    const list = await this.prisma.branchLabPanelList.findFirst({
      where: {
        id: panelListId,
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        deletedAt: null,
      },
      select: LIST_SUMMARY_SELECT,
    });
    if (!list) {
      return [];
    }
    const itemCount = await this.prisma.branchLabPanel.count({
      where: {
        tenantId: ctx.tenantId,
        branchId: ctx.branchId,
        listId: list.id,
        deletedAt: null,
        isActive: true,
        isDefault: true,
      },
    });
    return [{ ...list, itemCount }];
  }

  /**
   * The tests of the caller's assigned Lab Test List (paginated, searchable).
   * @param ctx the B2B scope from {@link resolveContext}
   * @param listId the list to read — must be the panel's assigned test list
   * @param query pagination + search
   * @throws B2bLabListNotFoundException when `listId` is not the assigned list
   */
  async findListTests(
    ctx: B2bLabListContext,
    listId: string,
    query: ListB2bLabListItemsQueryDto,
  ): Promise<PaginatedResult<B2bLabTestRow>> {
    const { testListId } = await this.getAssignedListIds(ctx);
    await this.assertAssignedList(ctx, 'TEST', testListId, listId);
    const result = await this.branchLabTestService.findAll(
      ctx.tenantId,
      ctx.branchId,
      {
        listId,
        status: 'ACTIVE',
        search: query.search,
        page: query.page,
        limit: query.limit,
      },
      { isDefaultOnly: true },
    );
    return { ...result, data: result.data.map((t) => this.toTestRow(t)) };
  }

  /**
   * The panels of the caller's assigned Lab Panel List (paginated, searchable),
   * each with its member test names.
   * @param ctx the B2B scope from {@link resolveContext}
   * @param listId the list to read — must be the panel's assigned panel list
   * @param query pagination + search
   * @throws B2bLabListNotFoundException when `listId` is not the assigned list
   */
  async findListPanels(
    ctx: B2bLabListContext,
    listId: string,
    query: ListB2bLabListItemsQueryDto,
  ): Promise<PaginatedResult<B2bLabPanelRow>> {
    const { panelListId } = await this.getAssignedListIds(ctx);
    await this.assertAssignedList(ctx, 'PANEL', panelListId, listId);
    const result = await this.branchLabPanelService.findAll(
      ctx.tenantId,
      ctx.branchId,
      {
        listId,
        status: 'ACTIVE',
        search: query.search,
        page: query.page,
        limit: query.limit,
      },
      { isDefaultOnly: true },
    );
    const members = await this.resolveMemberTests(
      ctx,
      result.data.map((p) => p.id),
    );
    return {
      ...result,
      data: result.data.map((p) => this.toPanelRow(p, members.get(p.id) ?? [])),
    };
  }

  /**
   * The referral panel's list assignment for the session's branch. A deleted
   * (or other-tenant) panel resolves to no lists.
   */
  private async getAssignedListIds(
    ctx: B2bLabListContext,
  ): Promise<AssignedListIds> {
    const panel = await this.prisma.referralPanel.findFirst({
      where: {
        id: ctx.referralPanelId,
        tenantId: ctx.tenantId,
        deletedAt: null,
      },
      select: { id: true },
    });
    if (!panel) {
      return { testListId: null, panelListId: null };
    }
    const assignment = await this.listAssignmentService.getAssignment(
      ctx.tenantId,
      ctx.branchId,
      'PANEL',
      panel.id,
    );
    return {
      testListId: assignment?.branchLabTestListId ?? null,
      panelListId: assignment?.branchLabPanelListId ?? null,
    };
  }

  /**
   * Refuse any list other than the panel's assigned (and still live) one.
   * @throws B2bLabListNotFoundException
   */
  private async assertAssignedList(
    ctx: B2bLabListContext,
    kind: 'TEST' | 'PANEL',
    assignedId: string | null,
    listId: string,
  ): Promise<void> {
    if (!assignedId || assignedId !== listId) {
      throw new B2bLabListNotFoundException(listId);
    }
    const where = {
      id: listId,
      tenantId: ctx.tenantId,
      branchId: ctx.branchId,
      deletedAt: null,
    };
    const live =
      kind === 'TEST'
        ? await this.prisma.branchLabTestList.findFirst({
            where,
            select: { id: true },
          })
        : await this.prisma.branchLabPanelList.findFirst({
            where,
            select: { id: true },
          });
    if (!live) {
      throw new B2bLabListNotFoundException(listId);
    }
  }

  /**
   * Member test names per panel, in each panel's own order — two queries for the
   * whole page (never one per panel).
   */
  private async resolveMemberTests(
    ctx: B2bLabListContext,
    panelIds: string[],
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    if (panelIds.length === 0) {
      return result;
    }
    const links = await this.prisma.branchLabPanelTest.findMany({
      where: {
        tenantId: ctx.tenantId,
        branchLabPanelId: { in: panelIds },
        deletedAt: null,
      },
      select: { branchLabPanelId: true, branchLabTestId: true },
      orderBy: [{ branchLabPanelId: 'asc' }, { sortOrder: 'asc' }],
    });
    const testIds = [...new Set(links.map((l) => l.branchLabTestId))];
    const tests = testIds.length
      ? await this.prisma.branchLabTest.findMany({
          where: { id: { in: testIds }, tenantId: ctx.tenantId },
          select: { id: true, testName: true, testDisplayName: true },
        })
      : [];
    const nameById = new Map(
      tests.map((t) => [t.id, t.testDisplayName || t.testName]),
    );
    for (const link of links) {
      const name = nameById.get(link.branchLabTestId);
      if (!name) continue;
      const names = result.get(link.branchLabPanelId) ?? [];
      names.push(name);
      result.set(link.branchLabPanelId, names);
    }
    return result;
  }

  /** Project a branch test row onto the B2B read-only shape. */
  private toTestRow(t: BranchLabTestListRow): B2bLabTestRow {
    return {
      id: t.id,
      testName: t.testName,
      testDisplayName: t.testDisplayName,
      testCode: t.testCode,
      aka: t.aka,
      departmentName: t.departmentName,
      categoryName: t.categoryName,
      subCategoryName: t.subCategoryName,
      sampleSummary: t.sampleSummary,
      scheduleDays: t.scheduleDays,
      priceMsrp: t.priceMsrp,
      priceMinimum: t.priceMinimum,
      priceMaximum: t.priceMaximum,
      priceOriginal: t.priceOriginal,
      franchisePrice: t.franchisePrice,
      listPrice: t.listPrice,
      commissionPrice: t.commissionPrice,
      tatMinValue: t.tatMinValue,
      tatMinUnit: t.tatMinUnit,
      tatMaxValue: t.tatMaxValue,
      tatMaxUnit: t.tatMaxUnit,
    };
  }

  /** Project a branch panel row onto the B2B read-only shape. */
  private toPanelRow(
    p: BranchLabPanelListRow,
    memberTests: string[],
  ): B2bLabPanelRow {
    return {
      id: p.id,
      panelName: p.panelName,
      panelCode: p.panelCode,
      departmentName: p.departmentName,
      categoryName: p.categoryName,
      sampleSummary: p.sampleSummary,
      applicableAgeGroup: p.applicableAgeGroup,
      applicableGender: p.applicableGender,
      priceMsrp: p.priceMsrp,
      priceMinimum: p.priceMinimum,
      priceMaximum: p.priceMaximum,
      priceOriginal: p.priceOriginal,
      franchisePrice: p.franchisePrice,
      listPrice: p.listPrice,
      commissionPrice: p.commissionPrice,
      tatMinValue: p.tatMinValue,
      tatMinUnit: p.tatMinUnit,
      tatMaxValue: p.tatMaxValue,
      tatMaxUnit: p.tatMaxUnit,
      memberTests,
    };
  }
}
