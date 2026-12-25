import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pLimit from 'p-limit';
import type { ParsedStream, Subtitle, UserData } from '../db/schemas.js';
import { constants, ExtrasParser } from '../utils/index.js';
import type { MkvHeader } from './extract.js';
import { rememberEmbeddedStreams } from './inject.js';
import type { MkvTrack } from './matroska.js';
import { listOpenedStreamSubtitles, type OpenedRequest } from './opened.js';
import { decodeEmbeddedSubsPayload } from './payload.js';
import {
  playbackKey,
  playbackMemory,
  type PlaybackMemory,
} from './playback-memory.js';
import type { EmbeddedSubsDeps } from './service.js';
import { singleFlight } from './single-flight.js';

const BASE_URL = 'https://aio.example.com';
const API_KEY = 'rd-key';
const ID = 'tt1:1:2';
const FILENAME = 'Show.S01E02.mkv';
const TARGET = 'https://aio.example.com/playback/abc';

const file = new Uint8Array(
  readFileSync(
    fileURLToPath(new URL('./fixtures/fixture.mkv', import.meta.url))
  )
);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function userData(over: Record<string, unknown> = {}): UserData {
  return {
    embeddedSubtitles: true,
    preferredSubtitles: ['Spanish'],
    services: [
      {
        id: constants.REALDEBRID_SERVICE,
        enabled: true,
        credentials: { apiKey: API_KEY },
      },
    ],
    ...over,
  } as unknown as UserData;
}

function request(over: Partial<OpenedRequest> = {}): OpenedRequest {
  return {
    userData: userData(),
    id: ID,
    filename: FILENAME,
    baseUrl: BASE_URL,
    ...over,
  };
}

function text(
  number: number,
  language: string,
  over: Partial<MkvTrack> = {}
): MkvTrack {
  return {
    number,
    kind: 'subtitle',
    codecId: 'S_TEXT/UTF8',
    language,
    forced: false,
    ...over,
  };
}

/** The real memory over a map. */
function emptyMemory(): PlaybackMemory {
  const store = new Map<string, string>();
  return playbackMemory({
    get: async (key) => store.get(key),
    set: async (key, value) => void store.set(key, value),
  });
}

async function rememberedMemory(): Promise<PlaybackMemory> {
  const memory = emptyMemory();
  await memory.remember(playbackKey(API_KEY, ID), { [FILENAME]: TARGET });
  return memory;
}

interface SpyDeps extends EmbeddedSubsDeps {
  /** Targets resolved, one per listing or extraction. */
  resolved: string[];
  /** Cache keys of the extractions asked for. */
  extractions: string[];
}

/** Every target is one RD file; extractions are recorded instead of run. */
function testDeps(over: Partial<EmbeddedSubsDeps> = {}): SpyDeps {
  const resolved: string[] = [];
  const extractions: string[] = [];
  const headers = new Map<string, MkvHeader>();
  return {
    resolved,
    extractions,
    resolveTarget: async (url) => {
      resolved.push(url);
      return 'https://x1.download.real-debrid.com/d/FILE/f.mkv';
    },
    openReader: () => ({
      read: async (start, length) => file.slice(start, start + length),
    }),
    cache: {
      fetch: async (key) => {
        extractions.push(key);
        return '';
      },
    },
    limit: pLimit(2),
    maxExtractions: 2,
    headers: singleFlight<MkvHeader>({
      getAsync: async (key) => headers.get(key),
      set: (key, header) => void headers.set(key, header),
    }),
    headerLimit: pLimit(4),
    noticeAfterMs: 5_000,
    ...over,
  };
}

/** Deps whose file holds `tracks`. */
function depsWithTracks(...tracks: MkvTrack[]): SpyDeps {
  const header = { segmentStart: 0, timecodeScaleNs: 1_000_000, tracks };
  return testDeps({ headers: { fetch: async () => header } });
}

const embeddedSubtitlesOfOpenedStream = async (
  ...args: Parameters<typeof listOpenedStreamSubtitles>
) => (await listOpenedStreamSubtitles(...args)).entries;

const langs = (entries: Subtitle[]) => entries.map((e) => e.lang);

function payloadOf(entry: Subtitle) {
  const [payload, name] = entry.url
    .slice(`${BASE_URL}/api/v1/debrid/subtitles/`.length)
    .split('/');
  return { name, payload: decodeEmbeddedSubsPayload(payload) };
}

