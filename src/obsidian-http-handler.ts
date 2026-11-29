/**
 * HTTP handler for the AWS SDK that sends requests through Obsidian's
 * `requestUrl`.
 *
 * Why: the SDK's default handlers use Node's http module (missing on mobile)
 * or fetch (subject to CORS, which QStorage does not allow for app:// or
 * capacitor:// origins). `requestUrl` works on desktop and mobile and is not
 * subject to CORS.
 */

import { Platform, requestUrl } from 'obsidian';
import { AndroidDownloadError } from './error-handler';

// Shared across clients when settings rebuild the engine. A JS timeout cannot
// release this slot while the Android bridge may still be buffering the body.
let androidDownloadPending = false;

// Minimal shapes of the SDK's HttpRequest / HttpResponse (duck-typed by the SDK).
interface SdkHttpRequest {
  method: string;
  protocol: string;
  hostname: string;
  port?: number;
  path: string;
  query?: Record<string, string | string[] | null | undefined>;
  headers: Record<string, string>;
  body?: unknown;
}

interface SdkHttpResponse {
  statusCode: number;
  reason?: string;
  headers: Record<string, string>;
  body: unknown;
}

/**
 * requestUrl cannot be cancelled and has no timeout of its own. Without one, a
 * request that never settles (app backgrounded, captive portal) would block the
 * engine's sync queue forever. Allow 60s plus time for the body at 50 KB/s.
 */
export function defaultTimeoutMs(bodyBytes: number): number {
  return 60_000 + Math.ceil(bodyBytes / 50_000) * 1000;
}

/** Shaped so classifyS3Error treats it as a retryable network error. */
function networkError(message: string, cause?: unknown): Error {
  return Object.assign(new Error(`Network error: ${message}`), { name: 'NetworkError', cause });
}

function contentTypeOf(headers: Record<string, string>): string | undefined {
  const name = Object.keys(headers).find(h => h.toLowerCase() === 'content-type');
  return name ? headers[name] : undefined;
}

// Set by the transport itself; passing them explicitly is rejected on some platforms.
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'connection', 'expect']);

/** RFC 3986 encoding, matching how the SDK signs query parameters. */
function escapeUri(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function buildUrl(request: SdkHttpRequest): string {
  const port = request.port ? `:${request.port}` : '';
  const parts: string[] = [];
  for (const key of Object.keys(request.query ?? {}).sort()) {
    const value = request.query![key];
    if (value === null || value === undefined) {
      parts.push(escapeUri(key));
    } else if (Array.isArray(value)) {
      for (const v of value) parts.push(`${escapeUri(key)}=${escapeUri(v)}`);
    } else {
      parts.push(`${escapeUri(key)}=${escapeUri(value)}`);
    }
  }
  const query = parts.length > 0 ? `?${parts.join('&')}` : '';
  return `${request.protocol}//${request.hostname}${port}${request.path}${query}`;
}

async function toRequestBody(body: unknown): Promise<string | ArrayBuffer | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof ArrayBuffer) return body;
  if (ArrayBuffer.isView(body)) {
    const view = body as ArrayBufferView;
    return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) return body.arrayBuffer();
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
    return new Response(body).arrayBuffer();
  }
  throw new Error(`Unsupported request body type: ${Object.prototype.toString.call(body)}`);
}

export class ObsidianHttpHandler {
  // The SDK reads this to merge per-request handler options; nothing to configure.
  metadata = { handlerProtocol: 'http/1.1' };

  constructor(private timeoutMs: (bodyBytes: number) => number = defaultTimeoutMs) {}

  async handle(
    request: SdkHttpRequest,
    options: { abortSignal?: { aborted: boolean; addEventListener?: (type: 'abort', fn: () => void) => void } } = {}
  ): Promise<{ response: SdkHttpResponse }> {
    if (options.abortSignal?.aborted) {
      throw Object.assign(new Error('Request aborted'), { name: 'AbortError' });
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (!FORBIDDEN_HEADERS.has(name.toLowerCase())) headers[name] = value;
    }

    const body = await toRequestBody(request.body);
    const bodyBytes = body === undefined ? 0 : typeof body === 'string' ? body.length : body.byteLength;
    // The Android size preflight always sends object GETs with If-Match.
    const androidDownload = Platform.isAndroidApp && request.method === 'GET'
      && Object.keys(headers).some(name => name.toLowerCase() === 'if-match');
    if (androidDownload && androidDownloadPending) {
      throw new AndroidDownloadError('An earlier Android download is still in progress. Run sync again once it finishes.');
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let result;
    try {
      const nativeRequest = requestUrl({
        url: buildUrl(request),
        method: request.method,
        headers,
        // Content-Type is part of the signature. Without an explicit
        // contentType, Obsidian mobile can send its own default for
        // ArrayBuffer bodies, and the upload fails with SignatureDoesNotMatch.
        contentType: contentTypeOf(headers),
        body,
        throw: false,
      });
      if (androidDownload) {
        androidDownloadPending = true;
        const release = () => { androidDownloadPending = false; };
        void nativeRequest.then(release, release);
      }
      result = await Promise.race([
        nativeRequest,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(networkError(`no response after ${Math.round(this.timeoutMs(bodyBytes) / 1000)}s`)), this.timeoutMs(bodyBytes));
          options.abortSignal?.addEventListener?.('abort', () =>
            reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' })));
        }),
      ]);
    } catch (error: any) {
      if (error?.name === 'NetworkError' || error?.name === 'AbortError') throw error;
      // requestUrl rejects with plain Errors such as "net::ERR_CONNECTION_REFUSED".
      throw networkError(error?.message ?? String(error), error);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    const responseHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(result.headers ?? {})) {
      responseHeaders[name.toLowerCase()] = String(value);
    }

    // A web ReadableStream, like the SDK's own fetch handler returns: its
    // response-checksum validation rejects Blob bodies. HEAD has no body.
    const buffer = request.method === 'HEAD' ? new ArrayBuffer(0) : (result.arrayBuffer ?? new ArrayBuffer(0));
    return {
      response: {
        statusCode: result.status,
        headers: responseHeaders,
        body: new Response(buffer).body,
      },
    };
  }

  updateHttpClientConfig(): void {}

  httpHandlerConfigs(): Record<string, never> {
    return {};
  }

  destroy(): void {}
}
