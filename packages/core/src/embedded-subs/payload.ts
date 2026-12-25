import { decryptString, encryptString } from '../utils/index.js';

export type EmbeddedSubsErrorCode =
  'BAD_PAYLOAD' | 'NOT_REAL_DEBRID' | 'SOURCE_UNAVAILABLE';

export class EmbeddedSubsError extends Error {
  constructor(
    public code: EmbeddedSubsErrorCode,
    message?: string
  ) {
    super(message ?? code);
    this.name = 'EmbeddedSubsError';
  }
}

/** What a subtitle URL carries; encrypted because `apiKey` is the user's RD key. */
export interface EmbeddedSubsPayload {
  target: string;
  iso6392: string;
  name: string;
  apiKey: string;
  /** Matroska track number (`MkvTrack.number`) to extract; absent means the first match. */
  track?: number;
}

/** `https://<x>.download.real-debrid.com/d/<ID>/<name>` -> `<ID>` */
export function parseRdDownloadId(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (!u.hostname.endsWith('.download.real-debrid.com')) return undefined;
    return /^\/d\/([^/]+)\//.exec(u.pathname)?.[1];
  } catch {
    return undefined;
  }
}

export function encodeEmbeddedSubsPayload(p: EmbeddedSubsPayload): string {
  const res = encryptString(JSON.stringify(p));
  if (!res.success || !res.data) {
    throw new EmbeddedSubsError('BAD_PAYLOAD', 'could not encrypt payload');
  }
  return res.data;
}

export function decodeEmbeddedSubsPayload(s: string): EmbeddedSubsPayload {
  const res = decryptString(s);
  if (!res.success || !res.data) throw new EmbeddedSubsError('BAD_PAYLOAD');
  let p: unknown;
  try {
    p = JSON.parse(res.data);
  } catch {
    throw new EmbeddedSubsError('BAD_PAYLOAD');
  }
  if (!isPayload(p)) throw new EmbeddedSubsError('BAD_PAYLOAD');
  const { target, iso6392, name, apiKey, track } = p;
  return track === undefined
    ? { target, iso6392, name, apiKey }
    : { target, iso6392, name, apiKey, track };
}

function isPayload(p: unknown): p is EmbeddedSubsPayload {
  const o = p as Partial<Record<keyof EmbeddedSubsPayload, unknown>> | null;
  return (
    typeof o?.target === 'string' &&
    typeof o.iso6392 === 'string' &&
    typeof o.name === 'string' &&
    typeof o.apiKey === 'string' &&
    (o.track === undefined ||
      (typeof o.track === 'number' &&
        Number.isInteger(o.track) &&
        o.track >= 1))
  );
}
