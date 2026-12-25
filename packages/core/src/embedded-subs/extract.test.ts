import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import {
  extractableTextTracks,
  extractEmbeddedSubtitle,
  readHeader,
  textTracks,
  type RangeReader,
} from './extract.js';

const file = new Uint8Array(
  readFileSync(
    fileURLToPath(new URL('./fixtures/fixture.mkv', import.meta.url))
  )
);

interface Probe extends RangeReader {
  calls: { start: number; length: number }[];
  maxInFlight: number;
}

function memoryReader(
  tweak: (start: number, length: number, bytes: Uint8Array) => Uint8Array = (
    _s,
    _l,
    b
  ) => b
): Probe {
  let inFlight = 0;
  const probe: Probe = {
    calls: [],
    maxInFlight: 0,
    async read(start, length) {
      probe.calls.push({ start, length });
      inFlight++;
      probe.maxInFlight = Math.max(probe.maxInFlight, inFlight);
      await new Promise((r) => setImmediate(r));
      inFlight--;
      const bytes = file.slice(start, Math.min(file.length, start + length));
      return tweak(start, length, bytes);
    },
  };
  return probe;
}

// Duration element (0x4489) holding a float64 of 2 h in ms.
function withTwoHourDuration(
  _s: number,
  length: number,
  bytes: Uint8Array
): Uint8Array {
  if (length === 4096 + 8) return bytes;
  for (let i = 0; i + 10 <= bytes.length; i++) {
    if (bytes[i] === 0x44 && bytes[i + 1] === 0x89 && bytes[i + 2] === 0x88) {
      new DataView(bytes.buffer, bytes.byteOffset + i + 3, 8).setFloat64(
        0,
        7_200_000
      );
    }
  }
  return bytes;
}

// Minimal EBML writer (sizes < 127) for a hand-built file with a zlib-compressed track.
const ebml = (id: number[], ...body: (number[] | Uint8Array)[]) => {
  const bytes = body.flatMap((b) => [...b]);
  return [...id, 0x80 | bytes.length, ...bytes];
};
const ascii = (s: string) => [...new TextEncoder().encode(s)];

/** A Segment with one zlib-compressed Spanish track holding `frames`, one SimpleBlock each. */
function zlibTrackFile(frames: Uint8Array[]): RangeReader {
  return zlibTracksFile([frames]);
}

/**
 * The same with one Spanish track per entry, numbered from 1. The tracks in
 * `bzlib` claim that compression, which the reader doesn't decode.
 */
function zlibTracksFile(
  framesByTrack: Uint8Array[][],
  bzlib: number[] = []
): RangeReader {
  const tracks = ebml(
    [0x16, 0x54, 0xae, 0x6b],
    ...framesByTrack.map((_, i) =>
      ebml(
        [0xae],
        ebml([0xd7], [i + 1]),
        ebml([0x83], [0x11]),
        ebml([0x86], ascii('S_TEXT/UTF8')),
        ebml([0x22, 0xb5, 0x9c], ascii('spa')),
        ebml(
          [0x6d, 0x80],
          ebml(
            [0x62, 0x40],
            ebml(
              [0x50, 0x34],
              ebml([0x42, 0x54], [bzlib.includes(i + 1) ? 1 : 0])
            )
          )
        )
      )
    )
  );
  const numbered = framesByTrack.flatMap((frames, i) =>
    frames.map((frame) => ({ track: i + 1, frame }))
  );
  const blocks = numbered.map(({ track, frame }) =>
    ebml([0xa3], [0x80 | track, 0, 0, 0], frame)
  );
  // Duration: a float32 of 1000 ticks, 1 s at the default scale
  const info = ebml(
    [0x15, 0x49, 0xa9, 0x66],
    ebml([0x44, 0x89], [0x44, 0x7a, 0, 0])
  );
  const seekHead = (infoAt: number, tracksAt: number, cuesAt: number) =>
    ebml(
      [0x11, 0x4d, 0x9b, 0x74],
      ebml(
        [0x4d, 0xbb],
        ebml([0x53, 0xab], [0x15, 0x49, 0xa9, 0x66]),
        ebml([0x53, 0xac], [infoAt])
      ),
      ebml(
        [0x4d, 0xbb],
        ebml([0x53, 0xab], [0x16, 0x54, 0xae, 0x6b]),
        ebml([0x53, 0xac], [tracksAt])
      ),
      ebml(
        [0x4d, 0xbb],
        ebml([0x53, 0xab], [0x1c, 0x53, 0xbb, 0x6b]),
        ebml([0x53, 0xac], [cuesAt])
      )
    );
  const cues = (blockOffsets: number[]) =>
    ebml(
      [0x1c, 0x53, 0xbb, 0x6b],
      ...blockOffsets.map((at, i) =>
        ebml(
          [0xbb],
          ebml([0xb3], [i]),
          // The reader skips 5 bytes after cluster + relative position
          ebml(
            [0xb7],
            ebml([0xf7], [numbered[i]!.track]),
            ebml([0xf1], [at - 5]),
            ebml([0xf0], [0])
          )
        )
      )
    );
  const infoAt = seekHead(0, 0, 0).length;
  const tracksAt = infoAt + info.length;
  const cuesAt = tracksAt + tracks.length;
  let at = cuesAt + cues(blocks.map(() => 0)).length;
  const offsets = blocks.map((b) => {
    const start = at;
    at += b.length;
    return start;
  });
  const bytes = new Uint8Array([
    // Segment with an 8-byte size
    ...[0x18, 0x53, 0x80, 0x67, 0x01, 0, 0, 0, 0, 0, 0x10, 0],
    ...seekHead(infoAt, tracksAt, cuesAt),
    ...info,
    ...tracks,
    ...cues(offsets),
    ...blocks.flat(),
  ]);
  return {
    read: async (start, length) => bytes.slice(start, start + length),
  };
}
/**
 * A Segment whose Info follows the SeekHead and whose Tracks comes after a Void
 * of `voidBytes`, to push it up to or past the end of the first read.
 */
