import { cuesToSrt } from '../jellyfin/subtitles.js';
import {
  blockText,
  cuesFromBlocks,
  isCueIndexComplete,
  isTextSubtitle,
  mainTrack,
} from './domain.js';
import { decodeFrame } from './frame-encoding.js';
import {
  elementBody,
  findBlock,
  parseCues,
  parseInfo,
  parseTracks,
  readSegmentLayout,
  type CueRef,
  type MkvTrack,
} from './matroska.js';

/** Port: reads `length` bytes of the media file starting at `start` (fewer at EOF). */
export interface RangeReader {
  read(start: number, length: number): Promise<Uint8Array>;
}

export type ExtractOutcome =
  | { kind: 'subtitles'; srt: string; lines: number }
  | { kind: 'no-language' }
  | { kind: 'incomplete-index'; durationMs?: number }
  /** The track's blocks are encrypted or compressed in a way this reader doesn't decode. */
  | { kind: 'unsupported-encoding'; durationMs?: number };

const HEAD_BYTES = 64 * 1024;
const ELEMENT_HEADER_BYTES = 16;
const BLOCK_WINDOW_BYTES = 4096 + 8;
// The window starts 5 bytes after cluster start + relative position
const BLOCK_WINDOW_SKIP = 5;
// A text line never comes near this; a bigger claim is a misread header
const MAX_BLOCK_BYTES = 256 * 1024;
// Real Cues of a 2 h film are ~150 KB; anything bigger is a corrupt header
const MAX_INDEX_ELEMENT_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMECODE_SCALE_NS = 1_000_000;

/** `tracks` is empty when the file isn't Matroska or has no Tracks element. */
export interface MkvHeader {
  segmentStart: number;
  cuesPosition?: number;
  timecodeScaleNs: number;
  durationMs?: number;
  tracks: MkvTrack[];
}

export type TrackSelector = { iso6392: string } | { track: number };

/** Body of the element at `position`: one 16-byte header read, then one body read. */
async function readElementBody(
  reader: RangeReader,
  position: number
): Promise<Uint8Array | undefined> {
  const header = await reader.read(position, ELEMENT_HEADER_BYTES);
  let body: { headerLength: number; size: number };
  try {
    body = elementBody(header);
  } catch {
    return undefined;
  }
  if (body.size > MAX_INDEX_ELEMENT_BYTES) return undefined;
  return reader.read(position + body.headerLength, body.size);
}

