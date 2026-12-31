import { mergeError } from './errors';
import type { MergeNetworkDiagnostic } from './types';

function integer(value: string): number | undefined {
  if (!/^\d+$/u.test(value)) return undefined;
  const result = Number(value);
  return Number.isSafeInteger(result) && result >= 0 ? result : undefined;
}

/** Only use a quoted strong tag or a canonical HTTP date for partial reads. */
export function rangeValidator(etag: string | null, modified: string | null): string | undefined {
  if (etag && /^"[\x21\x23-\x7e\x80-\xff]*"$/u.test(etag)) return etag;
  if (modified && modified.length === 29) {
    const time = Date.parse(modified);
    if (Number.isFinite(time) && new Date(time).toUTCString() === modified) return modified;
  }
  return undefined;
}

/** Keep non-range/HLS reads unchanged; never hand a sequential body to UrlSource. */
export function createStrictRangeFetch(
  fetchFn: typeof fetch,
  onResponse?: (diagnostic: MergeNetworkDiagnostic) => void,
): typeof fetch {
  const identities = new Map<
    string,
    { total: number; etag: string | null; modified: string | null }
  >();
  return async (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const range = headers.get('range');
    const requested = range?.match(/^bytes=(\d+)-(\d*)$/iu);
    const response = await fetchFn(input, init);
    if (range === null || !response.ok) return response;
    const requestStart = requested ? integer(requested[1]!) : undefined;
    const requestEnd = requested?.[2] ? integer(requested[2]) : undefined;
    const stop = () => {
      try {
        void response.body?.cancel().catch(() => undefined);
      } catch {
        // A synchronous cancellation failure must not hide the range error.
      }
    };
    if (response.status === 200) {
      stop();
      throw mergeError('RANGE_RESPONSE_INVALID', '来源未继续支持分段读取，需改用磁盘顺序暂存。', {
        reason: 'RANGE_UNSUPPORTED',
        stage: 'source-headers',
        retryable: true,
        network: {
          readMode: 'sequential',
          fallback: 'range-unavailable',
          responseStatus: 200,
          ...(requestStart == null ? {} : { requestStart }),
        },
      });
    }
    const match = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/iu);
    const start = match ? integer(match[1]!) : undefined;
    const end = match ? integer(match[2]!) : undefined;
    const total = match ? integer(match[3]!) : undefined;
    const lengthHeader = response.headers.get('content-length');
    const length = lengthHeader == null ? undefined : integer(lengthHeader);
    const url = input instanceof Request ? input.url : String(input);
    const previous = identities.get(url);
    const etag = response.headers.get('etag');
    const modified = response.headers.get('last-modified');
    const valid =
      response.status === 206 &&
      requestStart != null &&
      start === requestStart &&
      end != null &&
      total != null &&
      total > 0 &&
      end >= start &&
      end < total &&
      (requested?.[2] === '' || (requestEnd !== undefined && end <= requestEnd)) &&
      (lengthHeader == null || length === end - start + 1) &&
      (!previous ||
        (previous.total === total && previous.etag === etag && previous.modified === modified));
    if (!valid) {
      stop();
      throw mergeError(
        'RANGE_RESPONSE_INVALID',
        '来源的分段范围或资源版本发生变化，已停止随机读取。',
        {
          reason: 'RANGE_INVALID',
          stage: 'source-headers',
          retryable: true,
          network: {
            readMode: 'range',
            responseStatus: response.status,
            ...(requestStart == null ? {} : { requestStart }),
          },
        },
      );
    }
    if (previous && !rangeValidator(etag, modified)) {
      stop();
      throw mergeError('RANGE_RESPONSE_INVALID', '来源未提供跨分段一致性标记，需从零完整读取。', {
        reason: 'RANGE_UNSUPPORTED',
        stage: 'source-headers',
        retryable: true,
        network: {
          readMode: 'sequential',
          fallback: 'range-unavailable',
          responseStatus: 206,
          requestStart,
        },
      });
    }
    identities.set(url, { total, etag, modified });
    try {
      onResponse?.({
        readMode: 'range',
        responseStatus: 206,
        requestStart,
        responseStart: start,
        responseEnd: end,
        totalBytes: total,
      });
    } catch (error) {
      stop();
      throw error;
    }
    return response;
  };
}
