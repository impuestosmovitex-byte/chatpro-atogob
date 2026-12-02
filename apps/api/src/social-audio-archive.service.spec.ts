import {
  downloadInstagramAudio,
  isTrustedMetaAudioUrl,
  mimeForInstagramVoice,
  SocialAudioArchiveService,
} from './social-audio-archive.service';

function voiceMp4(): Buffer {
  return Buffer.concat([
    Buffer.from([0, 0, 0, 20]),
    Buffer.from('ftypisom'),
    Buffer.alloc(100, 1),
  ]);
}

describe('Meta voice attachment safety', () => {
  it('accepts only trusted HTTPS hosts and rejects SSRF and credentials', () => {
    expect(isTrustedMetaAudioUrl(
      'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=123&signature=fake',
    )).toBe(true);
    expect(isTrustedMetaAudioUrl('https://video.xx.fbcdn.net/voice.mp4')).toBe(true);
    expect(isTrustedMetaAudioUrl('http://lookaside.fbsbx.com/voice.mp4')).toBe(false);
    expect(isTrustedMetaAudioUrl('https://lookaside.fbsbx.com.evil.org/voice.mp4')).toBe(false);
    expect(isTrustedMetaAudioUrl('https://127.0.0.1/voice.mp4')).toBe(false);
    expect(isTrustedMetaAudioUrl('https://user:secret@lookaside.fbsbx.com/voice.mp4')).toBe(false);
  });

  it('decodes Instagram voice clips even when Meta labels AAC MP4 as video', async () => {
    const mp4 = voiceMp4();
    const fetcher = jest.fn(async () =>
      new Response(new Uint8Array(mp4), {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
      }),
    ) as unknown as typeof fetch;
    const audio = await downloadInstagramAudio(
      'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=123',
      fetcher,
    );
    expect(audio.contentType).toBe('audio/mp4');
    expect(audio.extension).toBe('m4a');
    expect(audio.buffer.equals(mp4)).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('rejects Meta error text instead of storing Bad Request as audio', async () => {
    const fetcher = jest.fn(async () =>
      new Response('Bad Request', {
        status: 400, headers: { 'content-type': 'text/plain' },
      }),
    ) as unknown as typeof fetch;
    await expect(downloadInstagramAudio(
      'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=123',
      fetcher,
    )).rejects.toThrow('HTTP 400');
  });

  it('never follows a signed Meta redirect to an untrusted host', async () => {
    const fetcher = jest.fn(async () =>
      new Response(null, {
        status: 302, headers: { location: 'https://127.0.0.1/internal' },
      }),
    ) as unknown as typeof fetch;
    await expect(downloadInstagramAudio(
      'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=123',
      fetcher,
    )).rejects.toThrow('no pertenece a Meta');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('rejects textual bodies even when upstream incorrectly replies HTTP 200', async () => {
    const fetcher = jest.fn(async () =>
      new Response('Bad Request', {
        status: 200, headers: { 'content-type': 'text/plain' },
      }),
    ) as unknown as typeof fetch;
    await expect(downloadInstagramAudio(
      'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=123',
      fetcher,
    )).rejects.toThrow('en vez de un audio');
  });

  it('limits voice audio to the private bucket 15 MB maximum', async () => {
    const size = String(16 * 1024 * 1024);
    const fetcher = jest.fn(async () =>
      new Response(new Uint8Array(8), {
        status: 200,
        headers: { 'content-type': 'audio/mp4', 'content-length': size },
      }),
    ) as unknown as typeof fetch;
    await expect(downloadInstagramAudio(
      'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=123',
      fetcher,
    )).rejects.toThrow('15 MB');
  });

  it('preserves valid audio formats when their content type is known', () => {
    const mp4 = voiceMp4();
    expect(mimeForInstagramVoice('application/octet-stream', mp4))
      .toEqual({ contentType: 'audio/mp4', extension: 'm4a' });
  });
});

describe('Private audio archive by company', () => {
  it('never reads or changes another tenant and links only the original media URL', async () => {
    const remoteUrl = 'https://lookaside.fbsbx.com/ig_messaging_cdn/?asset_id=fake';
    const tenant = 'company-one';
    const session = 'session-one';
    const original = {
      id: 6666,
      media_url: remoteUrl,
    };
    const matched: Array<[string, unknown]> = [];
    const selectMedia = {
      eq: (field: string, value: unknown) => {
        matched.push([field, value]);
        return selectMedia;
      },
      maybeSingle: async () => ({ data: original, error: null }),
    };
    const updateMedia = {
      eq: (field: string, value: unknown) => {
        matched.push([field, value]);
        return updateMedia;
      },
      select: async () => ({ data: [{ id: 6666 }], error: null }),
    };
    const upload = jest.fn(async () => ({ error: null }));
    const from = jest.fn((table: string) => ({
      select: () => selectMedia,
      update: () => updateMedia,
    }));
    const client = {
      from,
      storage: { from: () => ({ upload }) },
    };
    const service = new SocialAudioArchiveService(
      { getClient: () => client } as any,
    );
    const mp4 = voiceMp4();
    const fetchSpy = jest.spyOn(global, 'fetch')
      .mockResolvedValue(new Response(new Uint8Array(mp4), {
        status: 200,
        headers: { 'content-type': 'audio/mp4' },
      }));
    try {
      const path = await service.archiveInstagramAudio({
        companyId: tenant,
        sessionId: session,
        providerMessageId: 'meta-message-1',
        remoteUrl,
      });
      expect(path).toMatch(/^social\/company-one\/session-one\/[a-f0-9]{40}\.m4a$/);
      expect(matched).toContainEqual(['company_id', tenant]);
      expect(matched).toContainEqual(['session_id', session]);
      expect(matched).toContainEqual(['channel', 'instagram']);
      expect(matched).toContainEqual(['media_url', remoteUrl]);
      expect(upload).toHaveBeenCalledWith(
        path, expect.any(Buffer),
        expect.objectContaining({ contentType: 'audio/mp4', upsert: true }),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
