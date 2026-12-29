import { Injectable } from '@nestjs/common';
import {
  AuditAction,
  AuditModule,
  LabMetaCodeType,
  Prisma,
  SampleMasterEntry,
  SampleMasterKind,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import {
  SampleMasterDuplicateException,
  SampleMasterInUseException,
  SampleMasterMergeInvalidException,
  SampleMasterNameInvalidException,
  SampleMasterNotFoundException,
  SampleValueNotAvailableException,
  kindLabel,
} from './exceptions/sample-master.exceptions';
import {
  CreateSampleMasterDto,
  UpdateSampleMasterDto,
} from './dto/sample-master.dto';
import { sampleKey, sampleKeySql, tidySampleName } from './sample-key.util';

/** Who makes a change (from the JWT), for the audit row. */
export interface SampleMasterActor {
  personId: string;
  branchId: string | null;
  roleKey: string | null;
  roleLabel: string | null;
  ipAddress: string | null;
}

/** One row of the settings list. */
export interface SampleMasterListItem {
  id: string;
  kind: SampleMasterKind;
  name: string;
  isActive: boolean;
  /** Lab tests that use it (each Master Data copy counts: tenant and branches). */
  labTests: number;
  /** Samples of orders that carry it. */
  orderSamples: number;
  updatedAt: Date;
}

/** What stops (or does not stop) a delete. */
export interface SampleMasterUsage {
  id: string;
  name: string;
  canDelete: boolean;
  /** Why it cannot be deleted; null when it can. */
  message: string | null;
  labTests: { count: number; examples: string[] };
  unpublishedReports: { count: number; examples: string[] };
  orderSamples: number;
}

export interface SampleMasterOption {
  id: string;
  name: string;
}

/** The part of a lab test's sample row this service fills in. */
export interface SampleValues {
  sampleName?: string | null;
  sampleType?: string | null;
}
export interface ResolvedSampleValues {
  sampleNameId: string | null;
  sampleTypeId: string | null;
  sampleName: string | null;
  sampleType: string | null;
}

/**
 * How a value that cannot be chosen in the form is treated when a lab test is written:
 *  - `STRICT`: a person typed or picked it, so it must be on the list and enabled (or already be on that test);
 *  - `ADD_MISSING`: a system copy (Site Admin template, legacy import), so a missing name is added to the list.
 */
export type SampleValuePolicy = 'STRICT' | 'ADD_MISSING';

/** Entries by kind, then key. */
type EntryRow = Pick<
  SampleMasterEntry,
  'id' | 'kind' | 'name' | 'normalizedKey' | 'isActive'
>;
export type SampleMasterIndex = ReadonlyMap<string, EntryRow>;
const indexKey = (kind: SampleMasterKind, key: string) => `${kind}\u0000${key}`;

/** The columns of each table that hold a kind. Fixed identifiers, never user input. */
const COLUMNS = {
  [SampleMasterKind.SAMPLE_NAME]: {
    id: Prisma.raw('sample_name_id'),
    text: Prisma.raw('sample_name'),
    jsonId: 'sampleNameId',
    jsonText: 'sampleName',
  },
  [SampleMasterKind.SAMPLE_TYPE]: {
    id: Prisma.raw('sample_type_id'),
    text: Prisma.raw('sample_type'),
    jsonId: 'sampleTypeId',
    jsonText: 'sampleType',
  },
} as const;

/** `lab_meta_codes.code_type` of the platform's standard Sample Names / Types. */
const STANDARD_CODE_TYPE = 'STANDARD';
/** How many examples a message names. */
const EXAMPLES = 5;
/** A rename or merge can touch every lab test of a tenant. */
const LONG_WRITE = { maxWait: 5000, timeout: 60000 } as const;

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;
const listed = (examples: string[], total: number) =>
  examples.length === 0
    ? ''
    : ` (${examples.join(', ')}${total > examples.length ? ', …' : ''})`;

/**
 * Sample Names and Sample Types of a tenant: the ONE list behind the Add / Edit Test dropdowns, managed in Business Admin ›
 * Business Settings › Accession Settings and shared by every branch.
 *
 * A lab test's sample row and an order's sample row point at the entry they use (`sample_name_id` / `sample_type_id`) and also
 * keep its text. On a lab test the text follows a rename; on an order it never changes (it is what was printed on the tube).
 * A row written before the ids existed is still recognised by its text, compared with `sampleKey()`.
 */
@Injectable()
export class SampleMasterService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  // ── Reads ──────────────────────────────────────────────────────────────────

  /** Every entry of one list, enabled and disabled, alphabetical, with how much uses it. */
  async list(
    tenantId: string,
    kind: SampleMasterKind,
  ): Promise<SampleMasterListItem[]> {
    const col = COLUMNS[kind];
    return this.prisma.withTenant(tenantId, async (tx) => {
      const entries = await tx.sampleMasterEntry.findMany({
        where: { tenantId, kind, deletedAt: null },
      });
      const byTest = await tx.$queryRaw<{ id: string; n: number }[]>`
        SELECT s.${col.id} AS id, count(DISTINCT s.lab_test_id)::int AS n
        FROM lab_test_samples s
        JOIN lab_test t ON t.id = s.lab_test_id AND t.deleted_at IS NULL
        WHERE s.tenant_id = ${tenantId} AND s.deleted_at IS NULL AND s.${col.id} IS NOT NULL
        GROUP BY 1`;
      const byOrder = await tx.$queryRaw<{ id: string; n: number }[]>`
        SELECT o.${col.id} AS id, count(*)::int AS n
        FROM order_samples o
        WHERE o.tenant_id = ${tenantId} AND o.deleted_at IS NULL AND o.${col.id} IS NOT NULL
        GROUP BY 1`;
      const tests = new Map(byTest.map((r) => [r.id, r.n]));
      const orders = new Map(byOrder.map((r) => [r.id, r.n]));
      return entries
        .map((e) => ({
          id: e.id,
          kind: e.kind,
          name: e.name,
          isActive: e.isActive,
          labTests: tests.get(e.id) ?? 0,
          orderSamples: orders.get(e.id) ?? 0,
          updatedAt: e.updatedAt,
        }))
        .sort((a, b) =>
          a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
        );
    });
  }

  /** The enabled entries of both lists: what the Add / Edit Test dropdowns offer. */
  async options(tenantId: string): Promise<{
    sampleNames: SampleMasterOption[];
    sampleTypes: SampleMasterOption[];
  }> {
    const rows = await this.prisma.sampleMasterEntry.findMany({
      where: { tenantId, deletedAt: null, isActive: true },
      select: { id: true, kind: true, name: true },
    });
    const of = (kind: SampleMasterKind) =>
      rows
        .filter((r) => r.kind === kind)
        .map(({ id, name }) => ({ id, name }))
        .sort((a, b) =>
          a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
        );
    return {
      sampleNames: of(SampleMasterKind.SAMPLE_NAME),
      sampleTypes: of(SampleMasterKind.SAMPLE_TYPE),
    };
  }

  /** What uses an entry, and whether it can be deleted now. */
  async usage(tenantId: string, id: string): Promise<SampleMasterUsage> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const entry = await tx.sampleMasterEntry.findFirst({
        where: { id, tenantId, deletedAt: null },
      });
      if (!entry) throw new SampleMasterNotFoundException(id);
      return this.usageInTx(tx, entry);
    });
  }

  // ── Changes ────────────────────────────────────────────────────────────────

  /**
   * Add an entry (enabled).
   * @throws SampleMasterDuplicateException when the tenant already has it, whatever the capitals, spaces or punctuation
   */
  async create(
    tenantId: string,
    dto: CreateSampleMasterDto,
    actor: SampleMasterActor,
  ): Promise<SampleMasterEntry> {
    const name = tidySampleName(dto.name);
    const normalizedKey = this.keyOrThrow(dto.kind, name);
    return this.guardDuplicate(tenantId, dto.kind, name, () =>
      this.prisma.withTenant(tenantId, async (tx) => {
        const created = await tx.sampleMasterEntry.create({
          data: {
            tenantId,
            kind: dto.kind,
            name,
            normalizedKey,
            createdBy: actor.personId,
            updatedBy: actor.personId,
          },
        });
        await this.audit(
          tx,
          tenantId,
          actor,
          AuditAction.CREATE,
          created.id,
          `Added ${kindLabel(dto.kind)} "${name}"`,
        );
        return created;
      }),
    );
  }

  /**
   * Rename and / or enable / disable an entry. A rename is the same sample under a new name: every lab test (all branches, and
   * the Lab Test List copies) shows the new text at once, tubes already collected stay valid, and old orders keep the text they
   * were printed with.
   * @throws SampleMasterNotFoundException / SampleMasterDuplicateException
   */
  async update(
    tenantId: string,
    id: string,
    dto: UpdateSampleMasterDto,
    actor: SampleMasterActor,
  ): Promise<SampleMasterEntry> {
    const typed = dto.name === undefined ? undefined : tidySampleName(dto.name);
    const known = await this.prisma.sampleMasterEntry.findFirst({
      where: { id, tenantId, deletedAt: null },
      select: { kind: true },
    });
    if (!known) throw new SampleMasterNotFoundException(id);
    return this.guardDuplicate(tenantId, known.kind, typed ?? '', () =>
      this.prisma.withTenant(
        tenantId,
        async (tx) => {
          const [entry] = await this.lockEntries(tx, tenantId, [id]);
          if (!entry) throw new SampleMasterNotFoundException(id);
          const name = typed ?? entry.name;
          const isActive = dto.isActive ?? entry.isActive;
          const renamed = name !== entry.name;
          if (!renamed && isActive === entry.isActive) {
            return tx.sampleMasterEntry.findUniqueOrThrow({ where: { id } });
          }
          const updated = await tx.sampleMasterEntry.update({
            where: { id },
            data: {
              name,
              normalizedKey: this.keyOrThrow(entry.kind, name),
              isActive,
              updatedBy: actor.personId,
            },
          });
          if (renamed) await this.moveLabTests(tx, tenantId, entry, updated);
          const label = kindLabel(entry.kind);
          const changes = [
            renamed ? `Renamed ${label} "${entry.name}" to "${name}"` : null,
            isActive !== entry.isActive
              ? `${isActive ? 'Enabled' : 'Disabled'} ${label} "${name}"`
              : null,
          ].filter(Boolean);
          await this.audit(
            tx,
            tenantId,
            actor,
            AuditAction.UPDATE,
            id,
            changes.join('; '),
          );
          return updated;
        },
        LONG_WRITE,
      ),
    );
  }

  /**
   * Delete an entry for good (a soft delete: orders keep pointing at it, and the name can be added again later).
   * @throws SampleMasterInUseException when a lab test uses it, or a report of an order that carries it is not published
   */
  async remove(
    tenantId: string,
    id: string,
    actor: SampleMasterActor,
  ): Promise<{ id: string; name: string }> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      // Locked first: a lab test being saved with this entry holds a share lock on it (`resolveSamplesInTx`), so either that
      // save commits first and is counted below, or it waits and then finds the entry gone.
      const [entry] = await this.lockEntries(tx, tenantId, [id]);
      if (!entry) throw new SampleMasterNotFoundException(id);
      const usage = await this.usageInTx(tx, { ...entry, tenantId });
      if (!usage.canDelete)
        throw new SampleMasterInUseException(id, usage.message!);
      await tx.sampleMasterEntry.update({
        where: { id },
        data: { deletedAt: new Date(), updatedBy: actor.personId },
      });
      await this.audit(
        tx,
        tenantId,
        actor,
        AuditAction.DELETE,
        id,
        `Deleted ${kindLabel(entry.kind)} "${entry.name}"`,
      );
      return { id, name: entry.name };
    });
  }

  /**
   * Merge a duplicate into the entry that stays: its lab tests take the other entry, its order samples point at it (their
   * printed text is unchanged, and tubes already collected stay valid), and the duplicate is removed from the list.
   * @throws SampleMasterMergeInvalidException when the target is not another enabled entry of the same list
   */
  async merge(
    tenantId: string,
    id: string,
    targetId: string,
    actor: SampleMasterActor,
  ): Promise<{ name: string; targetName: string; labTests: number }> {
    if (id === targetId) {
      throw new SampleMasterMergeInvalidException(
        'Choose a different entry to merge into.',
      );
    }
    return this.prisma.withTenant(
      tenantId,
      async (tx) => {
        const locked = await this.lockEntries(tx, tenantId, [id, targetId]);
        const source = locked.find((e) => e.id === id);
        const target = locked.find((e) => e.id === targetId);
        if (!source) throw new SampleMasterNotFoundException(id);
        if (!target) throw new SampleMasterNotFoundException(targetId);
        const label = kindLabel(source.kind);
        if (source.kind !== target.kind) {
          throw new SampleMasterMergeInvalidException(
            'A Sample Name can only be merged into a Sample Name, and a Sample Type into a Sample Type.',
          );
        }
        if (!target.isActive) {
          throw new SampleMasterMergeInvalidException(
            `${label} "${target.name}" is disabled. Enable it first, or merge into another one.`,
          );
        }
        const labTests = await this.moveLabTests(tx, tenantId, source, target);
        const col = COLUMNS[source.kind];
        await tx.$executeRaw`
          UPDATE order_samples SET ${col.id} = ${target.id}
          WHERE tenant_id = ${tenantId} AND ${this.usesEntry(source, Prisma.raw('order_samples'))}`;
        await tx.sampleMasterEntry.update({
          where: { id },
          data: { deletedAt: new Date(), updatedBy: actor.personId },
        });
        await this.audit(
          tx,
          tenantId,
          actor,
          AuditAction.UPDATE,
          target.id,
          `Merged ${label} "${source.name}" into "${target.name}"`,
          { mergedId: source.id, targetId: target.id, labTests },
        );
        return { name: source.name, targetName: target.name, labTests };
      },
      LONG_WRITE,
    );
  }

  // ── For lab test writes ────────────────────────────────────────────────────

  /**
   * Give each sample of a lab test its entry ids and the saved spelling of its Sample Name and Type. The entries are share-locked
   * until the transaction ends, so none of them can be deleted, renamed or disabled while the test is being saved.
   * @param current the test's samples before this save: a value it already has may stay although it was disabled since
   * @throws SampleValueNotAvailableException (STRICT) when a value is not on the list, or is disabled
   */
  async resolveSamplesInTx<T extends SampleValues>(
    tx: Prisma.TransactionClient,
    tenantId: string,
    samples: readonly T[],
    policy: SampleValuePolicy,
    current: readonly SampleValues[] = [],
  ): Promise<(T & ResolvedSampleValues)[]> {
    const values = samples.flatMap((s) => [
      { kind: SampleMasterKind.SAMPLE_NAME, value: s.sampleName },
      { kind: SampleMasterKind.SAMPLE_TYPE, value: s.sampleType },
    ]);
    const keys = [
      ...new Set(values.map((v) => sampleKey(v.value)).filter(Boolean)),
    ];
    let index = await this.lockIndex(tx, tenantId, keys);
    if (policy === 'ADD_MISSING') {
      const missing = values.filter(
        ({ kind, value }) =>
          sampleKey(value) && !index.has(indexKey(kind, sampleKey(value))),
      );
      if (missing.length > 0) {
        await tx.sampleMasterEntry.createMany({
          data: missing.map(({ kind, value }) => ({
            tenantId,
            kind,
            name: tidySampleName(value!),
            normalizedKey: sampleKey(value),
          })),
          skipDuplicates: true, // the same value twice, or added by someone else a moment ago
        });
        index = await this.lockIndex(tx, tenantId, keys);
      }
    }
    const already = new Set(
      current.flatMap((s) => [
        indexKey(SampleMasterKind.SAMPLE_NAME, sampleKey(s.sampleName)),
        indexKey(SampleMasterKind.SAMPLE_TYPE, sampleKey(s.sampleType)),
      ]),
    );
    const resolve = (
      kind: SampleMasterKind,
      value: string | null | undefined,
    ): { id: string | null; name: string | null } => {
      if (!value?.trim()) return { id: null, name: null };
      const key = indexKey(kind, sampleKey(value));
      const entry = index.get(key);
      if (
        entry &&
        (entry.isActive || policy === 'ADD_MISSING' || already.has(key))
      )
        return { id: entry.id, name: entry.name };
      // A value with no letter or digit ("-") cannot be an entry; one the test already had stays as it was.
      if (
        !entry &&
        (policy === 'ADD_MISSING' || already.has(key)) &&
        !sampleKey(value)
      )
        return { id: null, name: value };
      throw new SampleValueNotAvailableException(
        kind,
        entry?.name ?? value.trim(),
        !!entry,
      );
    };
    return samples.map((s) => {
      const name = resolve(SampleMasterKind.SAMPLE_NAME, s.sampleName);
      const type = resolve(SampleMasterKind.SAMPLE_TYPE, s.sampleType);
      return {
        ...s,
        sampleNameId: name.id,
        sampleName: name.name,
        sampleTypeId: type.id,
        sampleType: type.name,
      };
    });
  }

  /** Both lists, for matching many typed values without a query each (the Excel import). */
  async loadIndex(tenantId: string): Promise<SampleMasterIndex> {
    const rows = await this.prisma.sampleMasterEntry.findMany({
      where: { tenantId, deletedAt: null },
      select: {
        id: true,
        kind: true,
        name: true,
        normalizedKey: true,
        isActive: true,
      },
    });
    return new Map(rows.map((r) => [indexKey(r.kind, r.normalizedKey), r]));
  }

  /** The entry a typed value stands for, or null when it is not on the list. */
  static match(
    index: SampleMasterIndex,
    kind: SampleMasterKind,
    typed: string,
  ): EntryRow | null {
    return index.get(indexKey(kind, sampleKey(typed))) ?? null;
  }

  /**
   * Fill a new tenant's lists with the standard names and types (the platform's `lab_meta_codes` rows marked STANDARD). Runs in
   * the transaction that creates the tenant, after its RLS context is set.
   */
  async seedStandardInTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
  ): Promise<void> {
    const standard = await tx.labMetaCode.findMany({
      where: {
        codeType: STANDARD_CODE_TYPE,
        type: {
          in: [LabMetaCodeType.SAMPLE_NAME, LabMetaCodeType.SAMPLE_TYPE],
        },
        isActive: true,
        deletedAt: null,
      },
      select: { type: true, label: true },
    });
    if (standard.length === 0) return;
    await tx.sampleMasterEntry.createMany({
      data: standard.map((s) => ({
        tenantId,
        kind:
          s.type === LabMetaCodeType.SAMPLE_NAME
            ? SampleMasterKind.SAMPLE_NAME
            : SampleMasterKind.SAMPLE_TYPE,
        name: s.label,
        normalizedKey: sampleKey(s.label),
      })),
      skipDuplicates: true,
    });
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private keyOrThrow(kind: SampleMasterKind, name: string): string {
    const key = sampleKey(name);
    if (!key) throw new SampleMasterNameInvalidException(kind);
    return key;
  }

  /** The live entries with these ids, locked for change, always in the same order (so two merges cannot deadlock). */
  private lockEntries(
    tx: Prisma.TransactionClient,
    tenantId: string,
    ids: string[],
  ): Promise<EntryRow[]> {
    return tx.$queryRaw<EntryRow[]>`
      SELECT id, kind::text AS kind, name, normalized_key AS "normalizedKey", is_active AS "isActive"
      FROM sample_master_entries
      WHERE tenant_id = ${tenantId} AND id IN (${Prisma.join(ids)}) AND deleted_at IS NULL
      ORDER BY id FOR UPDATE`;
  }

  /** The live entries with these keys, share-locked. */
  private async lockIndex(
    tx: Prisma.TransactionClient,
    tenantId: string,
    keys: string[],
  ): Promise<SampleMasterIndex> {
    if (keys.length === 0) return new Map();
    const rows = await tx.$queryRaw<EntryRow[]>`
      SELECT id, kind::text AS kind, name, normalized_key AS "normalizedKey", is_active AS "isActive"
      FROM sample_master_entries
      WHERE tenant_id = ${tenantId} AND normalized_key IN (${Prisma.join(keys)}) AND deleted_at IS NULL
      ORDER BY id FOR SHARE`;
    return new Map(rows.map((r) => [indexKey(r.kind, r.normalizedKey), r]));
  }

  /** SQL: this row uses the entry (by id, or by its text when the row has no id). */
  private usesEntry(entry: EntryRow, table: Prisma.Sql): Prisma.Sql {
    const col = COLUMNS[entry.kind];
    return Prisma.sql`(${table}.${col.id} = ${entry.id} OR (${table}.${col.id} IS NULL
      AND ${sampleKeySql(Prisma.sql`${table}.${col.text}`)} = ${entry.normalizedKey}))`;
  }

  /**
   * Point every live lab test sample that uses `from` at `to`, text included, and rewrite the same text in the Lab Test List
   * copies (`branch_lab_tests.config_snapshot`), which a new order falls back to when the Master Data test is gone.
   * For a rename `from` and `to` are the same entry before and after.
   * @returns how many lab test samples changed
   */
  private async moveLabTests(
    tx: Prisma.TransactionClient,
    tenantId: string,
    from: EntryRow,
    to: EntryRow,
  ): Promise<number> {
    const col = COLUMNS[from.kind];
    const changed = await tx.$executeRaw`
      UPDATE lab_test_samples SET ${col.id} = ${to.id}, ${col.text} = ${to.name}, updated_at = timezone('utc', now())
      WHERE tenant_id = ${tenantId} AND deleted_at IS NULL AND ${this.usesEntry(from, Prisma.raw('lab_test_samples'))}`;
    const matches = Prisma.sql`${sampleKeySql(Prisma.sql`e ->> ${col.jsonText}::text`)} = ${from.normalizedKey}`;
    await tx.$executeRaw`
      UPDATE branch_lab_tests b SET config_snapshot = jsonb_set(b.config_snapshot, '{samples}', (
        SELECT jsonb_agg(CASE WHEN ${matches}
          THEN e || jsonb_build_object(${col.jsonText}::text, ${to.name}::text, ${col.jsonId}::text, ${to.id}::text)
          ELSE e END ORDER BY ord)
        FROM jsonb_array_elements(b.config_snapshot -> 'samples') WITH ORDINALITY AS a(e, ord)))
      WHERE b.tenant_id = ${tenantId} AND b.deleted_at IS NULL
        AND CASE WHEN jsonb_typeof(b.config_snapshot -> 'samples') = 'array'
          THEN EXISTS (SELECT 1 FROM jsonb_array_elements(b.config_snapshot -> 'samples') AS e WHERE ${matches})
          ELSE false END`;
    return changed;
  }

  /**
   * What uses an entry. It can be deleted when no live lab test uses it and every report of the order samples that carry it is
   * Published. Not counted: cancelled orders and samples, tests removed from an order, and the sender's row of a tube another
   * branch accepted (the receiving branch's row stands for it).
   */
  private async usageInTx(
    tx: Prisma.TransactionClient,
    entry: EntryRow & { tenantId: string },
  ): Promise<SampleMasterUsage> {
    const { tenantId } = entry;
    const uses = (alias: string) => this.usesEntry(entry, Prisma.raw(alias));
    const col = COLUMNS[entry.kind];
    const tests = await tx.$queryRaw<{ label: string }[]>`
      SELECT DISTINCT t.id, t.test_name || ' - ' || coalesce(b.name, 'Tenant Master Data') AS label
      FROM lab_test_samples s
      JOIN lab_test t ON t.id = s.lab_test_id AND t.deleted_at IS NULL
      LEFT JOIN branches b ON b.id = t.branch_id
      WHERE s.tenant_id = ${tenantId} AND s.deleted_at IS NULL AND ${uses('s')}
      UNION ALL
      SELECT b.id, b.test_name || ' - ' || coalesce(br.name, 'Lab Test List') || ' (Lab Test List)' AS label
      FROM branch_lab_tests b
      LEFT JOIN branches br ON br.id = b.branch_id
      WHERE b.tenant_id = ${tenantId} AND b.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM lab_test_samples s WHERE s.lab_test_id = b.source_lab_test_id
          AND s.tenant_id = b.tenant_id AND s.deleted_at IS NULL)
        AND CASE WHEN jsonb_typeof(b.config_snapshot -> 'samples') = 'array'
          THEN EXISTS (SELECT 1 FROM jsonb_array_elements(b.config_snapshot -> 'samples') AS e
            WHERE ${sampleKeySql(Prisma.sql`e ->> ${col.jsonText}::text`)} = ${entry.normalizedKey})
          ELSE false END
      ORDER BY label`;
    const open = await tx.$queryRaw<{ code: string; n: number }[]>`
      SELECT o.order_code AS code, count(DISTINCT (st.order_item_id, st.lab_test_id))::int AS n
      FROM order_samples s
      JOIN orders o ON o.id = s.order_id AND o.deleted_at IS NULL AND o.status::text <> 'CANCELLED'
      JOIN order_sample_tests st ON st.sample_id = s.id AND st.deleted_at IS NULL
      JOIN order_items i ON i.id = st.order_item_id AND i.deleted_at IS NULL
      WHERE s.tenant_id = ${tenantId} AND s.deleted_at IS NULL AND s.status::text <> 'CANCELLED' AND ${uses('s')}
        AND NOT EXISTS (
          SELECT 1 FROM sample_transfers tr
          JOIN order_samples copy ON copy.source_transfer_id = tr.id AND copy.deleted_at IS NULL
          WHERE tr.sample_id = s.id AND tr.deleted_at IS NULL)
        AND NOT EXISTS (
          SELECT 1 FROM lab_reports r
          WHERE r.order_item_id = st.order_item_id AND r.tenant_id = s.tenant_id AND r.deleted_at IS NULL
            AND (r.member_branch_lab_test_id IS NULL OR r.lab_test_id = st.lab_test_id)
            AND r.status::text = 'PUBLISHED')
      GROUP BY o.order_code ORDER BY o.order_code DESC`;
    const [samples] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM order_samples s
      WHERE s.tenant_id = ${tenantId} AND s.deleted_at IS NULL AND ${uses('s')}`;

    const reports = open.reduce((sum, r) => sum + r.n, 0);
    const testExamples = tests.slice(0, EXAMPLES).map((t) => t.label);
    const orderExamples = open.slice(0, EXAMPLES).map((r) => r.code);
    const why: string[] = [];
    if (tests.length > 0) {
      why.push(
        `${plural(tests.length, 'lab test uses', 'lab tests use')} it${listed(testExamples, tests.length)}`,
      );
    }
    if (reports > 0) {
      why.push(
        `${plural(reports, 'report is', 'reports are')} not published${listed(orderExamples, open.length)}`,
      );
    }
    return {
      id: entry.id,
      name: entry.name,
      canDelete: why.length === 0,
      message:
        why.length === 0
          ? null
          : `"${entry.name}" can't be deleted: ${why.join(' and ')}. You can disable it instead.`,
      labTests: { count: tests.length, examples: testExamples },
      unpublishedReports: { count: reports, examples: orderExamples },
      orderSamples: samples?.n ?? 0,
    };
  }

  /** Turn the database's "already exists" (two people adding the same name at once included) into the duplicate message. */
  private async guardDuplicate<T>(
    tenantId: string,
    kind: SampleMasterKind,
    name: string,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        const existing = await this.prisma.sampleMasterEntry.findFirst({
          where: {
            tenantId,
            kind,
            normalizedKey: sampleKey(name),
            deletedAt: null,
          },
          select: { name: true, isActive: true },
        });
        throw new SampleMasterDuplicateException(kind, name, existing);
      }
      throw e;
    }
  }

  private audit(
    tx: Prisma.TransactionClient,
    tenantId: string,
    actor: SampleMasterActor,
    action: AuditAction,
    resourceId: string,
    description: string,
    metadata?: Prisma.InputJsonValue,
  ): Promise<void> {
    return this.auditService.recordInTx(tx, {
      tenantId,
      branchId: actor.branchId,
      module: AuditModule.ACCESSION,
      action,
      description,
      actorPersonId: actor.personId,
      actorRoleKey: actor.roleKey,
      actorRoleLabel: actor.roleLabel,
      ipAddress: actor.ipAddress,
      resourceId,
      metadata,
    });
  }
}