function distantTracksFile(voidBytes: number): Probe {
  const uint24 = (n: number) => [n >> 16, (n >> 8) & 0xff, n & 0xff];
  const info = ebml(
    [0x15, 0x49, 0xa9, 0x66],
    ebml([0x44, 0x89], [0x44, 0x7a, 0, 0])
  );
  const tracks = ebml(
    [0x16, 0x54, 0xae, 0x6b],
    ebml(
      [0xae],
      ebml([0xd7], [1]),
      ebml([0x83], [0x11]),
      ebml([0x86], ascii('S_TEXT/UTF8')),
      ebml([0x22, 0xb5, 0x9c], ascii('spa'))
    )
  );
  // Void with a 4-byte size
  const voidElement = [
    0xec,
    0x10,
    ...uint24(voidBytes),
    ...new Array<number>(voidBytes).fill(0),
  ];
  const seekHead = (infoAt: number, tracksAt: number) =>
    ebml(
      [0x11, 0x4d, 0x9b, 0x74],
      ebml(
        [0x4d, 0xbb],
        ebml([0x53, 0xab], [0x15, 0x49, 0xa9, 0x66]),
        ebml([0x53, 0xac], uint24(infoAt))
      ),
      ebml(
        [0x4d, 0xbb],
        ebml([0x53, 0xab], [0x16, 0x54, 0xae, 0x6b]),
        ebml([0x53, 0xac], uint24(tracksAt))
      )
    );
  const infoAt = seekHead(0, 0).length;
  const tracksAt = infoAt + info.length + voidElement.length;
  const bytes = Uint8Array.from(
    [
      // Segment with an 8-byte size
      [0x18, 0x53, 0x80, 0x67, 0x01, 0, 0, 0, 0, 0x10, 0, 0],
      seekHead(infoAt, tracksAt),
      info,
      voidElement,
      tracks,
    ].flat()
  );
  const probe: Probe = {
    calls: [],
    maxInFlight: 0,
    async read(start, length) {
      probe.calls.push({ start, length });
      return bytes.slice(start, start + length);
    },
  };
  return probe;
}

const deflated = (text: string) =>
  new Uint8Array(deflateSync(new TextEncoder().encode(text)));

/** The fixture with a Cues element of unknown size, which the reader refuses. */
const oversizeCuesReader = () =>
  memoryReader((_s, length, bytes) => {
    const isCues =
      length === 16 && [0x1c, 0x53, 0xbb, 0x6b].every((b, i) => bytes[i] === b);
    if (!isCues) return bytes;
    // unknown-size marker: 8-byte vint with every value bit set
    return Uint8Array.from([
      0x1c, 0x53, 0xbb, 0x6b, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    ]);
  });

/** The fixture answering `replace(bytes)` to the read of the Cues body. */
function cuesBodyReader(replace: (bytes: Uint8Array) => Uint8Array): Probe {
  let isNext = false;
  return memoryReader((_s, length, bytes) => {
    if (isNext) {
      isNext = false;
      return replace(bytes);
    }
    isNext =
      length === 16 && [0x1c, 0x53, 0xbb, 0x6b].every((b, i) => bytes[i] === b);
    return bytes;
  });
}

