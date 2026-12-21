import { BranchSettingsService } from './branch-settings.service';
import type { TechnicianSettingsService } from '../technician-settings/technician-settings.service';
import type { RegistrationSettingsService } from '../registration-settings/registration-settings.service';

/**
 * Branch Settings > Report Printing: the Branch Admin reads and changes the two
 * "choose which Notes sections print" switches through the Technician settings
 * service (which owns the table). The API speaks `isLabTestNotesSelectable` /
 * `isLabPanelNotesSelectable`; the print code speaks `labTest` / `labPanel`.
 */
function make() {
  const technician = {
    getNotesPrintForBranch: jest.fn(),
    saveNotesPrintForBranch: jest.fn(),
  };
  const registration = {
    getUseBranchAddressForPatient: jest.fn(),
    saveUseBranchAddressForPatient: jest.fn(),
  };
  const service = new BranchSettingsService(
    technician as unknown as TechnicianSettingsService,
    registration as unknown as RegistrationSettingsService,
  );
  return { service, technician, registration };
}

describe('BranchSettingsService', () => {
  it('reads the active branch and returns the API field names', async () => {
    const { service, technician } = make();
    technician.getNotesPrintForBranch.mockResolvedValue({
      labTest: true,
      labPanel: false,
    });
    await expect(service.getReportPrinting('t1', 'b1')).resolves.toEqual({
      isLabTestNotesSelectable: true,
      isLabPanelNotesSelectable: false,
    });
    expect(technician.getNotesPrintForBranch).toHaveBeenCalledWith('t1', 'b1');
  });

  it('saves both switches for the branch it is given and returns the saved state', async () => {
    const { service, technician } = make();
    technician.saveNotesPrintForBranch.mockResolvedValue({
      labTest: false,
      labPanel: false,
    });
    await expect(
      service.saveReportPrinting('t1', 'b1', {
        isLabTestNotesSelectable: false,
        isLabPanelNotesSelectable: false,
      }),
    ).resolves.toEqual({
      isLabTestNotesSelectable: false,
      isLabPanelNotesSelectable: false,
    });
    expect(technician.saveNotesPrintForBranch).toHaveBeenCalledWith(
      't1',
      'b1',
      { labTest: false, labPanel: false },
    );
  });

  it('a switch left out of the body is passed on as undefined, so it keeps its value', async () => {
    const { service, technician } = make();
    technician.saveNotesPrintForBranch.mockResolvedValue({
      labTest: true,
      labPanel: true,
    });
    await service.saveReportPrinting('t1', 'b1', {
      isLabPanelNotesSelectable: true,
    });
    expect(technician.saveNotesPrintForBranch).toHaveBeenCalledWith(
      't1',
      'b1',
      { labTest: undefined, labPanel: true },
    );
  });

  it('a missing branch error from the Technician service is not swallowed', async () => {
    const { service, technician } = make();
    technician.getNotesPrintForBranch.mockRejectedValue(new Error('no branch'));
    await expect(service.getReportPrinting('t1', '')).rejects.toThrow(
      'no branch',
    );
  });
  /* Branch Settings › Registration Settings: the "Use Branch Address for Patient"
     switch lives on the branch's registration_settings row and is changed through
     the Registration settings service (which owns the table). */
  describe('Registration Settings', () => {
    it('reads the switch for the branch it is given', async () => {
      const { service, registration } = make();
      registration.getUseBranchAddressForPatient.mockResolvedValue(true);
      await expect(service.getRegistration('t1', 'b1')).resolves.toEqual({
        useBranchAddressForPatient: true,
      });
      expect(registration.getUseBranchAddressForPatient).toHaveBeenCalledWith(
        't1',
        'b1',
      );
    });

    it('saves the switch and returns the saved state', async () => {
      const { service, registration } = make();
      registration.saveUseBranchAddressForPatient.mockResolvedValue(false);
      await expect(
        service.saveRegistration('t1', 'b1', {
          useBranchAddressForPatient: false,
        }),
      ).resolves.toEqual({ useBranchAddressForPatient: false });
      expect(registration.saveUseBranchAddressForPatient).toHaveBeenCalledWith(
        't1',
        'b1',
        false,
      );
    });

    it('a switch left out of the body is passed on as undefined, so it keeps its value', async () => {
      const { service, registration } = make();
      registration.saveUseBranchAddressForPatient.mockResolvedValue(true);
      await service.saveRegistration('t1', 'b1', {});
      expect(registration.saveUseBranchAddressForPatient).toHaveBeenCalledWith(
        't1',
        'b1',
        undefined,
      );
    });

    it('a missing branch error is not swallowed', async () => {
      const { service, registration } = make();
      registration.getUseBranchAddressForPatient.mockRejectedValue(
        new Error('no branch'),
      );
      await expect(service.getRegistration('t1', '')).rejects.toThrow(
        'no branch',
      );
    });
  });
});
