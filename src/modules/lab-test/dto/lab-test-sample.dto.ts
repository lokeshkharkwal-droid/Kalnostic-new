import { ContainerType } from '@prisma/client';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from 'class-validator';

/**
 * A sample requirement for a lab test, embedded under the create/update payload.
 * Context/parent ids are not accepted from the client. At most one sample per
 * test may have `isDefault: true` (enforced by a partial unique index).
 */
export class LabTestSampleDto {
  // Accepted for older clients and ignored: the server finds the entry from `sampleName` (see `SampleMasterService`).
  @IsUUID()
  @IsOptional()
  sampleNameId?: string;

  // Sample name chosen in the form (e.g. "Blood (EDTA)"): an enabled Sample Name of Accession Settings. Kept
  // alongside `sampleType` because one sampleType (e.g. "Blood") can back several
  // sample names, so it can't be derived on read-back.
  @IsString()
  @IsOptional()
  @MaxLength(100)
  sampleName?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  sampleType?: string;

  @IsEnum(ContainerType)
  @IsOptional()
  containerType?: ContainerType;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  sampleSize?: string;

  @IsString()
  @IsOptional()
  @MaxLength(255)
  collectionMethod?: string;

  @IsInt()
  @Min(1)
  @IsOptional()
  numberOfSamples?: number;

  @IsString()
  @IsOptional()
  @MaxLength(255)
  stability?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  transportTemperature?: string;

  @IsString()
  @IsOptional()
  @MaxLength(255)
  preservative?: string;

  @IsString()
  @IsOptional()
  sampleHandlingInstructions?: string;

  @IsBoolean()
  @IsOptional()
  isFastingRequired?: boolean;

  @IsBoolean()
  @IsOptional()
  isLightProtection?: boolean;

  @IsBoolean()
  @IsOptional()
  isDefault?: boolean;
}
