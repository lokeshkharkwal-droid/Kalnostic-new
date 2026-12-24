import { AbnormalFlag, ResultFlagOption } from '@prisma/client';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';

/** One parameter's entered value (LABORATORY.docx §4.3 Result Entry Grid row). */
export class ResultValueItemDto {
  @IsUUID()
  resultParamId: string;

  @IsOptional()
  @IsString()
  observed1?: string;

  @IsOptional()
  @IsString()
  observed2?: string;

  @IsOptional()
  @IsString()
  unit?: string;

  /**
   * Free-text methodology. Changing this re-resolves the reference range via
   * `GET /lab-reports/:id/reference-range` — the frontend is expected to call
   * that endpoint and pass the resolved `referenceRangeId`/`referenceDisplay`
   * back here, rather than this endpoint resolving it implicitly (keeps the
   * "which range matched" decision visible to the technician before saving).
   */
  @IsOptional()
  @IsString()
  methodology?: string;

  @IsOptional()
  @IsString()
  referenceRangeId?: string;

  @IsOptional()
  @IsString()
  referenceDisplay?: string;

  /**
   * The technician's choice for this parameter's observed value(s) in the printed report
   * (Abnormal Flag Logic v1.3), for ALL three result types: `DEFAULT` (the system decides),
   * `HIGHLIGHT` (print in `highlightLogic` whatever the value) or `NOT_HIGHLIGHT` (always
   * Normal). Omitted = leave the stored choice as it is (a new row starts on `DEFAULT`).
   */
  @IsOptional()
  @IsEnum(ResultFlagOption)
  flagOption?: ResultFlagOption;

  /**
   * The style chosen under `HIGHLIGHT`: one of the nine BASIC styles — never a
   * "…and High Low" style (rejected). Omitted under `HIGHLIGHT` = the basic style of the
   * parameter's own style. A user without the "Change abnormal style" permission may only
   * send (or omit) that parameter-derived style. Ignored, and stored as null, under
   * `DEFAULT` and `NOT_HIGHLIGHT`.
   */
  @IsOptional()
  @IsEnum(AbnormalFlag)
  highlightLogic?: AbnormalFlag;

  /**
   * For a dynamic/calculated parameter: `true` when the technician has manually
   * overridden the auto-computed value. An overridden value is stored with
   * `source = MANUAL` and is NOT recomputed on save (the override "sticks" until
   * reset). When omitted/false for a calculated parameter, the backend
   * recomputes the value from its formula and stores it with `source = CALCULATED`.
   */
  @IsOptional()
  @IsBoolean()
  isManualOverride?: boolean;

  /**
   * The technician confirmed (in the "Overwrite the analyzer's result?" dialog) that they are
   * changing an analyzer-filled value or its range. The edit is then written to the Audit Trail
   * (who, when, old and new value) even when the number itself is unchanged (e.g. only the range
   * was changed). The row itself stays the analyzer's record: its source, analyzer id and time
   * are never changed by an edit.
   */
  @IsOptional()
  @IsBoolean()
  overridesAnalyzer?: boolean;

  /**
   * The row's `updatedAt` (ISO) as the screen loaded it. For a value the analyzer filled, the save
   * is refused (409) when the stored row has changed since: the analyzer re-sent a result while
   * the screen was open, and saving the old screen would silently replace the newer result.
   * Omitted by older clients, which skips the check.
   */
  @IsOptional()
  @IsDateString()
  loadedUpdatedAt?: string;
}

/**
 * Bulk upsert body for `PATCH /lab-reports/:id/results`. Does not change status.
 *
 * `values` holds only the rows the screen CHANGED (a screen that sends every row puts back a colleague's newer value), so it may
 * be empty when the save carries something else (a group tick). A body with nothing at all to change is refused by the
 * service (422 `LAB_REPORT_NOTHING_TO_CHANGE`), not by a minimum size here.
 */
export class UpsertResultValuesDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ResultValueItemDto)
  values: ResultValueItemDto[];

  /**
   * The test-definition fingerprint (`definitionFingerprint` of `GET /lab-reports/:id`) as the screen loaded it. The save is
   * refused (409 LAB_REPORT_DEFINITION_CHANGED, nothing written) when the test's parameters or formulas have changed since,
   * because the server recalculates calculated values from the CURRENT definition. Omitted by older clients, which skips the
   * check.
   */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  definitionFingerprint?: string;

  /**
   * The result groups the technician UNTICKED (CR-04 v4.0 group tick box): they keep their values but are left off every printed
   * copy. The list is the whole choice (an empty list ticks every group again); omitted = the choice is left as it was.
   */
  @IsOptional()
  // Implicit conversion turns an object such as `{ "a": 1 }` into an empty array, which passes @IsArray and then ticks every
  // group again (the stored choice is wiped). Validate the value exactly as it was sent.
  @Transform(
    ({ obj }: { obj: { unprintedGroups?: unknown } }) => obj.unprintedGroups,
  )
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  unprintedGroups?: string[];

  /**
   * The groups the technician UNTICKED on this screen since it was loaded (CR-04 v4.0): added to the stored choice. Together with
   * `tickGroups` this is how a screen saves its own ticks without overwriting what a colleague changed in the meantime (the whole
   * `unprintedGroups` list is replaced, and a screen loaded earlier would revert their change). The changes are applied to the
   * choice stored at the moment of the save, after `unprintedGroups` when both are sent: first `tickGroups` are removed, then
   * `untickGroups` are added.
   */
  @IsOptional()
  @Transform(({ obj }: { obj: { untickGroups?: unknown } }) => obj.untickGroups)
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  untickGroups?: string[];

  /** The groups the technician TICKED again on this screen since it was loaded: removed from the stored choice. See `untickGroups`. */
  @IsOptional()
  @Transform(({ obj }: { obj: { tickGroups?: unknown } }) => obj.tickGroups)
  @IsArray()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  tickGroups?: string[];
}
