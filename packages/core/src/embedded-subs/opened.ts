import type { Subtitle, UserData } from '../db/schemas.js';
import { createLogger } from '../utils/index.js';
import { languageToIso6392 } from '../utils/languages.js';
import {
  describeTracks,
  preferredSubtitleLanguages,
  type TrackEntry,
} from './domain.js';
import {
  buildEmbeddedSubtitleUrl,
  embeddedSubsApiKey,
  sharedPlaybackMemory,
} from './inject.js';
import {
  EmbeddedSubsError,
  encodeEmbeddedSubsPayload,
  type EmbeddedSubsPayload,
} from './payload.js';
import { playbackKey, type PlaybackMemory } from './playback-memory.js';
import {
  defaultEmbeddedSubsDeps,
  listEmbeddedTracks,
  prewarmOpenedSubtitle,
  type EmbeddedSubsDeps,
} from './service.js';

const logger = createLogger('embedded-subs');

/** The TV was measured to wait at least this long for its subtitles. */
export const LISTING_BUDGET_MS = 8000;
const UNDETERMINED = 'und';

export interface OpenedRequest {
  userData: UserData;
  /** Content id, as the stream listing received it. */
  id: string;
  /** Name of the opened file, as the listing gave it. */
  filename?: string;
  baseUrl: string;
  /** How long the caller can wait; `LISTING_BUDGET_MS` by default. */
  budgetMs?: number;
}

export interface OpenedSubtitles {
  entries: Subtitle[];
  /** The file was still being read: a later request may find its entries. */
  timedOut: boolean;
}

/** `reason` says why there are no entries. */
interface Listing extends Partial<OpenedSubtitles> {
  entries: Subtitle[];
  reason?: string;
}

/** What every subtitle URL of one file shares. */
type OpenedFile = Pick<EmbeddedSubsPayload, 'target' | 'apiKey'>;

function trackPayload(
  file: OpenedFile,
  { track, languageName, iso6392, group }: TrackEntry
): EmbeddedSubsPayload {
  // A main track keeps the v1 payload, so it shares its cached extraction
  return group === undefined
    ? { ...file, iso6392: iso6392!, name: languageName }
    : {
        ...file,
        iso6392: languageToIso6392(languageName) ?? UNDETERMINED,
        name: group,
        track,
      };
}

function toSubtitle(
  file: OpenedFile,
  entry: TrackEntry,
  baseUrl: string
): Subtitle {
  const stem = entry.group === undefined ? entry.iso6392! : `t${entry.track}`;
  return {
    id: `embedded-${stem}`,
    lang: entry.group ?? entry.iso6392!,
    url: buildEmbeddedSubtitleUrl(
      baseUrl,
      encodeEmbeddedSubsPayload(trackPayload(file, entry)),
      stem
    ),
  };
}

/** Starts extracting the main track of the most preferred language the file has. */
function prewarmPreferred(
  file: OpenedFile,
  entries: TrackEntry[],
  userData: UserData,
  deps: EmbeddedSubsDeps
): void {
  for (const { iso6392 } of preferredSubtitleLanguages(userData)) {
    const entry = entries.find((e) => e.main && e.iso6392 === iso6392);
    if (entry) return prewarmOpenedSubtitle(trackPayload(file, entry), deps);
  }
}

async function listOpenedFile(
  { userData, id, baseUrl }: OpenedRequest,
  filename: string,
  apiKey: string,
  deps: EmbeddedSubsDeps = defaultEmbeddedSubsDeps(userData.ip),
  memory: PlaybackMemory = sharedPlaybackMemory()
): Promise<Listing> {
  const targets = await memory.recall(playbackKey(apiKey, id));
  const target =
    targets && Object.hasOwn(targets, filename) ? targets[filename] : undefined;
  if (!target) return { entries: [], reason: 'not remembered' };

  const file = { target, apiKey };
  const { tracks, extractable } = await listEmbeddedTracks(target, deps);
  if (!tracks.length) return { entries: [], reason: 'no text tracks' };
  // Dropped only once described: a main entry's URL serves its language's main
  // track, so no other track may take that place
  const listed = describeTracks(tracks).filter((entry) =>
    extractable.includes(entry.track)
  );
  if (!listed.length) return { entries: [], reason: 'no extractable tracks' };
  prewarmPreferred(file, listed, userData, deps);
  return { entries: listed.map((entry) => toSubtitle(file, entry, baseUrl)) };
}

/** Never the message: it could quote a signed URL. */
function failureReason(e: unknown): string {
  if (e instanceof EmbeddedSubsError) return e.code;
  return e instanceof Error ? e.name : typeof e;
}

/** `listing`, or nothing after `budgetMs`; the listing itself goes on. */
async function withinBudget(
  listing: Promise<Listing>,
  budgetMs: number
): Promise<Listing> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<Listing>((resolve) => {
    timer = setTimeout(
      () =>
        resolve({ entries: [], timedOut: true, reason: 'budget exhausted' }),
      budgetMs
    );
  });
  try {
    return await Promise.race([listing, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One entry per embedded text track of the opened file; never rejects, none when
 * it can't tell. A read that outlasts the budget goes on, so the next request
 * finds what it read cached.
 */
export async function listOpenedStreamSubtitles(
  request: OpenedRequest,
  deps?: EmbeddedSubsDeps,
  memory?: PlaybackMemory
): Promise<OpenedSubtitles> {
  // Around everything, as the caller answers with other addons' subtitles too
  try {
    const apiKey = embeddedSubsApiKey(request.userData);
    if (!apiKey || !request.filename) return { entries: [], timedOut: false };
    const startedAt = Date.now();
    // Caught here, not after the race: it may fail once the budget has answered
    const listing = listOpenedFile(
      request,
      request.filename,
      apiKey,
      deps,
      memory
    ).catch((e: unknown): Listing => ({
      entries: [],
      reason: failureReason(e),
    }));
    const {
      entries,
      timedOut = false,
      reason,
    } = await withinBudget(listing, request.budgetMs ?? LISTING_BUDGET_MS);
    logger.debug(
      { entries: entries.length, reason, durationMs: Date.now() - startedAt },
      'listed embedded subtitles of the opened stream'
    );
    return { entries, timedOut };
  } catch (e) {
    logger.debug(
      { reason: failureReason(e) },
      'could not list embedded subtitles of the opened stream'
    );
    return { entries: [], timedOut: false };
  }
}
