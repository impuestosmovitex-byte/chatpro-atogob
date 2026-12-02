import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { SupabaseService } from './supabase.service';

// Matches the existing private Supabase bucket's 15 MB file limit.
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;
const MAX_REDIRECTS = 3;

/** Do not follow arbitrary URLs from a webhook or a database row. */
export function isTrustedMetaAudioUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' &&
      !url.username && !url.password &&
      (host === 'lookaside.fbsbx.com' ||
        host.endsWith('.fbsbx.com') ||
        host.endsWith('.fbcdn.net') ||
        host.endsWith('.cdninstagram.com'));
  } catch {
    return false;
  }
}

export function mimeForInstagramVoice(
  original: string,
  buffer: Buffer,
): { contentType: string; extension: string } {
  const mime = original.split(';')[0].trim().toLowerCase();
  if (mime === 'audio/ogg' || buffer.subarray(0, 4).toString() === 'OggS') {
    return { contentType: 'audio/ogg', extension: 'ogg' };
  }
  if (mime === 'audio/mpeg' || mime === 'audio/mp3' ||
      buffer.subarray(0, 3).toString() === 'ID3') {
    return { contentType: 'audio/mpeg', extension: 'mp3' };
  }
  if (mime === 'audio/webm' ||
      buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
    return { contentType: 'audio/webm', extension: 'webm' };
  }
  if (mime === 'audio/aac') {
    return { contentType: 'audio/aac', extension: 'aac' };
  }
  if (mime === 'audio/mp4' || mime === 'video/mp4' ||
      buffer.subarray(4, 8).toString() === 'ftyp') {
    return { contentType: 'audio/mp4', extension: 'm4a' };
  }
  if (mime === 'audio/wav' || mime === 'audio/x-wav') {
    return { contentType: 'audio/wav', extension: 'wav' };
  }
  throw new Error('El recurso de Meta no tiene un formato de audio compatible.');
}

/**
 * Downloads a single Instagram voice attachment while its signed Meta link
 * is still valid. No credentials or signed URLs are recorded in logs.
 */
export async function downloadInstagramAudio(
  mediaUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<{ buffer: Buffer; contentType: string; extension: string }> {
  let current = mediaUrl;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    if (!isTrustedMetaAudioUrl(current)) {
      throw new Error('El origen de multimedia no pertenece a Meta.');
    }
    const response = await fetcher(current, {
      redirect: 'manual',
      signal: AbortSignal.timeout(12_000),
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const next = response.headers.get('location');
      if (!next || redirects >= MAX_REDIRECTS) {
        throw new Error('Demasiadas redirecciones de multimedia de Instagram.');
      }
      current = new URL(next, current).toString();
      continue;
    }
    if (!response.ok) {
      // This commonly means the one-time signed media URL has expired.
      throw new Error('Meta rechazó la descarga del audio (HTTP ' +
        response.status + ').');
    }

    const declaredSize = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredSize) && declaredSize > MAX_AUDIO_BYTES) {
      throw new Error('El audio de Meta supera el límite de 15 MB.');
    }
    const mime = (response.headers.get('content-type') || '')
      .split(';')[0].trim().toLowerCase();
    if (mime && !mime.startsWith('audio/') &&
        !['video/mp4', 'application/octet-stream'].includes(mime)) {
      throw new Error('Meta devolvió un documento en vez de un audio.');
    }

    let size = 0;
    const chunks: Buffer[] = [];
    if (!response.body) throw new Error('Meta devolvió un audio vacío.');
    const reader = response.body.getReader();
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      const chunk = Buffer.from(part.value);
      size += chunk.length;
      if (size > MAX_AUDIO_BYTES) {
        await reader.cancel();
        throw new Error('El audio de Meta supera el límite de 15 MB.');
      }
      chunks.push(chunk);
    }
    if (!size) throw new Error('Meta devolvió un audio vacío.');
    const buffer = Buffer.concat(chunks);
    return { buffer, ...mimeForInstagramVoice(mime, buffer) };
  }
  throw new Error('No se pudo recuperar el audio de Instagram.');
}

@Injectable()
export class SocialAudioArchiveService {
  constructor(private readonly supabaseService: SupabaseService) {}

  async archiveInstagramAudio(input: {
    companyId: string;
    sessionId: string;
    providerMessageId: string;
    remoteUrl: string;
  }): Promise<string> {
    const client = this.supabaseService.getClient();
    // The exact message and original URL must belong to the active tenant.
    const { data: message, error: lookupError } = await client
      .from('social_conversations')
      .select('id, media_url')
      .eq('company_id', input.companyId)
      .eq('session_id', input.sessionId)
      .eq('channel', 'instagram')
      .eq('provider_message_id', input.providerMessageId)
      .eq('message_type', 'audio')
      .maybeSingle();
    if (lookupError || !message) {
      throw new Error('No se encontró el audio de esta empresa.');
    }
    if (typeof message.media_url === 'string' &&
        message.media_url.startsWith('social/')) {
      return message.media_url;
    }
    if (message.media_url !== input.remoteUrl) {
      throw new Error('El enlace del audio cambió durante la descarga.');
    }

    const { buffer, contentType, extension } =
      await downloadInstagramAudio(input.remoteUrl);
    const digest = createHash('sha256').update(input.providerMessageId)
      .digest('hex').slice(0, 40);
    const storagePath = 'social/' + input.companyId + '/' +
      input.sessionId + '/' + digest + '.' + extension;

    const { error: uploadError } = await client.storage
      .from('chatpro-media')
      .upload(storagePath, buffer, {
        contentType,
        upsert: true,
      });
    if (uploadError) {
      throw new Error('No se pudo almacenar el audio en la carpeta privada.');
    }
    const { data: updated, error: updateError } = await client
      .from('social_conversations')
      .update({ media_url: storagePath })
      .eq('company_id', input.companyId)
      .eq('session_id', input.sessionId)
      .eq('channel', 'instagram')
      .eq('provider_message_id', input.providerMessageId)
      .eq('message_type', 'audio')
      .eq('media_url', input.remoteUrl)
      .select('id');

    if (updateError) {
      throw new Error('Se almacenó el audio, pero no se pudo vincular al chat.');
    }
    if (!updated?.length) {
      const { data: current } = await client
        .from('social_conversations')
        .select('media_url')
        .eq('company_id', input.companyId)
        .eq('session_id', input.sessionId)
        .eq('provider_message_id', input.providerMessageId)
        .maybeSingle();
      if (typeof current?.media_url === 'string' &&
          current.media_url.startsWith('social/')) return current.media_url;
      throw new Error('El mensaje cambió antes de confirmar el archivo.');
    }
    return storagePath;
  }
}
