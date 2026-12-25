import pLimit, { type LimitFunction } from 'p-limit';
import {
  parsePlaybackUrl,
  resolveExternalTarget,
  resolvePlaybackTarget,
} from '../main/failover.js';
import {
  Cache,
  createLogger,
  DiskBackedCache,
  getCacheFolder,
  getSimpleTextHash,
} from '../utils/index.js';
import { singleFlight, type SingleFlightCache } from './single-flight.js';
import {
  LOAD_FAILED_MESSAGE,
  messageSrt,
  noLanguageMessage,
  NOT_EXTRACTABLE_MESSAGE,
  NOTICE_AFTER_MS,
  noticeSrt,
} from './domain.js';
import {
  extractableTextTracks,
  extractEmbeddedSubtitle,
  readHeader,
  textTracks,
  type MkvHeader,
  type RangeReader,
} from './extract.js';
import { createHttpRangeReader } from './http-range.js';
import type { MkvTrack } from './matroska.js';
import {
  EmbeddedSubsError,
  parseRdDownloadId,
  type EmbeddedSubsPayload,
} from './payload.js';

const logger = createLogger('embedded-subs');

const MAX_CONCURRENT_EXTRACTIONS = 2;
// Header and index reads are small; the cap only protects Real-Debrid from bursts
const MAX_CONCURRENT_HEADER_READS = 4;
const MAX_CACHED_FILES = 500;
const FILE_TTL_SECONDS = 6 * 60 * 60;
const CACHE_MEM_BYTES = 8 * 1024 * 1024;
const CACHE_DISK_BYTES = 256 * 1024 * 1024;
const API_KEY_HASH_CHARS = 16;

export interface EmbeddedSubsDeps {
  resolveTarget(url: string): Promise<string | undefined>;
  openReader(url: string): RangeReader;
  cache: SingleFlightCache<string>;
  limit: LimitFunction;
  /** Size of `limit`. */
  maxExtractions: number;
  /** File headers by RD download id, shared by listings and extractions. */
  headers: SingleFlightCache<MkvHeader>;
  /** Numbers of the tracks that can be extracted, by RD download id. */
  extractable: SingleFlightCache<number[]>;
  /**
   * For header and index reads. Separate from `limit`, so a listing never waits
   * for an extraction.
   */
  headerLimit: LimitFunction;
  noticeAfterMs: number;
}

/** A prewarm that would have waited for the limiter; nothing ran, nothing is cached. */
class PrewarmSkipped extends Error {}

// On-demand requests and track listings from arrival to result, target resolution included
let requestsInFlight = 0;

/**
 * Listing-time prewarms are best effort: they start only on an idle limiter and with no
 * request under way, so they never queue, never pile up, and never get ahead
 * of the subtitle the user picks.
 */
function isIdle(limit: LimitFunction): boolean {
  return limit.activeCount + limit.pendingCount + requestsInFlight === 0;
}

/**
 * The prewarm of the file being watched may start next to another extraction, but
 * it never queues and, like any prewarm, holds back while a request is under way.
 */
function canPrewarmOpened({
  limit,
  maxExtractions,
}: EmbeddedSubsDeps): boolean {
  return (
    requestsInFlight === 0 &&
    limit.activeCount < maxExtractions &&
    limit.pendingCount === 0
  );
}

/** An expected outcome served as a message; thrown only so the cache doesn't keep it. */
class MessageOutcome extends Error {
  constructor(readonly srt: string) {
    super('message outcome');
  }
}

// Tail of the extractions queued per RD download id
const fileQueues = new Map<string, Promise<unknown>>();

/**
 * Runs `fn` after the extractions already queued for the same file: one Range
 * connection per file next to the video (spec §4.4). Waiting holds no global slot.
 */
function oneExtractionPerFile<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const previous = fileQueues.get(id);
  const run = previous ? previous.then(fn) : fn();
  const tail = run.catch(() => undefined);
  fileQueues.set(id, tail);
  void tail.then(() => {
    if (fileQueues.get(id) === tail) fileQueues.delete(id);
  });
  return run;
}

/** Resolves only the primary target, without the failover chain. */
export function resolveDirectUrl(
  clientIp?: string
): (url: string) => Promise<string | undefined> {
  return async (url) => {
    // Raw RD download links are already direct; probing them fails
    // (Content-Type application/force-download).
    if (parseRdDownloadId(url)) return url;
    const target = parsePlaybackUrl(url);
    return target
      ? resolvePlaybackTarget(target, { clientIp })
      : resolveExternalTarget(url, { clientIp });
  };
}

/** The direct link behind `target` and its RD download id. */
async function resolveFile(
  target: string,
  deps: EmbeddedSubsDeps
): Promise<{ direct: string; id: string }> {
  const direct = await deps.resolveTarget(target).catch(() => {
    // The cause is dropped: resolver errors may quote the signed URL
    throw new EmbeddedSubsError(
      'SOURCE_UNAVAILABLE',
      'the target could not be resolved'
    );
  });
  if (!direct) throw new EmbeddedSubsError('SOURCE_UNAVAILABLE');
  const id = parseRdDownloadId(direct);
  if (!id) throw new EmbeddedSubsError('NOT_REAL_DEBRID');
  return { direct, id };
}

