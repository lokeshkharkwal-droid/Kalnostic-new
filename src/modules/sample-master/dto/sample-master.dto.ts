import { SampleMasterKind } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { tidySampleName } from '../sample-key.util';

const tidy = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? tidySampleName(value) : value;

/** The longest name a lab test's sample accepts (`LabTestSampleDto`). */
export const SAMPLE_MASTER_NAME_MAX = 100;

export class ListSampleMasterDto {
  @IsEnum(SampleMasterKind)
  kind!: SampleMasterKind;
}

export class CreateSampleMasterDto {
  @IsEnum(SampleMasterKind)
  kind!: SampleMasterKind;

  @Transform(tidy)
  @IsString()
  @IsNotEmpty({ message: 'Enter a name' })
  @MaxLength(SAMPLE_MASTER_NAME_MAX, {
    message: `The name can be at most ${SAMPLE_MASTER_NAME_MAX} characters`,
  })
  name!: string;
}

/** Rename and / or enable / disable. */
export class UpdateSampleMasterDto {
  @Transform(tidy)
  @IsString()
  @IsNotEmpty({ message: 'Enter a name' })
  @MaxLength(SAMPLE_MASTER_NAME_MAX, {
    message: `The name can be at most ${SAMPLE_MASTER_NAME_MAX} characters`,
  })
  @IsOptional()
  name?: string;

  @IsBoolean()
  @IsOptional()
  isActive?: boolean;
}

export class MergeSampleMasterDto {
  /** The entry that stays. */
  @IsUUID()
  targetId!: string;
}
