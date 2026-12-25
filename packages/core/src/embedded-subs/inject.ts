import type {
  ParsedStream,
  StrictManifestResource,
  Subtitle,
  UserData,
} from '../db/schemas.js';
import { constants, createLogger } from '../utils/index.js';
import {
  isEmbeddedSubsEligible,
  preferredSubtitleLanguages,
  type SubtitleLanguage,
} from './domain.js';
import {
  encodeEmbeddedSubsPayload,
  type EmbeddedSubsPayload,
} from './payload.js';
import {
  playbackKey,
  playbackMemory,
  type PlaybackMemory,
  type PlaybackTargets,
} from './playback-memory.js';
import { defaultEmbeddedSubsDeps, prewarmEmbeddedSubtitle } from './service.js';

const logger = createLogger('embedded-subs');

/** Bounds the record one listing writes: the cache behind it has no size limit. */
export const MAX_REMEMBERED_STREAMS = 50;

export function buildEmbeddedSubtitleUrl(
  baseUrl: string,
  payload: string,
  iso6392: string
): string {
  return `${baseUrl}/api/v1/debrid/subtitles/${payload}/${iso6392}.srt`;
}

function realDebridApiKey(userData: UserData): string | undefined {
  const apiKey = userData.services?.find(
    (s) => s.id === constants.REALDEBRID_SERVICE && s.enabled !== false
  )?.credentials?.apiKey;
  return typeof apiKey === 'string' ? apiKey : undefined;
}

function toPayload(
  stream: ParsedStream,
  language: SubtitleLanguage,
  apiKey: string
): EmbeddedSubsPayload {
  return {
    target: stream.url!,
    iso6392: language.iso6392,
    name: language.name,
    apiKey,
  };
}

/** RD key when the option is on and Real-Debrid is configured. */
export function embeddedSubsApiKey(userData: UserData): string | undefined {
  return userData.embeddedSubtitles ? realDebridApiKey(userData) : undefined;
}

/** Both sides' values; no prefixes (all ids) as soon as one side has none. */
function widened(
  subtitles: StrictManifestResource,
  stream: StrictManifestResource
): StrictManifestResource {
  return {
    ...subtitles,
    types: [...new Set([...subtitles.types, ...stream.types])],
    idPrefixes:
      subtitles.idPrefixes?.length && stream.idPrefixes?.length
        ? [...new Set([...subtitles.idPrefixes, ...stream.idPrefixes])]
        : undefined,
  };
}

/**
 * Declares `subtitles` for everything `stream` covers when embedded subtitles are
 * on, so the client asks for them even without a subtitle addon. Never mutates.
 */
export function withEmbeddedSubtitlesResource(
  resources: StrictManifestResource[],
  userData: UserData
): StrictManifestResource[] {
  const stream = resources.find((r) => r.name === 'stream');
  if (!stream || !embeddedSubsApiKey(userData)) return resources;
  if (!resources.some((r) => r.name === 'subtitles')) {
    return [...resources, { ...stream, name: 'subtitles' }];
  }
  return resources.map((r) =>
    r.name === 'subtitles' ? widened(r, stream) : r
  );
}

/** What the prewarm needs; undefined when the option can't apply. */
function prewarmInputs(
  userData: UserData
): { apiKey: string; languages: SubtitleLanguage[] } | undefined {
  const apiKey = embeddedSubsApiKey(userData);
  if (!apiKey) return undefined;
  const languages = preferredSubtitleLanguages(userData);
  return languages.length ? { apiKey, languages } : undefined;
}

/** v1 entries, one per preferred language, for a stream that can't be remembered. */
function withBlindEntries(
  stream: ParsedStream,
  languages: SubtitleLanguage[],
  apiKey: string,
  baseUrl: string
): ParsedStream {
  if (!languages.length) return stream;
  const tracks: Subtitle[] = languages.map((language) => ({
    id: `embedded-${language.iso6392}`,
    url: buildEmbeddedSubtitleUrl(
      baseUrl,
      encodeEmbeddedSubsPayload(toPayload(stream, language, apiKey)),
      language.iso6392
    ),
    lang: language.iso6392,
    label: `${language.name} (embedded)`,
  }));
  return { ...stream, subtitles: [...(stream.subtitles ?? []), ...tracks] };
}

let sharedMemory: PlaybackMemory | undefined;

/** The memory the stream listing writes and the subtitles request reads. */
export function sharedPlaybackMemory(): PlaybackMemory {
  return (sharedMemory ??= playbackMemory());
}

async function saveTargets(
  memory: PlaybackMemory,
  key: string,
  targets: PlaybackTargets
): Promise<void> {
  try {
    await memory.remember(key, targets);
  } catch (error) {
    // Only the error's name: its message could carry a key or a signed URL.
    logger.warn(
      { error: error instanceof Error ? error.name : typeof error },
      'could not remember listed streams'
    );
  }
}

/**
 * Remembers the first `MAX_REMEMBERED_STREAMS` eligible streams that have a
 * filename; an eligible stream without one keeps the v1 blind entries. Never
 * mutates, never throws, reads no file.
 */
export function rememberEmbeddedStreams(
  streams: ParsedStream[],
  userData: UserData,
  id: string,
  baseUrl: string,
  memory: PlaybackMemory = sharedPlaybackMemory()
): ParsedStream[] {
  const apiKey = embeddedSubsApiKey(userData);
  if (!apiKey) return streams;
  const languages = preferredSubtitleLanguages(userData);
  const targets = new Map<string, string>();
  const listed = streams.map((stream) => {
    if (!isEmbeddedSubsEligible(stream)) return stream;
    if (!stream.filename) {
      return withBlindEntries(stream, languages, apiKey, baseUrl);
    }
    // Streams arrive best first: the highest ranked one keeps a shared name.
    if (
      !targets.has(stream.filename) &&
      targets.size < MAX_REMEMBERED_STREAMS
    ) {
      targets.set(stream.filename, stream.url!);
    }
    return stream;
  });
  if (targets.size) {
    void saveTargets(
      memory,
      playbackKey(apiKey, id),
      Object.fromEntries(targets)
    );
  }
  return listed;
}

/** The track a prewarm should extract: first eligible stream, most preferred language. */
export function firstEligiblePayload(
  streams: ParsedStream[],
  userData: UserData
): EmbeddedSubsPayload | undefined {
  const inputs = prewarmInputs(userData);
  if (!inputs) return undefined;
  const stream = streams.find(isEmbeddedSubsEligible);
  return stream && toPayload(stream, inputs.languages[0], inputs.apiKey);
}

/** Fire-and-forget: starts extracting the most likely embedded subtitle; never throws. */
export function prewarmEmbeddedSubtitles(
  streams: ParsedStream[],
  userData: UserData
): void {
  try {
    const payload = firstEligiblePayload(streams, userData);
    if (payload) {
      prewarmEmbeddedSubtitle(payload, defaultEmbeddedSubsDeps(userData.ip));
    }
  } catch (error) {
    logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      'embedded subtitle prewarm failed'
    );
  }
}