describe('embedded subtitles of the opened stream', () => {
  it('oneEntryPerTrackOfTheOpenedFile', async () => {
    const entries = await embeddedSubtitlesOfOpenedStream(
      request(),
      depsWithTracks(text(3, 'spa'), text(4, 'eng'), text(5, 'fre')),
      await rememberedMemory()
    );
    assert.deepEqual(langs(entries), ['spa', 'eng', 'fra']);
    assert.deepEqual(
      entries.map((e) => e.id),
      ['embedded-spa', 'embedded-eng', 'embedded-fra']
    );
  });

  it('mainEntryUsesTheV1Payload', async () => {
    const [entry] = await embeddedSubtitlesOfOpenedStream(
      request(),
      depsWithTracks(text(3, 'spa')),
      await rememberedMemory()
    );
    assert.deepEqual(payloadOf(entry), {
      name: 'spa.srt',
      payload: {
        target: TARGET,
        iso6392: 'spa',
        name: 'Spanish',
        apiKey: API_KEY,
      },
    });
  });

  it('variantEntryIsItsOwnGroupAndNamesItsTrack', async () => {
    const entries = await embeddedSubtitlesOfOpenedStream(
      request(),
      depsWithTracks(text(3, 'spa'), text(7, 'spa', { name: 'Latino' })),
      await rememberedMemory()
    );
    const group = 'Spanish – Latino (embedded)';
    assert.deepEqual(langs(entries), ['spa', group]);
    assert.equal(entries[1].id, 'embedded-t7');
    assert.deepEqual(payloadOf(entries[1]), {
      name: 't7.srt',
      payload: {
        target: TARGET,
        iso6392: 'spa',
        name: group,
        apiKey: API_KEY,
        track: 7,
      },
    });
  });

  it('aTrackOfUnknownLanguageIsListedAsUndetermined', async () => {
    const [entry] = await embeddedSubtitlesOfOpenedStream(
      request(),
      depsWithTracks(text(3, 'und')),
      await rememberedMemory()
    );
    assert.equal(entry.lang, 'Unknown – 1 (embedded)');
    assert.equal(payloadOf(entry).payload.iso6392, 'und');
  });

  it('aLanguageTheUserDidNotPreferIsStillListed', async () => {
    const entries = await embeddedSubtitlesOfOpenedStream(
      request({ userData: userData({ preferredSubtitles: ['Spanish'] }) }),
      depsWithTracks(text(3, 'fre')),
      await rememberedMemory()
    );
    assert.deepEqual(langs(entries), ['fra']);
  });

  it('noFilenameNoEntries', async () => {
    const deps = depsWithTracks(text(3, 'spa'));
    const memory = await rememberedMemory();
    assert.deepEqual(
      await embeddedSubtitlesOfOpenedStream(
        request({ filename: undefined }),
        deps,
        memory
      ),
      []
    );
    assert.deepEqual(deps.resolved, []);
  });

  it('notRememberedNoEntries', async () => {
    const deps = depsWithTracks(text(3, 'spa'));
    const memory = await rememberedMemory();
    for (const over of [{ filename: 'Other.mkv' }, { id: 'tt1:1:3' }]) {
      assert.deepEqual(
        await embeddedSubtitlesOfOpenedStream(request(over), deps, memory),
        []
      );
    }
    assert.deepEqual(deps.resolved, []);
  });

  it('optionOffNoEntries', async () => {
    const deps = depsWithTracks(text(3, 'spa'));
    assert.deepEqual(
      await embeddedSubtitlesOfOpenedStream(
        request({ userData: userData({ embeddedSubtitles: false }) }),
        deps,
        await rememberedMemory()
      ),
      []
    );
    assert.deepEqual(deps.resolved, []);
  });

  it('aFileWithoutTextTracksGivesNoEntries', async () => {
    assert.deepEqual(
      await embeddedSubtitlesOfOpenedStream(
        request(),
        depsWithTracks(text(3, 'spa', { codecId: 'S_HDMV/PGS' })),
        await rememberedMemory()
      ),
      []
    );
  });

  it('aHeaderThatFailsGivesNoEntries', async () => {
    const deps = testDeps({
      openReader: () => ({
        read: async () => Promise.reject(new Error('network down')),
      }),
    });
    assert.deepEqual(
      await embeddedSubtitlesOfOpenedStream(
        request(),
        deps,
        await rememberedMemory()
      ),
      []
    );
  });

  it('aFailureBeforeTheListingStartsGivesNoEntries', async () => {
    const broken = userData();
    Object.defineProperty(broken, 'services', {
      get: () => {
        throw new Error('broken config');
      },
    });
    assert.deepEqual(
      await embeddedSubtitlesOfOpenedStream(
        request({ userData: broken }),
        depsWithTracks(text(3, 'spa')),
        await rememberedMemory()
      ),
      []
    );
  });

  it('aFailureAfterTheBudgetIsHandled', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const deps = testDeps({
        openReader: () => ({
          read: async () => {
            await sleep(40);
            throw new Error('network down');
          },
        }),
      });
      assert.deepEqual(
        await embeddedSubtitlesOfOpenedStream(
          request({ budgetMs: 10 }),
          deps,
          await rememberedMemory()
        ),
        []
      );
      await sleep(80);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('givesUpAfterTheBudgetAndTheLateHeaderIsReadyForTheNextRequest', async () => {
    let reads = 0;
    let open = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    const deps = testDeps({
      openReader: () => ({
        read: async (start, length) => {
          reads++;
          await opened;
          return file.slice(start, start + length);
        },
      }),
    });
    const memory = await rememberedMemory();
    assert.deepEqual(
      await embeddedSubtitlesOfOpenedStream(
        request({ budgetMs: 20 }),
        deps,
        memory
      ),
      []
    );
    assert.deepEqual(deps.extractions, []);

    open();
    await sleep(20);
    // The late header still starts the prewarm
    assert.equal(deps.extractions.length, 1);
    const readsBefore = reads;
    const entries = await embeddedSubtitlesOfOpenedStream(
      request(),
      deps,
      memory
    );
    assert.ok(langs(entries).includes('spa'));
    assert.equal(reads, readsBefore);
  });

  it('onlyAnExhaustedBudgetCountsAsTimedOut', async () => {
    const timedOut = async (
      fetch: EmbeddedSubsDeps['headers']['fetch'],
      budgetMs?: number
    ) =>
      (
        await listOpenedStreamSubtitles(
          request({ budgetMs }),
          testDeps({ headers: { fetch } }),
          await rememberedMemory()
        )
      ).timedOut;
    const header = { segmentStart: 0, timecodeScaleNs: 1_000_000, tracks: [] };
    // Settled at the end: a listing under way holds back every later prewarm
    let finish = (_header: MkvHeader) => {};
    const pending = new Promise<MkvHeader>((resolve) => (finish = resolve));
    assert.equal(await timedOut(() => pending, 10), true);
    finish(header);
    assert.equal(await timedOut(async () => header), false);
    assert.equal(
      await timedOut(() => Promise.reject(new Error('network down'))),
      false
    );
  });

  it('prewarmsTheMostPreferredLanguageTheFileHas', async () => {
    const deps = depsWithTracks(text(3, 'fre'), text(4, 'eng'));
    await embeddedSubtitlesOfOpenedStream(
      request({
        userData: userData({
          preferredSubtitles: ['Spanish', 'English', 'French'],
        }),
      }),
      deps,
      await rememberedMemory()
    );
    await sleep(5);
    assert.equal(deps.extractions.length, 1);
    assert.match(deps.extractions[0], /:FILE:eng$/);
  });

  it('noPreferredLanguageListsButDoesNotPrewarm', async () => {
    const deps = depsWithTracks(text(3, 'spa'));
    const entries = await embeddedSubtitlesOfOpenedStream(
      request({ userData: userData({ preferredSubtitles: [] }) }),
      deps,
      await rememberedMemory()
    );
    await sleep(5);
    assert.deepEqual(langs(entries), ['spa']);
    assert.deepEqual(deps.extractions, []);
  });

  it('filenameWithSpacesBracketsAndAccentsMatches', async () => {
    const filename = 'El señor de los anillos [4k 2160p][Cap.302].mkv';
    const memory = emptyMemory();
    const stream = {
      id: 's1',
      service: { id: constants.REALDEBRID_SERVICE, cached: true },
      url: TARGET,
      filename,
    } as unknown as ParsedStream;
    // Remembered by the listing itself, so both sides must agree on the key
    rememberEmbeddedStreams([stream], userData(), ID, BASE_URL, memory);

    for (const sent of [filename, encodeURIComponent(filename)]) {
      const extras = new ExtrasParser(`filename=${sent}&videoSize=9964324127`);
      assert.equal(extras.filename, filename);
      const entries = await embeddedSubtitlesOfOpenedStream(
        request({ filename: extras.filename }),
        depsWithTracks(text(3, 'spa')),
        memory
      );
      assert.deepEqual(langs(entries), ['spa']);
    }
  });
});
