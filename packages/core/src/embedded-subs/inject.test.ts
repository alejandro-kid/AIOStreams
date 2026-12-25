import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type {
  ParsedStream,
  StrictManifestResource,
  UserData,
} from '../db/schemas.js';
import { constants } from '../utils/index.js';
import {
  buildEmbeddedSubtitleUrl,
  embeddedSubsApiKey,
  firstEligiblePayload,
  MAX_REMEMBERED_STREAMS,
  prewarmEmbeddedSubtitles,
  rememberEmbeddedStreams,
  withEmbeddedSubtitlesResource,
} from './inject.js';
import { decodeEmbeddedSubsPayload } from './payload.js';
import {
  playbackKey,
  type PlaybackMemory,
  type PlaybackTargets,
} from './playback-memory.js';

const BASE_URL = 'https://aio.example.com';

function stream(over: Record<string, unknown> = {}): ParsedStream {
  return {
    id: 's1',
    service: { id: constants.REALDEBRID_SERVICE, cached: true },
    url: 'https://example.com/playback/abc',
    filename: 'Show.S01E01.mkv',
    ...over,
  } as unknown as ParsedStream;
}

function userData(over: Record<string, unknown> = {}): UserData {
  return {
    embeddedSubtitles: true,
    preferredSubtitles: ['Spanish'],
    services: [
      {
        id: constants.REALDEBRID_SERVICE,
        enabled: true,
        credentials: { apiKey: 'rd-key' },
      },
    ],
    ...over,
  } as unknown as UserData;
}

function spyMemory() {
  const calls: { key: string; targets: PlaybackTargets }[] = [];
  const memory: PlaybackMemory = {
    remember: async (key, targets) => {
      calls.push({ key, targets });
    },
    recall: async () => undefined,
  };
  return { memory, calls };
}

function list(
  streams: ParsedStream[],
  data: UserData = userData(),
  memory: PlaybackMemory = spyMemory().memory
): ParsedStream[] {
  return rememberEmbeddedStreams(streams, data, 'tt1:1:2', BASE_URL, memory);
}

