import { IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

/** Which tubes to check: those of one report (technician), or one sample (accession). Exactly one is needed. */
export class SampleAssignmentQueryDto {
  @IsUUID()
  @IsOptional()
  reportId?: string;

  @IsUUID()
  @IsOptional()
  sampleId?: string;
}

export class AssignNewSampleDto {
  @IsString()
  @IsOptional()
  @MaxLength(500)
  notes?: string;
}
