import { ConfigService } from '@nestjs/config';
import { UploadsService } from './uploads.service';
import { InvalidUploadFileException } from './exceptions/uploads.exceptions';

const env: Record<string, string> = {
  SPACES_BUCKET: 'b',
  SPACES_ACCESS_KEY: 'k',
  SPACES_SECRET_KEY: 's',
  SPACES_ENDPOINT: 'https://space.test',
  SPACES_PUBLIC_BASE_URL: 'https://cdn.test/files',
};
const service = new UploadsService({
  get: (k: string) => env[k],
} as unknown as ConfigService);
const send = jest.fn();
jest
  .spyOn(service as unknown as { storage: () => unknown }, 'storage')
  .mockReturnValue({
    client: { send },
    bucket: 'b',
    endpoint: 'https://space.test',
  });
const root = 'https://cdn.test/files/';

describe('storedSize only measures this lab’s own uploads', () => {
  beforeEach(() => send.mockReset().mockResolvedValue({ ContentLength: 7 }));

  it.each([
    ['another lab', `${root}dev/t2/a.pdf`],
    ['an outside link', 'https://evil.test/dev/t1/a.pdf'],
    ['a look-alike host', 'https://cdn.test.evil/files/dev/t1/a.pdf'],
    ['a climb out of the folder', `${root}dev/t1/../t2/a.pdf`],
    ['the root itself', root],
    ['nothing', ''],
    ['the lab id only in the query', `${root}dev/t2/a.pdf?x=/t1/`],
  ])('refuses %s without asking storage', async (_label, url) => {
    await expect(service.storedSize(url, 't1')).rejects.toBeInstanceOf(
      InvalidUploadFileException,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('measures its own file, ignoring the query', async () => {
    await expect(
      service.storedSize(`${root}dev/t1/a.pdf?sig=1`, 't1'),
    ).resolves.toBe(7);
  });

  it('refuses a file that is not in storage', async () => {
    send.mockRejectedValue(
      Object.assign(new Error('nf'), { $metadata: { httpStatusCode: 404 } }),
    );
    await expect(
      service.storedSize(`${root}dev/t1/gone.pdf`, 't1'),
    ).rejects.toBeInstanceOf(InvalidUploadFileException);
  });
});