describe('embedded subtitles listing', () => {
  it('buildsSubtitleUrl', () => {
    assert.equal(
      buildEmbeddedSubtitleUrl(BASE_URL, 'PAYLOAD', 'spa'),
      `${BASE_URL}/api/v1/debrid/subtitles/PAYLOAD/spa.srt`
    );
  });

  it('remembersEveryEligibleStreamByFilename', () => {
    const { memory, calls } = spyMemory();
    list(
      [
        stream({ url: 'https://example.com/a', filename: 'a.mkv' }),
        stream({ url: 'https://example.com/mp4', filename: 'c.mp4' }),
        stream({ url: 'https://example.com/b', filename: 'b.mkv' }),
      ],
      userData(),
      memory
    );
    assert.deepEqual(calls, [
      {
        key: playbackKey('rd-key', 'tt1:1:2'),
        targets: {
          'a.mkv': 'https://example.com/a',
          'b.mkv': 'https://example.com/b',
        },
      },
    ]);
  });

  it('theHighestRankedStreamWinsASharedFilename', () => {
    const { memory, calls } = spyMemory();
    list(
      [
        stream({ url: 'https://example.com/first' }),
        stream({ url: 'https://example.com/second' }),
      ],
      userData(),
      memory
    );
    assert.deepEqual(calls[0].targets, {
      'Show.S01E01.mkv': 'https://example.com/first',
    });
  });

  it('remembersOnlyTheFirstStreamsOfALongListing', () => {
    const { memory, calls } = spyMemory();
    const streams = Array.from({ length: 60 }, (_, i) =>
      stream({ url: `https://example.com/${i}`, filename: `${i}.mkv` })
    );
    const out = list(
      // Neither of the first two is an eligible stream with a filename
      [stream({ filename: 'a.mp4' }), stream({ filename: undefined })].concat(
        streams
      ),
      userData(),
      memory
    );
    assert.equal(MAX_REMEMBERED_STREAMS, 50);
    assert.deepEqual(
      calls[0].targets,
      Object.fromEntries(streams.slice(0, 50).map((s) => [s.filename, s.url]))
    );
    assert.equal(out.length, 62);
  });

  it('rememberedStreamsCarryNoBlindEntries', () => {
    const existing = { id: 'addon-1', url: 'https://x/1.srt', lang: 'eng' };
    const out = list([stream(), stream({ subtitles: [existing] })]);
    assert.equal(out[0].subtitles, undefined);
    assert.deepEqual(out[1].subtitles, [existing]);
  });

  it('aStreamWithoutFilenameKeepsTheBlindEntries', () => {
    const existing = { id: 'addon-1', url: 'https://x/1.srt', lang: 'eng' };
    const original = stream({ filename: undefined, subtitles: [existing] });
    const { memory, calls } = spyMemory();
    const out = list(
      [original],
      userData({ preferredSubtitles: ['Spanish', 'English'] }),
      memory
    );
    const subs = out[0].subtitles ?? [];
    assert.deepEqual(
      subs.map((s) => s.id),
      ['addon-1', 'embedded-spa', 'embedded-eng']
    );
    const spa = subs[1];
    assert.equal(spa.lang, 'spa');
    assert.equal(spa.label, 'Spanish (embedded)');
    assert.ok(spa.url.startsWith(`${BASE_URL}/api/v1/debrid/subtitles/`));
    assert.ok(spa.url.endsWith('/spa.srt'));
    assert.deepEqual(decodeEmbeddedSubsPayload(spa.url.split('/').at(-2)!), {
      target: original.url,
      iso6392: 'spa',
      name: 'Spanish',
      apiKey: 'rd-key',
    });
    // never mutated in place
    assert.equal(original.subtitles?.length, 1);
    assert.deepEqual(calls, []);
  });

  it('remembersWithoutPreferredLanguages', () => {
    const { memory, calls } = spyMemory();
    const nameless = stream({ filename: undefined });
    const out = list(
      [stream(), nameless],
      userData({ preferredSubtitles: [], preferredLanguages: [] }),
      memory
    );
    assert.equal(calls.length, 1);
    assert.equal(out[1], nameless);
  });

  it('nothingEligibleRemembersNothing', () => {
    const mp4 = stream({ id: 'mp4', filename: 'Show.S01E01.mp4' });
    const uncached = stream({
      id: 'uncached',
      service: { id: constants.REALDEBRID_SERVICE, cached: false },
    });
    const { memory, calls } = spyMemory();
    const out = list([mp4, uncached], userData(), memory);
    assert.equal(out[0], mp4);
    assert.equal(out[1], uncached);
    assert.deepEqual(calls, []);
  });

  it('offOrNoRdKeyReturnsTheSameArray', () => {
    const streams = [stream()];
    const before = structuredClone(streams);
    const disabled = {
      id: constants.REALDEBRID_SERVICE,
      enabled: false,
      credentials: { apiKey: 'rd-key' },
    };
    for (const data of [
      userData({ embeddedSubtitles: false }),
      userData({ services: [] }),
      userData({ services: [disabled] }),
    ]) {
      const { memory, calls } = spyMemory();
      assert.equal(list(streams, data, memory), streams);
      assert.equal(embeddedSubsApiKey(data), undefined);
      assert.deepEqual(calls, []);
    }
    assert.deepEqual(streams, before);
    assert.equal(embeddedSubsApiKey(userData()), 'rd-key');
  });

  it('aMemoryFailureDoesNotBreakTheListing', async () => {
    const streams = [stream()];
    const failures: PlaybackMemory['remember'][] = [
      async () => {
        throw new Error('down');
      },
      () => {
        throw new Error('down');
      },
    ];
    for (const remember of failures) {
      const out = list(streams, userData(), {
        remember,
        recall: async () => undefined,
      });
      assert.deepEqual(out, streams);
    }
    // an unhandled rejection would fail the test here
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('firstEligiblePayloadSkipsMp4', () => {
    const mp4 = stream({ url: 'https://example.com/mp4', filename: 'a.mp4' });
    const mkv = stream({ url: 'https://example.com/mkv' });
    assert.deepEqual(
      firstEligiblePayload(
        [mp4, mkv],
        userData({ preferredSubtitles: ['English', 'Spanish'] })
      ),
      {
        target: 'https://example.com/mkv',
        iso6392: 'eng',
        name: 'English',
        apiKey: 'rd-key',
      }
    );
    assert.equal(firstEligiblePayload([mp4], userData()), undefined);
  });

  it('prewarmWithoutEligibleStreamDoesNothing', () => {
    const mp4 = stream({ filename: 'a.mp4' });
    assert.doesNotThrow(() => prewarmEmbeddedSubtitles([], userData()));
    assert.doesNotThrow(() => prewarmEmbeddedSubtitles([mp4], userData()));
    assert.equal(firstEligiblePayload([mp4], userData()), undefined);
  });
});

describe('withEmbeddedSubtitlesResource', () => {
  const streamResource: StrictManifestResource = {
    name: 'stream',
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
  };

  it('addsSubtitlesWithTheStreamTypesAndPrefixes', () => {
    assert.deepEqual(
      withEmbeddedSubtitlesResource([streamResource], userData()),
      [
        streamResource,
        { name: 'subtitles', types: ['movie', 'series'], idPrefixes: ['tt'] },
      ]
    );
  });

  it('widensAnExistingSubtitlesResource', () => {
    const resources: StrictManifestResource[] = [
      { name: 'subtitles', types: ['movie'], idPrefixes: ['tt'] },
      {
        name: 'stream',
        types: ['movie', 'anime'],
        idPrefixes: ['tt', 'kitsu'],
      },
    ];
    const original = structuredClone(resources);
    assert.deepEqual(withEmbeddedSubtitlesResource(resources, userData()), [
      {
        name: 'subtitles',
        types: ['movie', 'anime'],
        idPrefixes: ['tt', 'kitsu'],
      },
      resources[1],
    ]);
    assert.deepEqual(resources, original);
  });

  it('clearsThePrefixesWhenEitherSideAcceptsAllIds', () => {
    const subtitles = { name: 'subtitles', types: ['movie'] };
    const prefixed = { ...subtitles, idPrefixes: ['tt'] };
    const openStream = { name: 'stream', types: ['movie'] };
    for (const resources of [
      [prefixed, openStream],
      [subtitles, streamResource],
    ]) {
      const [widened] = withEmbeddedSubtitlesResource(resources, userData());
      assert.equal(widened.idPrefixes, undefined);
    }
  });

  it('unchangedWhenTheOptionIsOffOrThereIsNoRdKey', () => {
    for (const data of [
      userData({ embeddedSubtitles: false }),
      userData({ services: [] }),
    ]) {
      assert.deepEqual(withEmbeddedSubtitlesResource([streamResource], data), [
        streamResource,
      ]);
    }
  });

  it('unchangedWithoutAStreamResource', () => {
    const resources = [{ name: 'meta', types: ['movie'], idPrefixes: ['tt'] }];
    assert.deepEqual(
      withEmbeddedSubtitlesResource(resources, userData()),
      resources
    );
  });
});
