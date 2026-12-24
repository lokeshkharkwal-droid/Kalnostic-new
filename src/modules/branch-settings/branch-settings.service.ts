import { Injectable } from '@nestjs/common';
import { RegistrationSettingsService } from '../registration-settings/registration-settings.service';
import { TechnicianSettingsService } from '../technician-settings/technician-settings.service';
import { SaveRegistrationBranchSettingsDto } from './dto/save-registration-branch-settings.dto';
import { SaveReportPrintingSettingsDto } from './dto/save-report-printing-settings.dto';
import { RegistrationBranchSettings } from './entities/registration-branch-settings.entity';
import { ReportPrintingSettings } from './entities/report-printing-settings.entity';

/**
 * Branch-wide settings a Branch Admin owns, each stored in the table of the module
 * that applies it; this service is only the Branch Admin's way to read and change
 * them, so staff who can edit that module's own settings page cannot change them:
 *  - Report Printing (may the technician choose which Notes sections print): the
 *    branch's `technician_settings` row, which the print code reads.
 *  - Registration ("Use Branch Address for Patient"): the branch's
 *    `registration_settings` row, which Create Patient / Create Order read through
 *    `GET /registration-settings/patient-address-default`.
 */
@Injectable()
export class BranchSettingsService {
  constructor(
    private readonly technicianSettings: TechnicianSettingsService,
    private readonly registrationSettings: RegistrationSettingsService,
  ) {}

  /**
   * The branch's report-printing settings (both ON when it has never saved any).
   * @param branchId the active branch from the token
   * @throws BranchNotFoundException if the branch is missing/other tenant
   */
  async getReportPrinting(
    tenantId: string,
    branchId: string,
  ): Promise<ReportPrintingSettings> {
    return toApi(
      await this.technicianSettings.getNotesPrintForBranch(tenantId, branchId),
    );
  }

  /**
   * Save the branch's report-printing settings; a switch left out of `dto` keeps
   * its value. Takes effect on the next print of any report held by this branch.
   * @param branchId the active branch from the token
   * @throws BranchNotFoundException if the branch is missing/other tenant
   */
  async saveReportPrinting(
    tenantId: string,
    branchId: string,
    dto: SaveReportPrintingSettingsDto,
  ): Promise<ReportPrintingSettings> {
    return toApi(
      await this.technicianSettings.saveNotesPrintForBranch(
        tenantId,
        branchId,
        {
          labTest: dto.isLabTestNotesSelectable,
          labPanel: dto.isLabPanelNotesSelectable,
        },
      ),
    );
  }

  /**
   * The branch's Registration switches (OFF when it has never saved any).
   * @param branchId the active branch from the token
   * @throws BranchNotFoundException if the branch is missing/other tenant
   */
  async getRegistration(
    tenantId: string,
    branchId: string,
  ): Promise<RegistrationBranchSettings> {
    return {
      useBranchAddressForPatient:
        await this.registrationSettings.getUseBranchAddressForPatient(
          tenantId,
          branchId,
        ),
    };
  }

  /**
   * Save the branch's Registration switches; a switch left out of `dto` keeps its
   * value. Applies to the next new-patient form opened on this branch; no existing
   * patient is changed.
   * @param branchId the active branch from the token
   * @throws BranchNotFoundException if the branch is missing/other tenant
   */
  async saveRegistration(
    tenantId: string,
    branchId: string,
    dto: SaveRegistrationBranchSettingsDto,
  ): Promise<RegistrationBranchSettings> {
    return {
      useBranchAddressForPatient:
        await this.registrationSettings.saveUseBranchAddressForPatient(
          tenantId,
          branchId,
          dto.useBranchAddressForPatient,
        ),
    };
  }
}

function toApi(s: {
  labTest: boolean;
  labPanel: boolean;
}): ReportPrintingSettings {
  return {
    isLabTestNotesSelectable: s.labTest,
    isLabPanelNotesSelectable: s.labPanel,
  };
}