/** The fixture answering an error page to every read past the head. */
const errorPageReader = () =>
  memoryReader((start, _l, bytes) =>
    start === 0 ? bytes : new Uint8Array(ascii('<html>Try again later</html>'))
  );

const extractableNumbers = async (reader: RangeReader) =>
  (await extractableTextTracks(reader, await readHeader(reader))).map(
    (t) => t.number
  );

describe('extractEmbeddedSubtitle', () => {
  it('rejectsOversizeIndexElement', async () => {
    const reader = oversizeCuesReader();
    const out = await extractEmbeddedSubtitle(reader, { iso6392: 'spa' });
    assert.equal(out.kind, 'incomplete-index');
    assert.ok(reader.calls.every((c) => c.length <= 8 * 1024 * 1024));
  });

  it('aBadCuesResponseIsStillHandledAsBefore', async () => {
    // Extraction uses the entries a cut index does hold; only a listing refuses it
    const cut = await extractEmbeddedSubtitle(
      cuesBodyReader((bytes) => bytes.slice(0, bytes.length - 1)),
      { iso6392: 'spa' }
    );
    assert.equal(cut.kind, 'subtitles');
    for (const reader of [
      errorPageReader(),
      cuesBodyReader(() => new Uint8Array(0)),
    ]) {
      const { kind } = await extractEmbeddedSubtitle(reader, {
        iso6392: 'spa',
      });
      assert.equal(kind, 'incomplete-index');
    }
  });

  it('extractsSpanishTrack', async () => {
    const out = await extractEmbeddedSubtitle(memoryReader(), {
      iso6392: 'spa',
    });
    assert.equal(out.kind, 'subtitles');
    if (out.kind !== 'subtitles') return;
    assert.equal(out.lines, 3);
    assert.match(out.srt, /00:00:01,000 --> 00:00:02,500\r?\nHola mundo/);
  });

  it('extractsAssTrackAsPlainText', async () => {
    const out = await extractEmbeddedSubtitle(memoryReader(), {
      iso6392: 'eng',
    });
    assert.equal(out.kind, 'subtitles');
    if (out.kind !== 'subtitles') return;
    assert.match(out.srt, /Hello\r?\nworld/);
    assert.ok(!out.srt.includes('{\\i1}'));
  });

  it('oneRequestPerLine', async () => {
    const reader = memoryReader();
    const out = await extractEmbeddedSubtitle(reader, { iso6392: 'spa' });
    assert.equal(out.kind, 'subtitles');
    if (out.kind !== 'subtitles') return;
    // head (holding Info and Tracks) + (header, body) for Cues, then one read per line
    assert.equal(reader.calls.length, 3 + out.lines);
    assert.equal(reader.maxInFlight, 1);
  });

  it('noLanguage', async () => {
    assert.deepEqual(
      await extractEmbeddedSubtitle(memoryReader(), { iso6392: 'ger' }),
      {
        kind: 'no-language',
      }
    );
  });

  it('readFailurePropagates', async () => {
    const failing: RangeReader = {
      read: () => Promise.reject(new Error('network down')),
    };
    await assert.rejects(
      extractEmbeddedSubtitle(failing, { iso6392: 'spa' }),
      /network down/
    );
  });

  it('incompleteIndex', async () => {
    const out = await extractEmbeddedSubtitle(
      memoryReader(withTwoHourDuration),
      { iso6392: 'spa' }
    );
    assert.deepEqual(out, { kind: 'incomplete-index', durationMs: 7_200_000 });
  });

  it('survivesBadBlock', async () => {
    let windows = 0;
    const reader = memoryReader((_s, length, bytes) => {
      if (length !== 4096 + 8) return bytes;
      return ++windows === 2 ? new Uint8Array(length).fill(0xff) : bytes;
    });
    const out = await extractEmbeddedSubtitle(reader, { iso6392: 'spa' });
    assert.equal(out.kind, 'subtitles');
    if (out.kind !== 'subtitles') return;
    assert.equal(out.lines, 2);
    assert.match(out.srt, /Hola mundo/);
    assert.match(out.srt, /Tercera/);
  });

  it('survivesTruncatedWindow', async () => {
    const reader = memoryReader((_s, length, bytes) =>
      length === 4096 + 8 ? new Uint8Array(0) : bytes
    );
    const out = await extractEmbeddedSubtitle(reader, { iso6392: 'spa' });
    assert.equal(out.kind, 'subtitles');
    if (out.kind === 'subtitles') assert.equal(out.lines, 0);
  });

  it('noTracksMeansNoLanguage', async () => {
    const out = await extractEmbeddedSubtitle(
      { read: async () => new Uint8Array(0) },
      { iso6392: 'spa' }
    );
    assert.deepEqual(out, { kind: 'no-language' });
  });

  it('reReadsABlockThatDoesNotFitTheWindow', async () => {
    // The first read of every block returns only its first 16 bytes
    const reader = memoryReader((_s, length, bytes) =>
      length === 4096 + 8 ? bytes.slice(0, 16) : bytes
    );
    const outcome = await extractEmbeddedSubtitle(reader, { iso6392: 'spa' });
    assert.equal(outcome.kind, 'subtitles');
    if (outcome.kind !== 'subtitles') return;
    assert.equal(outcome.lines, 3);
    assert.match(outcome.srt, /Hola mundo/);
    assert.match(outcome.srt, /Segunda línea/);
  });

  it('skipsALineWhoseBlockIsStillCutAfterTheReRead', async () => {
    const reader = memoryReader((_s, length, bytes) =>
      length >= 4096 + 8 && length < 60000 ? bytes.slice(0, 16) : bytes
    );
    const outcome = await extractEmbeddedSubtitle(reader, { iso6392: 'spa' });
    assert.deepEqual(outcome.kind === 'subtitles' && outcome.lines, 0);
  });

  it('extractsAZlibCompressedTrack', async () => {
    const outcome = await extractEmbeddedSubtitle(
      zlibTrackFile([deflated('Hola'), deflated('Adiós')]),
      { iso6392: 'spa' }
    );
    assert.equal(outcome.kind, 'subtitles');
    if (outcome.kind !== 'subtitles') return;
    assert.equal(outcome.lines, 2);
    assert.match(outcome.srt, /Hola/);
    assert.match(outcome.srt, /Adiós/);
  });

  it('aFrameThatCannotBeDecodedMakesTheTrackUnavailable', async () => {
    const outcome = await extractEmbeddedSubtitle(
      zlibTrackFile([deflated('Hola'), new Uint8Array([1, 2, 3])]),
      { iso6392: 'spa' }
    );
    assert.deepEqual(outcome, {
      kind: 'unsupported-encoding',
      durationMs: 1000,
    });
  });

  it('extractsTheTrackWithThatNumber', async () => {
    const reader = zlibTracksFile([
      [deflated('Principal')],
      [deflated('Comentarios')],
    ]);
    const outcome = await extractEmbeddedSubtitle(reader, { track: 2 });
    assert.equal(outcome.kind, 'subtitles');
    if (outcome.kind !== 'subtitles') return;
    assert.equal(outcome.lines, 1);
    assert.match(outcome.srt, /Comentarios/);
    assert.ok(!outcome.srt.includes('Principal'));
  });

  it('aTrackNumberThatIsNotATextSubtitleIsNoLanguage', async () => {
    for (const track of [1, 999]) {
      assert.deepEqual(
        await extractEmbeddedSubtitle(memoryReader(), { track }),
        { kind: 'no-language' }
      );
    }
  });

  it('aGivenHeaderIsNotReadAgain', async () => {
    const header = await readHeader(memoryReader());
    const reader = memoryReader();
    const outcome = await extractEmbeddedSubtitle(
      reader,
      { iso6392: 'spa' },
      header
    );
    assert.equal(outcome.kind, 'subtitles');
    assert.ok(reader.calls.every((c) => c.start !== 0));
  });
});

