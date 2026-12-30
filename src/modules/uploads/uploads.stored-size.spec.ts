import { S3Client } from '@aws-sdk/client-s3';
import {
  InvalidUploadFileException,
  UploadFailedException,
} from './exceptions/uploads.exceptions';
import { UploadsService } from './uploads.service';

/** The size limit rests on what storage holds, not on what the caller says (D-12). */
const env: Record<string, string> = {
  SPACES_BUCKET: 'bkt',
  SPACES_ENDPOINT: 'http://127.0.0.1:1',
  SPACES_ACCESS_KEY: 'k',
  SPACES_SECRET_KEY: 's',
};
const service = new UploadsService({ get: (k: string) => env[k] } as never);
const own = 'http://127.0.0.1:1/bkt/dev/t1/2026/12/29/a.pdf';

describe('UploadsService.storedSize', () => {
  let send: jest.SpyInstance;
  beforeEach(() => {
    send = jest.spyOn(S3Client.prototype, 'send');
  });
  afterEach(() => send.mockRestore());

  it('returns the size storage reports', async () => {
    send.mockResolvedValue({ ContentLength: 4321 });
    await expect(service.storedSize(own, 't1')).resolves.toBe(4321);
    expect(
      (send.mock.calls as Array<[{ input: unknown }]>)[0]![0].input,
    ).toEqual({
      Bucket: 'bkt',
      Key: 'dev/t1/2026/12/29/a.pdf',
    });
  });

  it.each([
    ['a file outside our storage', 'https://example.com/a.pdf'],
    ["another tenant's file", 'http://127.0.0.1:1/bkt/dev/t2/2026/12/29/a.pdf'],
    ['a path that climbs out', 'http://127.0.0.1:1/bkt/dev/t1/../t2/a.pdf'],
  ])('refuses %s without asking storage', async (_name, url) => {
    await expect(service.storedSize(url, 't1')).rejects.toBeInstanceOf(
      InvalidUploadFileException,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses a file that was never uploaded', async () => {
    send.mockRejectedValue({ $metadata: { httpStatusCode: 404 } });
    await expect(service.storedSize(own, 't1')).rejects.toBeInstanceOf(
      InvalidUploadFileException,
    );
  });

  it('reports a storage outage as a failure, not as a bad file', async () => {
    send.mockRejectedValue(new Error('down'));
    await expect(service.storedSize(own, 't1')).rejects.toBeInstanceOf(
      UploadFailedException,
    );
  });
});
