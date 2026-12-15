import { IsBoolean, IsOptional } from 'class-validator';
import { RawBoolean } from '../../../common/decorators/raw-boolean.decorator';

/**
 * Body of `PUT /branch-settings/registration`. A switch that is left out keeps
 * its current value. Tenant and branch come from the token, never from the body.
 */
export class SaveRegistrationBranchSettingsDto {
  /**
   * New patients of this branch start with the branch's address filled in. Only a
   * real JSON `true`/`false` is accepted (`@RawBoolean`): the text "false" must not
   * be coerced to `true` by the global implicit conversion.
   */
  @IsOptional()
  @RawBoolean()
  @IsBoolean()
  useBranchAddressForPatient?: boolean;
}