describe('extractableTextTracks', () => {
  it('aNormalFileListsEveryTextTrackAsExtractable', async () => {
    const reader = memoryReader();
    assert.deepEqual(await extractableNumbers(reader), [2, 3]);
    // Head, then the header and body of Cues, once for both tracks
    assert.equal(reader.calls.length, 3);
  });

  it('aTrackWithAnUnsupportedEncodingIsNotExtractable', async () => {
    const reader = zlibTracksFile([[deflated('A')], [deflated('B')]], [2]);
    assert.deepEqual(await extractableNumbers(reader), [1]);
  });

  it('aFileWithoutCuesHasNoExtractableTrack', async () => {
    const reader = distantTracksFile(100);
    assert.equal(textTracks(await readHeader(reader)).length, 1);
    assert.deepEqual(await extractableNumbers(reader), []);
  });

  it('aFileWhoseCuesAreTooBigHasNoExtractableTrack', async () => {
    assert.deepEqual(await extractableNumbers(oversizeCuesReader()), []);
  });

  it('aTrackWithASparseCueIndexIsNotExtractable', async () => {
    assert.deepEqual(
      await extractableNumbers(memoryReader(withTwoHourDuration)),
      []
    );
  });

  it('aCuesElementThatDidNotArriveWholeIsAFailedRead', async () => {
    const readers = [
      errorPageReader(),
      cuesBodyReader(() => new Uint8Array(0)),
      cuesBodyReader((bytes) => bytes.slice(0, bytes.length - 1)),
    ];
    for (const reader of readers) {
      await assert.rejects(extractableNumbers(reader), /Cues/);
    }
  });

  it('theCuesBodyIsWalkedOnceForAllTracks', async () => {
    // Each walk reads the first byte of the body once
    let walks = 0;
    const reader = cuesBodyReader(
      (bytes) =>
        new Proxy(bytes, {
          get(target, key) {
            if (key === '0') walks++;
            return Reflect.get(target, key, target);
          },
        })
    );
    assert.deepEqual(await extractableNumbers(reader), [2, 3]);
    assert.equal(walks, 1);
  });

  it('aFailedCuesReadPropagates', async () => {
    const header = await readHeader(memoryReader());
    await assert.rejects(
      extractableTextTracks(
        { read: () => Promise.reject(new Error('network down')) },
        header
      ),
      /network down/
    );
  });

  it('listingAndExtractionAgree', async () => {
    // Track 2 is refused by its encoding in one file, by its empty index in the other
    const files = [
      zlibTracksFile([[deflated('A')], [deflated('B')]], [2]),
      zlibTracksFile([[deflated('A')], []]),
    ];
    for (const reader of files) {
      const listed = await extractableNumbers(reader);
      assert.deepEqual(listed, [1]);
      for (const { number: track } of textTracks(await readHeader(reader))) {
        const { kind } = await extractEmbeddedSubtitle(reader, { track });
        const refused =
          kind === 'unsupported-encoding' || kind === 'incomplete-index';
        assert.equal(listed.includes(track), !refused, `track ${track}`);
      }
    }
  });

  it('listingAndExtractionByLanguageAgreeOnARefusedMainTrack', async () => {
    // Track 1 is the main Spanish one, which the v1 URL extracts by language
    const files = [
      {
        reader: zlibTracksFile([[deflated('A')], [deflated('B')]], [1]),
        kind: 'unsupported-encoding',
      },
      {
        reader: zlibTracksFile([[], [deflated('B')]]),
        kind: 'incomplete-index',
      },
    ];
    for (const { reader, kind } of files) {
      assert.deepEqual(await extractableNumbers(reader), [2]);
      const refused = { kind, durationMs: 1000 };
      assert.deepEqual(
        await extractEmbeddedSubtitle(reader, { iso6392: 'spa' }),
        refused
      );
      assert.deepEqual(
        await extractEmbeddedSubtitle(reader, { track: 1 }),
        refused
      );
    }
  });
});

