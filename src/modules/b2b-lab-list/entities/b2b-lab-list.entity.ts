import {
  AgeGroup,
  DayOfWeek,
  ListPriceSource,
  ListPriceType,
  ReferenceGender,
  TatUnit,
} from '@prisma/client';

/** The B2B session scope every Lab List read runs under (all from the JWT). */
export interface B2bLabListContext {
  tenantId: string;
  branchId: string;
  referralPanelId: string;
}

/**
 * One assigned list on the Finance › Lab List tabs. `itemCount` counts the
 * list's orderable rows (active + default) — the same rows the View shows.
 */
export interface B2bLabListSummary {
  id: string;
  name: string;
  isDefault: boolean;
  priceType: ListPriceType;
  copyPriceFrom: ListPriceSource | null;
  copyPercentage: number | null;
  itemCount: number;
}

/** Price columns shared by test and panel rows (user choice: all columns). */
interface B2bLabListPrices {
  priceMsrp: number;
  priceMinimum: number;
  priceMaximum: number;
  priceOriginal: number;
  franchisePrice: number;
  listPrice: number;
  commissionPrice: number | null;
}

/** Turnaround columns shared by test and panel rows. */
interface B2bLabListTat {
  tatMinValue: number | null;
  tatMinUnit: TatUnit | null;
  tatMaxValue: number | null;
  tatMaxUnit: TatUnit | null;
}

/**
 * A read-only test row of an assigned Lab Test List. An explicit projection —
 * never the raw `BranchLabTest` (no clinical `configSnapshot`, no tenant/branch
 * or source ids).
 */
export interface B2bLabTestRow extends B2bLabListPrices, B2bLabListTat {
  id: string;
  testName: string;
  testDisplayName: string | null;
  testCode: string;
  aka: string | null;
  departmentName: string | null;
  categoryName: string | null;
  subCategoryName: string | null;
  sampleSummary: string | null;
  scheduleDays: DayOfWeek[];
}

/** A read-only panel row of an assigned Lab Panel List (explicit projection). */
export interface B2bLabPanelRow extends B2bLabListPrices, B2bLabListTat {
  id: string;
  panelName: string;
  panelCode: string;
  departmentName: string | null;
  categoryName: string | null;
  sampleSummary: string | null;
  applicableAgeGroup: AgeGroup;
  applicableGender: ReferenceGender;
  /** Member test names, in the panel's own order. */
  memberTests: string[];
}