/** Body of the element at `position` if `head` holds all of it. */
function bodyInHead(
  head: Uint8Array,
  position: number
): Uint8Array | undefined {
  try {
    const { headerLength, size } = elementBody(head.subarray(position));
    const start = position + headerLength;
    return start + size <= head.length
      ? head.subarray(start, start + size)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Reads what says which tracks the file holds: Info and Tracks. */
export async function readHeader(reader: RangeReader): Promise<MkvHeader> {
  // Read failures propagate: only an unparsable head means "no tracks"
  const head = await reader.read(0, HEAD_BYTES);
  const none: MkvHeader = {
    segmentStart: 0,
    timecodeScaleNs: DEFAULT_TIMECODE_SCALE_NS,
    tracks: [],
  };
  let layout: ReturnType<typeof readSegmentLayout>;
  try {
    layout = readSegmentLayout(head);
  } catch {
    return none;
  }
  const { segmentStart, positions } = layout;
  if (positions.tracks === undefined) return none;

  const body = async (relative: number) =>
    bodyInHead(head, segmentStart + relative) ??
    (await readElementBody(reader, segmentStart + relative));
  const infoBody =
    positions.info === undefined ? undefined : await body(positions.info);
  const info = infoBody
    ? parseInfo(infoBody)
    : { timecodeScaleNs: DEFAULT_TIMECODE_SCALE_NS };
  const tracksBody = await body(positions.tracks);
  return {
    segmentStart,
    ...(positions.cues !== undefined && { cuesPosition: positions.cues }),
    ...info,
    tracks: tracksBody ? parseTracks(tracksBody) : [],
  };
}

/** The subtitle tracks that can be turned into SRT. */
export function textTracks(header: MkvHeader): MkvTrack[] {
  return header.tracks.filter(
    (t) => t.kind === 'subtitle' && isTextSubtitle(t.codecId)
  );
}

/** Why a track is refused before any of its lines is read. */
type Refusal = 'unsupported-encoding' | 'incomplete-index';

/** Body of the file's Cues; undefined when it has none or they can't be parsed. */
async function readCuesBody(
  reader: RangeReader,
  { segmentStart, cuesPosition }: MkvHeader
): Promise<Uint8Array | undefined> {
  return cuesPosition === undefined
    ? undefined
    : readElementBody(reader, segmentStart + cuesPosition);
}

/**
 * Where the lines of `track` are, or why it is refused. Listing and extraction
 * both decide here, so a listed track is never refused up front. `cuesBody` is
 * asked for only when the header doesn't settle it.
 */
async function trackCues(
  header: MkvHeader,
  track: MkvTrack,
  cuesBody: () => Promise<Uint8Array | undefined>
): Promise<CueRef[] | Refusal> {
  if (track.encoding?.kind === 'unsupported') return 'unsupported-encoding';
  const body = await cuesBody();
  if (!body) return 'incomplete-index';
  const cues = parseCues(body, track.number, header.timecodeScaleNs);
  return isCueIndexComplete(cues.length, header.durationMs)
    ? cues
    : 'incomplete-index';
}

/** The text tracks of `header` that extraction would not refuse up front. */
export async function extractableTextTracks(
  reader: RangeReader,
  header: MkvHeader
): Promise<MkvTrack[]> {
  let body: Promise<Uint8Array | undefined> | undefined;
  const cuesBody = () => (body ??= readCuesBody(reader, header));
  const extractable: MkvTrack[] = [];
  for (const track of textTracks(header)) {
    const cues = await trackCues(header, track, cuesBody);
    if (typeof cues !== 'string') extractable.push(track);
  }
  return extractable;
}

/**
 * Extracts one text subtitle track as SRT; reads are sequential. By language
 * it takes that language's main track. A `header` already read is not read again.
 */
export async function extractEmbeddedSubtitle(
  reader: RangeReader,
  select: TrackSelector,
  header?: MkvHeader
): Promise<ExtractOutcome> {
  const mkv = header ?? (await readHeader(reader));
  const track =
    'track' in select
      ? textTracks(mkv).find((t) => t.number === select.track)
      : mainTrack(textTracks(mkv), select.iso6392);
  if (!track) return { kind: 'no-language' };

  const duration = mkv.durationMs !== undefined && {
    durationMs: mkv.durationMs,
  };
  const cues = await trackCues(mkv, track, () => readCuesBody(reader, mkv));
  if (typeof cues === 'string') return { kind: cues, ...duration };

  const blocks: { timeMs: number; durationMs?: number; text: string }[] = [];
  for (const cue of cues) {
    const at =
      mkv.segmentStart +
      cue.clusterPosition +
      cue.relativePosition +
      BLOCK_WINDOW_SKIP;
    const find = async (length: number) =>
      findBlock(
        await reader.read(at, length),
        track.number,
        mkv.timecodeScaleNs
      );
    let block = await find(BLOCK_WINDOW_BYTES);
    // A block longer than the window is read again whole, never served cut
    if (block?.missingBytes) {
      const whole = BLOCK_WINDOW_BYTES + block.missingBytes;
      block = whole <= MAX_BLOCK_BYTES ? await find(whole) : undefined;
    }
    if (!block || block.missingBytes) continue;
    const frame = decodeFrame(track.encoding, block.payload);
    // A whole block that doesn't decode means the track isn't understood: no SRT with holes
    if (!frame) return { kind: 'unsupported-encoding', ...duration };
    blocks.push({
      timeMs: cue.timeMs,
      ...(block.durationMs !== undefined && { durationMs: block.durationMs }),
      text: blockText(track.codecId, frame),
    });
  }
  const subtitleCues = cuesFromBlocks(blocks);
  return {
    kind: 'subtitles',
    srt: cuesToSrt(subtitleCues),
    lines: subtitleCues.length,
  };
}
