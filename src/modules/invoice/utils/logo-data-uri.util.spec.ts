import {
  isPrivateAddress,
  loadLogoDataUri,
  LOGO_MAX_BYTES,
} from './logo-data-uri.util';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

/** A fake `fetch` that returns the given body and headers. */
function fakeFetch(
  body: Buffer | null,
  headers: Record<string, string> = { 'content-type': 'image/png' },
  status = 200,
): jest.Mock {
  return jest.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    arrayBuffer: () =>
      Promise.resolve(
        body
          ? body.buffer.slice(body.byteOffset, body.byteOffset + body.length)
          : new ArrayBuffer(0),
      ),
  });
}

describe('isPrivateAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '0.0.0.0',
    '100.64.0.1',
    '::1',
    '::',
    'fd00::1',
    'fe80::1',
    '::ffff:10.0.0.1',
  ])('%s is private', (ip) => {
    expect(isPrivateAddress(ip)).toBe(true);
  });

  it.each(['8.8.8.8', '172.32.0.1', '172.15.0.1', '2606:4700::1'])(
    '%s is public',
    (ip) => {
      expect(isPrivateAddress(ip)).toBe(false);
    },
  );
});

describe('loadLogoDataUri', () => {
  it('returns blank for a missing logo without calling fetch', async () => {
    const f = fakeFetch(PNG);
    await expect(loadLogoDataUri(null, { fetchImpl: f })).resolves.toBe('');
    await expect(loadLogoDataUri('  ', { fetchImpl: f })).resolves.toBe('');
    expect(f).not.toHaveBeenCalled();
  });

  it('embeds a small PNG as a data URI', async () => {
    const out = await loadLogoDataUri('https://cdn.example.com/logo.png', {
      fetchImpl: fakeFetch(PNG),
      blockPrivateHosts: false,
    });
    expect(out).toBe(`data:image/png;base64,${PNG.toString('base64')}`);
  });

  it.each([
    'file:///C:/Windows/win.ini',
    'ftp://example.com/logo.png',
    'javascript:alert(1)',
    'not a url',
  ])('drops %s without fetching', async (url) => {
    const f = fakeFetch(PNG);
    const warn = jest.fn();
    await expect(
      loadLogoDataUri(url, { fetchImpl: f, onWarn: warn }),
    ).resolves.toBe('');
    expect(f).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it('keeps a small inline PNG data URI and drops an inline SVG', async () => {
    const png = `data:image/png;base64,${PNG.toString('base64')}`;
    await expect(loadLogoDataUri(png)).resolves.toBe(png);
    await expect(
      loadLogoDataUri('data:image/svg+xml;base64,PHN2Zy8+'),
    ).resolves.toBe('');
  });

  it('drops a non-image, an error status, an empty body and an oversized body', async () => {
    const opts = { blockPrivateHosts: false };
    await expect(
      loadLogoDataUri('https://x.test/a', {
        ...opts,
        fetchImpl: fakeFetch(PNG, { 'content-type': 'text/html' }),
      }),
    ).resolves.toBe('');
    await expect(
      loadLogoDataUri('https://x.test/a', {
        ...opts,
        fetchImpl: fakeFetch(PNG, { 'content-type': 'image/svg+xml' }),
      }),
    ).resolves.toBe('');
    await expect(
      loadLogoDataUri('https://x.test/a', {
        ...opts,
        fetchImpl: fakeFetch(PNG, undefined, 404),
      }),
    ).resolves.toBe('');
    await expect(
      loadLogoDataUri('https://x.test/a', {
        ...opts,
        fetchImpl: fakeFetch(null),
      }),
    ).resolves.toBe('');
    await expect(
      loadLogoDataUri('https://x.test/a', {
        ...opts,
        fetchImpl: fakeFetch(Buffer.alloc(LOGO_MAX_BYTES + 1)),
      }),
    ).resolves.toBe('');
    await expect(
      loadLogoDataUri('https://x.test/a', {
        ...opts,
        fetchImpl: fakeFetch(PNG, {
          'content-type': 'image/png',
          'content-length': String(LOGO_MAX_BYTES + 1),
        }),
      }),
    ).resolves.toBe('');
  });

  it('never throws and never follows redirects when the fetch fails', async () => {
    const f = jest.fn().mockRejectedValue(new Error('boom'));
    await expect(
      loadLogoDataUri('https://x.test/a', {
        fetchImpl: f,
        blockPrivateHosts: false,
      }),
    ).resolves.toBe('');
    const init = (f.mock.calls[0] as unknown[])[1];
    expect(init).toMatchObject({ redirect: 'error' });
  });

  it('gives up after the timeout instead of hanging', async () => {
    jest.useFakeTimers();
    try {
      const hang = jest.fn(
        (_u: string, init: { signal: AbortSignal }) =>
          new Promise((_res, rej) => {
            init.signal.addEventListener('abort', () =>
              rej(new Error('aborted')),
            );
          }),
      );
      const p = loadLogoDataUri('https://x.test/a', {
        fetchImpl: hang as unknown as typeof fetch,
        blockPrivateHosts: false,
      });
      await jest.advanceTimersByTimeAsync(5_001);
      await expect(p).resolves.toBe('');
    } finally {
      jest.useRealTimers();
    }
  });

  describe('private hosts (production behaviour)', () => {
    const opts = (resolve: string[]) => ({
      blockPrivateHosts: true,
      resolveHost: () => Promise.resolve(resolve),
    });

    it('blocks localhost, IP literals and hosts that resolve privately', async () => {
      const f = fakeFetch(PNG);
      for (const url of [
        'http://localhost/logo.png',
        'http://127.0.0.1/logo.png',
        'http://169.254.169.254/latest/meta-data',
        'http://[::1]/logo.png',
      ]) {
        await expect(
          loadLogoDataUri(url, { ...opts(['8.8.8.8']), fetchImpl: f }),
        ).resolves.toBe('');
      }
      await expect(
        loadLogoDataUri('https://evil.example/logo.png', {
          ...opts(['10.0.0.5']),
          fetchImpl: f,
        }),
      ).resolves.toBe('');
      expect(f).not.toHaveBeenCalled();
    });

    it('allows a host that resolves to public addresses only', async () => {
      const out = await loadLogoDataUri('https://cdn.example.com/logo.png', {
        ...opts(['8.8.8.8']),
        fetchImpl: fakeFetch(PNG),
      });
      expect(out.startsWith('data:image/png;base64,')).toBe(true);
    });

    it('blocks when any resolved address is private', async () => {
      await expect(
        loadLogoDataUri('https://mixed.example/logo.png', {
          ...opts(['8.8.8.8', '192.168.0.9']),
          fetchImpl: fakeFetch(PNG),
        }),
      ).resolves.toBe('');
    });
  });
});
