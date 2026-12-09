/**
 * Panel members in the Technician worklist.
 *
 * A report of a PANEL order line is one report per member test. Its order line is the panel (it has no
 * `BranchLabTest`), so the line's own test name / test filter / department can never describe the member: the
 * member is only known through `LabReport.memberBranchLabTestId`, a plain id (no Prisma relation) that the row's
 * displayed test name and department are looked up from. The worklist therefore judges a panel member by ITS OWN
 * test entry: the name the search matches and the Lab Test filter - the same rule Accession applies to a panel's
 * samples. (The Department filter and who may see the row do NOT go through here: they compare the report's own
 * stamped `LabReport.departmentId`, which is already the member test's own department.)
 *
 * The matching ids are resolved once per request (they need a query) and handed to the pure `buildListWhere`.
 */
export interface MemberEntryMatches {
  /**
   * `BranchLabTest` ids (member entries of existing reports) whose test name contains the worklist search text:
   * a report whose `memberBranchLabTestId` is one of them matches the search.
   */
  search: string[];
  /**
   * `BranchLabTest` ids that are the Lab Test filter's test (the entry itself or any copy of the same master test):
   * a report whose `memberBranchLabTestId` is one of them matches the filter.
   */
  testFilter: string[];
  /**
   * Worklist filters that need a lookup before the list query (resolved in the same step, once per request):
   * `LabTest.id`s that sit in the Category / Sub-category filter. A report matches when its own `labTestId` is
   * one of them (a panel member report carries its member test's id). Absent = no such filter; an empty list =
   * the filter matches no test.
   */
  classificationLabTestIds?: string[];
  /**
   * Ids of the orders whose overall status is the Order Status filter's. A report matches when its order is
   * one of them. Absent = no such filter; an empty list = no order has that status.
   */
  orderStatusOrderIds?: string[];
  /**
   * Order Status, the other way round: when more orders HAVE the status than a query can list (the database
   * allows at most 32,767 values in one list), the candidate orders that do NOT have it. A report matches when
   * its order is not one of them. Only one of `orderStatusOrderIds` / this is ever set.
   */
  orderStatusExcludedOrderIds?: string[];
  /**
   * The External Ref. Center filter's partner, as the names stored on the EXTERNAL transfers (every spelling of
   * the chosen name: case, edge spaces, accent encoding). Absent = no such filter; an empty list = no transfer
   * carries that partner.
   */
  externalPartnerNames?: string[];
}

/** No panel member matches (the usual case, and what a caller that does not resolve members passes). */
export const NO_MEMBER_MATCHES: MemberEntryMatches = {
  search: [],
  testFilter: [],
};