/** A header with no tracks; thrown only so the cache doesn't keep it. */
class EmptyHeader extends Error {
  constructor(readonly header: MkvHeader) {
    super('empty header');
  }
}

/** `read`, failing without its cause: request errors may quote the signed URL. */
function orUnavailable<T>(read: Promise<T>, message: string): Promise<T> {
  return read.catch(() => {
    throw new EmbeddedSubsError('SOURCE_UNAVAILABLE', message);
  });
}

/**
 * The file's header, from the cache or one shared read. One without tracks is
 * not kept: it may come from an error page served in place of the file.
 */
function fileHeader(
  id: string,
  reader: RangeReader,
  deps: EmbeddedSubsDeps
): Promise<MkvHeader> {
  const read = async () => {
    const header = await orUnavailable(
      readHeader(reader),
      'the file header could not be read'
    );
    if (header.tracks.length === 0) throw new EmptyHeader(header);
    return header;
  };
  return deps.headers
    .fetch(id, () => deps.headerLimit(read))
    .catch((e: unknown) => {
      if (e instanceof EmptyHeader) return e.header;
      throw e;
    });
}

/** No track can be extracted; thrown only so the cache doesn't keep it. */
class NothingExtractable extends Error {}

/**
 * Numbers of the extractable tracks, from the cache or one shared index read. An
 * empty result is not kept: a bad response would hide the file's subtitles.
 */
function extractableTracks(
  id: string,
  reader: RangeReader,
  header: MkvHeader,
  deps: EmbeddedSubsDeps
): Promise<number[]> {
  const read = async () => {
    const tracks = await orUnavailable(
      extractableTextTracks(reader, header),
      'the file index could not be read'
    );
    if (tracks.length === 0) throw new NothingExtractable();
    return tracks.map((t) => t.number);
  };
  return deps.extractable
    .fetch(id, () => deps.headerLimit(read))
    .catch((e: unknown) => {
      if (e instanceof NothingExtractable) return [];
      throw e;
    });
}

export interface EmbeddedTracks {
  /** Every text track, in file order: what `describeTracks` must see. */
  tracks: MkvTrack[];
  /** Track numbers that can be extracted. */
  extractable: number[];
}

/**
 * Text tracks of the file behind `target`; rejects with EmbeddedSubsError when
 * it can't be reached. Never waits for an extraction. A caller may stop
 * waiting: the reads go on and their results stay cached.
 */
export async function listEmbeddedTracks(
  target: string,
  deps: EmbeddedSubsDeps
): Promise<EmbeddedTracks> {
  requestsInFlight++;
  try {
    const { direct, id } = await resolveFile(target, deps);
    const reader = deps.openReader(direct);
    const header = await fileHeader(id, reader, deps);
    const tracks = textTracks(header);
    if (tracks.length === 0) return { tracks, extractable: [] };
    return {
      tracks,
      extractable: await extractableTracks(id, reader, header, deps),
    };
  } finally {
    requestsInFlight--;
  }
}

/** The SRT for `payload`, from the cache or one shared extraction. */
async function loadEmbeddedSubtitle(
  payload: EmbeddedSubsPayload,
  deps: EmbeddedSubsDeps,
  mode: 'request' | 'prewarm' | 'opened' = 'request'
): Promise<string> {
  const { direct, id } = await resolveFile(payload.target, deps);
  const { iso6392, track } = payload;

  const key = `${getSimpleTextHash(payload.apiKey).slice(0, API_KEY_HASH_CHARS)}:${id}:${track === undefined ? iso6392 : `t${track}`}`;
  const extract = () =>
    oneExtractionPerFile(id, () =>
      deps.limit(async () => {
        const reader = deps.openReader(direct);
        // Read while holding the slot, so the limiter and the file queue show
        // this extraction from its start to the prewarm checks
        const header = await fileHeader(id, reader, deps);
        const outcome = await extractEmbeddedSubtitle(
          reader,
          track === undefined ? { iso6392 } : { track },
          header
        );
        switch (outcome.kind) {
          case 'no-language':
            throw new MessageOutcome(
              messageSrt(noLanguageMessage(payload.name))
            );
          case 'incomplete-index':
          case 'unsupported-encoding':
            throw new MessageOutcome(
              messageSrt(NOT_EXTRACTABLE_MESSAGE, outcome.durationMs)
            );
          case 'subtitles':
            // Every block window failed: a transient read problem, not an empty track
            if (outcome.lines === 0) {
              throw new EmbeddedSubsError(
                'SOURCE_UNAVAILABLE',
                'no subtitle line could be read'
              );
            }
            return outcome.srt;
        }
      })
    );

  if (mode !== 'request') {
    // Checked again here: the limiter may have filled up while the target resolved.
    // A file with an extraction queued is skipped too, so a prewarm never sits
    // between a request and the next one for that file.
    return deps.cache.fetch(key, async () => {
      const canStart =
        mode === 'opened' ? canPrewarmOpened(deps) : isIdle(deps.limit);
      if (!canStart || fileQueues.has(id)) throw new PrewarmSkipped();
      return extract();
    });
  }
  return deps.cache.fetch(key, extract).catch((e: unknown) => {
    // Joined a prewarm that was skipped: run the extraction for this request
    if (e instanceof PrewarmSkipped) return deps.cache.fetch(key, extract);
    throw e;
  });
}

