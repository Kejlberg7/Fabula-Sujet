import type { StoredFile } from '../core/attachments';

export function streamBytes(bytes: Uint8Array) {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const next = Math.min(offset + 64 * 1024, bytes.byteLength);
      controller.enqueue(bytes.subarray(offset, next));
      offset = next;
    },
  });
}

export function attachmentResponse(file: StoredFile, stream = false): Response {
  const body = new Uint8Array(file.bytes);
  const headers = {
    'content-type': file.mimeType,
    ...(!stream ? { 'content-length': String(body.byteLength) } : {}),
    'content-disposition': `${file.inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.originalName)}`,
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; img-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'",
    'cache-control': 'private, no-store',
  };
  return new Response(stream ? streamBytes(body) : body, { headers });
}