describe('readHeader', () => {
  it('readHeaderListsEveryTrack', async () => {
    const header = await readHeader(memoryReader());
    assert.deepEqual(
      textTracks(header).map((t) => [t.number, t.language, t.name]),
      [
        [2, 'spa', undefined],
        [3, 'eng', undefined],
      ]
    );
  });

  it('readHeaderOfANonMatroskaFileHasNoTracks', async () => {
    // Fixed noise, so a failure can be reproduced
    const noise = Uint8Array.from(
      { length: 4096 },
      (_, i) => (i * 197 + 91) % 256
    );
    const header = await readHeader({
      read: async (start, length) => noise.slice(start, start + length),
    });
    assert.deepEqual(header.tracks, []);
  });

  it('readHeaderReusesTheHeadWhenItHoldsInfoAndTracks', async () => {
    const file = zlibTrackFile([deflated('Hola')]);
    let reads = 0;
    const header = await readHeader({
      read: (start, length) => {
        reads++;
        return file.read(start, length);
      },
    });
    assert.equal(header.durationMs, 1000);
    assert.equal(header.tracks.length, 1);
    assert.equal(reads, 1);
  });

  it('readHeaderReadsTracksThatTheHeadDoesNotHoldWhole', async () => {
    // The first size leaves Tracks straddling the 64 KB boundary, the second past it
    for (const voidBytes of [65_450, 70_000]) {
      const reader = distantTracksFile(voidBytes);
      const header = await readHeader(reader);
      assert.equal(header.durationMs, 1000);
      assert.deepEqual(
        textTracks(header).map((t) => [t.number, t.language]),
        [[1, 'spa']]
      );
      // Head, then Tracks' own header and body
      assert.equal(reader.calls.length, 3);
    }
  });
});