/** Never rejects: messages and failures become a one-cue SRT. */
function loadOrMessage(
  payload: EmbeddedSubsPayload,
  deps: EmbeddedSubsDeps
): Promise<string> {
  requestsInFlight++;
  return loadEmbeddedSubtitle(payload, deps)
    .catch((e: unknown) => {
      if (e instanceof MessageOutcome) return e.srt;
      logFailure(payload, e);
      return messageSrt(LOAD_FAILED_MESSAGE);
    })
    .finally(() => requestsInFlight--);
}

function logFailure(payload: EmbeddedSubsPayload, e: unknown): void {
  // Resolver errors may quote the signed URL: log only what kind of failure it was
  logger.debug(
    {
      lang: payload.iso6392,
      reason:
        e instanceof EmbeddedSubsError
          ? e.code
          : e instanceof Error
            ? e.name
            : typeof e,
    },
    'embedded subtitle extraction failed'
  );
}

/**
 * The SRT for `payload`. A slow extraction answers with the notice after
 * `noticeAfterMs` and keeps running, so a later request finds it cached.
 */
export async function serveEmbeddedSubtitle(
  payload: EmbeddedSubsPayload,
  deps: EmbeddedSubsDeps
): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const notice = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(noticeSrt()), deps.noticeAfterMs);
  });
  try {
    return await Promise.race([loadOrMessage(payload, deps), notice]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Starts the extraction in the background so the first request finds it ready.
 * Skipped, before resolving the target, unless the limiter is idle.
 */
export function prewarmEmbeddedSubtitle(
  payload: EmbeddedSubsPayload,
  deps: EmbeddedSubsDeps
): void {
  if (isIdle(deps.limit)) startPrewarm(payload, deps, 'prewarm');
}

/**
 * Prewarm for the file being watched: starts when an extraction slot is free and
 * no request is under way, never queues.
 */
export function prewarmOpenedSubtitle(
  payload: EmbeddedSubsPayload,
  deps: EmbeddedSubsDeps
): void {
  if (canPrewarmOpened(deps)) startPrewarm(payload, deps, 'opened');
}

function startPrewarm(
  payload: EmbeddedSubsPayload,
  deps: EmbeddedSubsDeps,
  mode: 'prewarm' | 'opened'
): void {
  loadEmbeddedSubtitle(payload, deps, mode).catch((e: unknown) => {
    if (e instanceof PrewarmSkipped || e instanceof MessageOutcome) return;
    logFailure(payload, e);
  });
}

/** What is known of each file, in memory. */
function fileCache<V>(name: string): SingleFlightCache<V> {
  const store = Cache.getInstance<string, V>(name, MAX_CACHED_FILES, 'memory');
  return singleFlight({
    getAsync: (id) => store.get(id),
    set: (id, value) => void store.set(id, value, FILE_TTL_SECONDS),
  });
}

let cache: SingleFlightCache<string> | undefined;
let headers: SingleFlightCache<MkvHeader> | undefined;
let extractable: SingleFlightCache<number[]> | undefined;
const limit = pLimit(MAX_CONCURRENT_EXTRACTIONS);
const headerLimit = pLimit(MAX_CONCURRENT_HEADER_READS);

export function defaultEmbeddedSubsDeps(clientIp?: string): EmbeddedSubsDeps {
  // Built on first use: the cache directory comes from app config
  cache ??= singleFlight(
    new DiskBackedCache<string>({
      name: 'embedded-subs',
      dir: getCacheFolder(),
      maxMemBytes: CACHE_MEM_BYTES,
      maxDiskBytes: CACHE_DISK_BYTES,
      serialize: (v) => Buffer.from(v, 'utf8'),
      deserialize: (b) => b.toString('utf8'),
      sizeOf: (v) => Buffer.byteLength(v, 'utf8'),
    })
  );
  headers ??= fileCache('embedded-subs-headers');
  extractable ??= fileCache('embedded-subs-extractable');
  return {
    resolveTarget: resolveDirectUrl(clientIp),
    openReader: (url) => createHttpRangeReader(url, { clientIp }),
    cache,
    limit,
    maxExtractions: MAX_CONCURRENT_EXTRACTIONS,
    headers,
    extractable,
    headerLimit,
    noticeAfterMs: NOTICE_AFTER_MS,
  };
}
