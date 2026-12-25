import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pLimit from 'p-limit';
import { DiskBackedCache } from '../utils/index.js';
import { messageSrt, noticeSrt } from './domain.js';
import {
  extractEmbeddedSubtitle,
  readHeader,
  type MkvHeader,
  type RangeReader,
} from './extract.js';
import { EmbeddedSubsError, type EmbeddedSubsPayload } from './payload.js';
import {
  listEmbeddedTracks,
  prewarmEmbeddedSubtitle,
  prewarmOpenedSubtitle,
  serveEmbeddedSubtitle,
  type EmbeddedSubsDeps,
} from './service.js';
import { singleFlight } from './single-flight.js';

const file = new Uint8Array(
  readFileSync(
    fileURLToPath(new URL('./fixtures/fixture.mkv', import.meta.url))
  )
);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LOAD_FAILED = messageSrt("Couldn't load embedded subtitles");

function fixtureReader(
  beforeRead?: (call: number, start: number) => Promise<void>
): RangeReader {
  let call = 0;
  return {
    async read(start, length) {
      await (beforeRead?.(call++, start) ??
        new Promise((r) => setImmediate(r)));
      return file.slice(start, Math.min(file.length, start + length));
    },
  };
}

function payload(over: Partial<EmbeddedSubsPayload> = {}): EmbeddedSubsPayload {
  return {
    target: 'FILE1',
    iso6392: 'spa',
    name: 'Spanish',
    apiKey: 'key',
    ...over,
  };
}

/** A promise to hold work on, and the function that lets it go. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

/** Reads the header at once and holds every later read until `opened`. */
const heldAfterHeader = (opened: Promise<void>) => () =>
  fixtureReader((_call, start) => (start === 0 ? sleep(1) : opened));

function mapCache<V>() {
  const values = new Map<string, V>();
  return singleFlight<V>({
    getAsync: async (key) => values.get(key),
    set: (key, value) => void values.set(key, value),
  });
}

/** Real cache in a temp dir; every target resolves to an RD link carrying it as the download id. */
function testDeps(
  over: Partial<EmbeddedSubsDeps> & { reader?: () => RangeReader } = {}
): EmbeddedSubsDeps & { opened: string[] } {
  const opened: string[] = [];
  const { reader, ...rest } = over;
  return {
    opened,
    resolveTarget: async (url) =>
      `https://x1.download.real-debrid.com/d/${url}/f.mkv`,
    openReader: (url) => {
      opened.push(url);
      return (reader ?? (() => fixtureReader()))();
    },
    cache: singleFlight(
      new DiskBackedCache<string>({
        name: 'embedded-subs-test',
        dir: mkdtempSync(join(tmpdir(), 'embedded-subs-')),
        maxMemBytes: 1024 * 1024,
        maxDiskBytes: 0,
        serialize: (v) => Buffer.from(v, 'utf8'),
        deserialize: (b) => b.toString('utf8'),
        sizeOf: (v) => Buffer.byteLength(v, 'utf8'),
      })
    ),
    limit: pLimit(2),
    maxExtractions: 2,
    headers: mapCache<MkvHeader>(),
    extractable: mapCache<number[]>(),
    headerLimit: pLimit(4),
    noticeAfterMs: 5_000,
    ...rest,
  };
}

async function expectedSpanishSrt(): Promise<string> {
  const out = await extractEmbeddedSubtitle(fixtureReader(), {
    iso6392: 'spa',
  });
  assert.equal(out.kind, 'subtitles');
  return out.kind === 'subtitles' ? out.srt : '';
}

function importsOf(name: string): string[] {
  const src = readFileSync(
    fileURLToPath(new URL(`./${name}`, import.meta.url)),
    'utf8'
  );
  return [...src.matchAll(/^import[\s\S]*?from\s+'([^']+)'/gm)].map(
    (m) => m[1]
  );
}

describe('embedded subtitles service', () => {
  it('layerBoundaries', () => {
    const src = (name: string) =>
      readFileSync(
        fileURLToPath(new URL(`./${name}`, import.meta.url)),
        'utf8'
      );
    assert.deepEqual(importsOf('matroska.ts'), []);
    assert.doesNotMatch(src('matroska.ts'), /^import\b/m);
    const forbidden = [
      /http-range/,
      /service/,
      /grab-cache/,
      /makeRequest/,
      /express/,
      /main\//,
    ];
    for (const name of ['domain.ts', 'extract.ts']) {
      const imports = src(name).match(/^import[\s\S]*?from\s+'[^']+';/gm) ?? [];
      for (const statement of imports) {
        for (const pattern of forbidden) {
          assert.doesNotMatch(statement, pattern, `${name}: ${statement}`);
        }
      }
    }
    assert.deepEqual(
      importsOf('extract.ts').sort(),
      [
        '../jellyfin/subtitles.js',
        './domain.js',
        './frame-encoding.js',
        './matroska.js',
      ].sort()
    );
    assert.deepEqual(importsOf('payload.ts'), ['../utils/index.js']);
    assert.deepEqual(importsOf('http-range.ts'), [
      '../utils/index.js',
      './extract.js',
    ]);
  });

  it('servesExtractedSrt', async () => {
    const deps = testDeps();
    assert.equal(
      await serveEmbeddedSubtitle(payload(), deps),
      await expectedSpanishSrt()
    );
    // Second request is served from the cache
    assert.equal(
      await serveEmbeddedSubtitle(payload(), deps),
      await expectedSpanishSrt()
    );
    assert.equal(deps.opened.length, 1);
  });

  it('concurrentRequestsShareOneExtraction', async () => {
    const deps = testDeps();
    const [a, b] = await Promise.all([
      serveEmbeddedSubtitle(payload(), deps),
      serveEmbeddedSubtitle(payload(), deps),
    ]);
    const srt = await expectedSpanishSrt();
    assert.equal(a, srt);
    assert.equal(b, srt);
    assert.equal(deps.opened.length, 1);
  });

  it('slowExtractionReturnsNoticeThenResult', async () => {
    const deps = testDeps({
      noticeAfterMs: 50,
      reader: () => fixtureReader((call) => sleep(call === 0 ? 200 : 0)),
    });
    assert.equal(await serveEmbeddedSubtitle(payload(), deps), noticeSrt());
    await sleep(250);
    assert.equal(
      await serveEmbeddedSubtitle(payload(), deps),
      await expectedSpanishSrt()
    );
    assert.equal(deps.opened.length, 1);
  });

  it('backgroundFailureAfterNoticeIsHandled', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const deps = testDeps({
        noticeAfterMs: 20,
        reader: () => ({
          read: async () => {
            await sleep(60);
            throw new Error('network down');
          },
        }),
      });
      assert.equal(await serveEmbeddedSubtitle(payload(), deps), noticeSrt());
      await sleep(120);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('noLanguageIsNotCached', async () => {
    const deps = testDeps();
    const p = payload({ iso6392: 'ger', name: 'German' });
    const expected = messageSrt('No embedded subtitles in German');
    assert.equal(await serveEmbeddedSubtitle(p, deps), expected);
    assert.equal(await serveEmbeddedSubtitle(p, deps), expected);
    assert.equal(deps.opened.length, 2);
  });

  it('readerFailureIsNotCached', async () => {
    let fail = true;
    const deps = testDeps({
      reader: () =>
        fail
          ? { read: async () => Promise.reject(new Error('network down')) }
          : fixtureReader(),
    });
    assert.equal(await serveEmbeddedSubtitle(payload(), deps), LOAD_FAILED);
    fail = false;
    assert.equal(
      await serveEmbeddedSubtitle(payload(), deps),
      await expectedSpanishSrt()
    );
    assert.equal(deps.opened.length, 2);
  });

  it('trackWithoutReadableLinesIsAFailure', async () => {
    // Header and index reads succeed; every block window comes back empty
    const deps = testDeps({
      reader: () => {
        let call = 0;
        return {
          async read(start, length) {
            return start === 0 || call++ < 2
              ? file.slice(start, Math.min(file.length, start + length))
              : new Uint8Array(0);
          },
        };
      },
    });
    assert.equal(await serveEmbeddedSubtitle(payload(), deps), LOAD_FAILED);
    assert.equal(await serveEmbeddedSubtitle(payload(), deps), LOAD_FAILED);
    assert.equal(deps.opened.length, 2);
  });

  it('nonRdTargetGivesMessage', async () => {
    const deps = testDeps({
      resolveTarget: async () => 'https://example.com/file.mkv',
    });
    assert.equal(await serveEmbeddedSubtitle(payload(), deps), LOAD_FAILED);
    const unresolved = testDeps({ resolveTarget: async () => undefined });
    assert.equal(
      await serveEmbeddedSubtitle(payload(), unresolved),
      LOAD_FAILED
    );
    assert.equal(deps.opened.length + unresolved.opened.length, 0);
  });

  it('globalLimitOfTwo', async () => {
    let active = 0;
    let maxActive = 0;
    const deps = testDeps({
      reader: () =>
        fixtureReader(async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await sleep(5);
          active--;
        }),
    });
    const srts = await Promise.all(
      ['FILE1', 'FILE2', 'FILE3'].map((target) =>
        serveEmbeddedSubtitle(payload({ target }), deps)
      )
    );
    const srt = await expectedSpanishSrt();
    assert.deepEqual(srts, [srt, srt, srt]);
    assert.equal(deps.opened.length, 3);
    assert.equal(maxActive, 2);
  });

  it('prewarmFillsTheCache', async () => {
    const deps = testDeps();
    prewarmEmbeddedSubtitle(payload(), deps);
    await sleep(100);
    assert.equal(deps.opened.length, 1);
    assert.equal(
      await serveEmbeddedSubtitle(payload(), deps),
      await expectedSpanishSrt()
    );
    assert.equal(deps.opened.length, 1);
  });

  it('oneExtractionAtATimePerFile', async () => {
    let active = 0;
    let maxActive = 0;
    const deps = testDeps({
      reader: () =>
        fixtureReader(async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await sleep(2);
          active--;
        }),
    });
    const [spa, eng] = await Promise.all([
      serveEmbeddedSubtitle(payload({ target: 'SAMEFILE' }), deps),
      serveEmbeddedSubtitle(
        payload({ target: 'SAMEFILE', iso6392: 'eng', name: 'English' }),
        deps
      ),
    ]);
    assert.equal(spa, await expectedSpanishSrt());
    assert.match(eng, /Hello/);
    assert.equal(deps.opened.length, 2);
    assert.equal(maxActive, 1);
  });

  it('prewarmSkipsAFileThatIsAlreadyBeingExtracted', async () => {
    // Separate limiters: only the per-file queue links the two
    const busy = testDeps({ reader: () => fixtureReader(() => sleep(10)) });
    const idle = testDeps();
    const running = serveEmbeddedSubtitle(payload({ target: 'QUEUED1' }), busy);
    await sleep(15);
    prewarmEmbeddedSubtitle(
      payload({ target: 'QUEUED1', iso6392: 'eng', name: 'English' }),
      idle
    );
    await running;
    await sleep(50);
    assert.equal(idle.opened.length, 0);
  });

  it('prewarmStaysOutWhileARequestIsStillResolvingItsTarget', async () => {
    let first = true;
    const deps = testDeps({
      resolveTarget: async (url) => {
        if (first) {
          first = false;
          await sleep(20);
        }
        return `https://x1.download.real-debrid.com/d/${url}/f.mkv`;
      },
    });
    const request = serveEmbeddedSubtitle(
      payload({ target: 'RESOLVING1' }),
      deps
    );
    prewarmEmbeddedSubtitle(
      payload({ target: 'RESOLVING1', iso6392: 'eng', name: 'English' }),
      deps
    );
    assert.equal(await request, await expectedSpanishSrt());
    await sleep(50);
    assert.equal(deps.opened.length, 1);
  });

  it('prewarmNeverWaitsForABusyLimiter', async () => {
    const resolved: string[] = [];
    const deps = testDeps({
      reader: () => fixtureReader(() => sleep(20)),
      resolveTarget: async (url) => {
        resolved.push(url);
        return `https://x1.download.real-debrid.com/d/${url}/f.mkv`;
      },
    });
    const busy = serveEmbeddedSubtitle(payload({ target: 'BUSY1' }), deps);
    await sleep(5);
    // One slot is still free, but it stays for on-demand requests
    prewarmEmbeddedSubtitle(payload({ target: 'WARM1' }), deps);
    await busy;
    assert.deepEqual(resolved, ['BUSY1']);
    assert.deepEqual(deps.opened, [
      'https://x1.download.real-debrid.com/d/BUSY1/f.mkv',
    ]);
  });

  it('prewarmsDoNotPileUp', async () => {
    const deps = testDeps({ reader: () => fixtureReader(() => sleep(5)) });
    prewarmEmbeddedSubtitle(payload({ target: 'WARM2' }), deps);
    prewarmEmbeddedSubtitle(payload({ target: 'WARM3' }), deps);
    await sleep(20);
    assert.equal(deps.opened.length, 1);
    assert.equal(deps.limit.pendingCount, 0);
    // The on-demand request for the skipped file still works
    assert.equal(
      await serveEmbeddedSubtitle(payload({ target: 'WARM3' }), deps),
      await expectedSpanishSrt()
    );
  });

  it('servesTheTrackNamedInThePayload', async () => {
    const deps = testDeps();
    // Track 3 is the English one; the language alone would pick Spanish
    const named = await serveEmbeddedSubtitle(payload({ track: 3 }), deps);
    assert.match(named, /Hello/);
    const byLanguage = await serveEmbeddedSubtitle(payload(), deps);
    assert.equal(byLanguage, await expectedSpanishSrt());
    assert.equal(
      await serveEmbeddedSubtitle(payload({ track: 3 }), deps),
      named
    );
    assert.equal(deps.opened.length, 2);
  });

  it('aNamedTrackThatIsNotThereGivesTheNoLanguageMessage', async () => {
    assert.equal(
      await serveEmbeddedSubtitle(payload({ track: 99 }), testDeps()),
      messageSrt('No embedded subtitles in Spanish')
    );
  });

  it('openedPrewarmStartsWithOneSlotFree', async () => {
    const { opened, open } = gate();
    const deps = testDeps();
    const other = deps.limit(() => opened);
    prewarmOpenedSubtitle(payload({ target: 'OPENED1' }), deps);
    await sleep(50);
    assert.equal(deps.opened.length, 1);
    // Already extracted: served without opening the file again
    assert.equal(
      await serveEmbeddedSubtitle(payload({ target: 'OPENED1' }), deps),
      await expectedSpanishSrt()
    );
    assert.equal(deps.opened.length, 1);
    open();
    await other;
  });

  it('openedPrewarmNeverQueues', async () => {
    const { opened, open } = gate();
    const deps = testDeps();
    const others = [deps.limit(() => opened), deps.limit(() => opened)];
    prewarmOpenedSubtitle(payload({ target: 'OPENED2' }), deps);
    await sleep(20);
    assert.equal(deps.limit.pendingCount, 0);
    open();
    await Promise.all(others);
    await sleep(20);
    assert.equal(deps.opened.length, 0);
  });

  it('openedPrewarmSkipsWhenTheSlotsFillWhileItsTargetResolves', async () => {
    const resolving = gate();
    const extracting = gate();
    const deps = testDeps({
      resolveTarget: async (url) => {
        await resolving.opened;
        return `https://x1.download.real-debrid.com/d/${url}/f.mkv`;
      },
    });
    prewarmOpenedSubtitle(payload({ target: 'OPENED3' }), deps);
    const others = [1, 2].map(() => deps.limit(() => extracting.opened));
    resolving.open();
    await sleep(20);
    assert.equal(deps.limit.pendingCount, 0);
    extracting.open();
    await Promise.all(others);
    await sleep(20);
    assert.equal(deps.opened.length, 0);
  });

  it('openedPrewarmSkipsAFileAlreadyBeingExtracted', async () => {
    const { opened, open } = gate();
    const deps = testDeps({ reader: heldAfterHeader(opened) });
    // A prewarm, so that only the per-file queue keeps the second one out
    prewarmEmbeddedSubtitle(payload({ target: 'OPENED4' }), deps);
    await sleep(20);
    prewarmOpenedSubtitle(
      payload({ target: 'OPENED4', iso6392: 'eng', name: 'English' }),
      deps
    );
    await sleep(20);
    open();
    await sleep(50);
    assert.equal(deps.opened.length, 1);
  });

  it('openedPrewarmStartsNextToThePrewarmOfAnotherFile', async () => {
    const { opened, open } = gate();
    const deps = testDeps({ reader: heldAfterHeader(opened) });
    prewarmEmbeddedSubtitle(payload({ target: 'OPENED5' }), deps);
    await sleep(20);
    prewarmOpenedSubtitle(payload({ target: 'OPENED6' }), deps);
    await sleep(20);
    assert.deepEqual(deps.opened, [
      'https://x1.download.real-debrid.com/d/OPENED5/f.mkv',
      'https://x1.download.real-debrid.com/d/OPENED6/f.mkv',
    ]);
    open();
    await sleep(50);
  });

  it('openedPrewarmStaysOutWhileARequestIsStillResolvingItsTarget', async () => {
    const { opened, open } = gate();
    const resolved: string[] = [];
    const deps = testDeps({
      resolveTarget: async (url) => {
        resolved.push(url);
        await opened;
        return `https://x1.download.real-debrid.com/d/${url}/f.mkv`;
      },
    });
    const request = serveEmbeddedSubtitle(payload({ target: 'OPENED7' }), deps);
    prewarmOpenedSubtitle(payload({ target: 'OPENED8' }), deps);
    open();
    assert.equal(await request, await expectedSpanishSrt());
    await sleep(20);
    assert.deepEqual(resolved, ['OPENED7']);
    assert.equal(deps.opened.length, 1);
  });

  it('openedPrewarmStaysOutOfARequestThatArrivesWhileItsTargetResolves', async () => {
    const prewarmTarget = gate();
    const requestTarget = gate();
    const deps = testDeps({
      resolveTarget: async (url) => {
        await (url === 'OPENED9' ? prewarmTarget : requestTarget).opened;
        return `https://x1.download.real-debrid.com/d/${url}/f.mkv`;
      },
    });
    prewarmOpenedSubtitle(payload({ target: 'OPENED9' }), deps);
    const request = serveEmbeddedSubtitle(
      payload({ target: 'OPENED10' }),
      deps
    );
    prewarmTarget.open();
    await sleep(20);
    assert.deepEqual(deps.opened, []);
    requestTarget.open();
    assert.equal(await request, await expectedSpanishSrt());
    await sleep(20);
    assert.equal(deps.opened.length, 1);
  });
});

describe('listEmbeddedTracks', () => {
  it('listsTheTextTracksOfTheFile', async () => {
    const { tracks } = await listEmbeddedTracks('LIST1', testDeps());
    assert.deepEqual(
      tracks.map((t) => [t.number, t.language]),
      [
        [2, 'spa'],
        [3, 'eng'],
      ]
    );
  });

  it('twoListingsInARowReadTheHeaderOnce', async () => {
    const starts: number[] = [];
    const deps = testDeps({
      reader: () =>
        fixtureReader(async (_call, start) => void starts.push(start)),
    });
    const [a, b] = await Promise.all([
      listEmbeddedTracks('LIST2', deps),
      listEmbeddedTracks('LIST2', deps),
    ]);
    assert.deepEqual(a, b);
    assert.deepEqual(await listEmbeddedTracks('LIST2', deps), a);
    assert.equal(starts.filter((start) => start === 0).length, 1);
  });

  it('extractionReusesTheHeaderAListingAlreadyRead', async () => {
    const starts: number[] = [];
    const deps = testDeps({
      reader: () =>
        fixtureReader(async (_call, start) => void starts.push(start)),
    });
    await listEmbeddedTracks('LIST3', deps);
    assert.equal(
      await serveEmbeddedSubtitle(payload({ target: 'LIST3' }), deps),
      await expectedSpanishSrt()
    );
    assert.equal(starts.filter((start) => start === 0).length, 1);
  });

  it('listingDoesNotWaitForAnExtractionOfTheSameFile', async () => {
    const { opened, open } = gate();
    let readers = 0;
    // Only the extraction, which opens the file first, is held
    const deps = testDeps({
      reader: () =>
        readers++ === 0 ? heldAfterHeader(opened)() : fixtureReader(),
    });
    let extracted = false;
    const running = serveEmbeddedSubtitle(
      payload({ target: 'LIST4' }),
      deps
    ).then(() => (extracted = true));
    await sleep(20);
    assert.equal(deps.limit.activeCount, 1);
    assert.equal((await listEmbeddedTracks('LIST4', deps)).tracks.length, 2);
    assert.equal(extracted, false);
    open();
    await running;
  });

  it('listingDoesNotTakeAnExtractionSlot', async () => {
    const { opened, open } = gate();
    const deps = testDeps();
    const others = [deps.limit(() => opened), deps.limit(() => opened)];
    assert.equal((await listEmbeddedTracks('LIST5', deps)).tracks.length, 2);
    assert.equal(deps.limit.activeCount, 2);
    open();
    await Promise.all(others);
  });

  it('headerReadsHaveTheirOwnLimit', async () => {
    let active = 0;
    let maxActive = 0;
    const deps = testDeps({
      headerLimit: pLimit(2),
      reader: () =>
        fixtureReader(async () => {
          maxActive = Math.max(maxActive, ++active);
          await sleep(5);
          active--;
        }),
    });
    await Promise.all(
      ['LIMIT1', 'LIMIT2', 'LIMIT3', 'LIMIT4'].map((target) =>
        listEmbeddedTracks(target, deps)
      )
    );
    assert.equal(maxActive, 2);
  });

  it('noPrewarmStartsWhileAListingIsUnderWay', async () => {
    const { opened, open } = gate();
    const deps = testDeps({ reader: () => fixtureReader(() => opened) });
    const listing = listEmbeddedTracks('LIST6', deps);
    prewarmEmbeddedSubtitle(payload({ target: 'WARM4' }), deps);
    await sleep(20);
    assert.deepEqual(deps.opened, [
      'https://x1.download.real-debrid.com/d/LIST6/f.mkv',
    ]);
    open();
    await listing;
  });

  it('aFailedListingStillReleasesPrewarms', async () => {
    let fail = true;
    const deps = testDeps({
      reader: () =>
        fail
          ? { read: async () => Promise.reject(new Error('network down')) }
          : fixtureReader(),
    });
    await assert.rejects(
      listEmbeddedTracks('LIST7', deps),
      (e) => e instanceof EmbeddedSubsError && e.code === 'SOURCE_UNAVAILABLE'
    );
    fail = false;
    prewarmEmbeddedSubtitle(payload({ target: 'WARM5' }), deps);
    await sleep(50);
    assert.equal(deps.opened.length, 2);
  });

  it('aHeaderWithoutTracksIsSharedButNotKept', async () => {
    let healthy = false;
    const none = { tracks: [], extractable: [] };
    const page = new TextEncoder().encode('<html>Try again later</html>');
    const deps = testDeps({
      reader: () => (healthy ? fixtureReader() : { read: async () => page }),
    });
    const starts: number[] = [];
    const bad = testDeps({
      reader: () => ({
        read: async (start) => {
          starts.push(start);
          return page;
        },
      }),
    });
    assert.deepEqual(
      await Promise.all([
        listEmbeddedTracks('EMPTY1', bad),
        listEmbeddedTracks('EMPTY1', bad),
      ]),
      [none, none]
    );
    assert.equal(starts.length, 1);

    assert.deepEqual(await listEmbeddedTracks('EMPTY2', deps), none);
    assert.equal(
      await serveEmbeddedSubtitle(payload({ target: 'EMPTY3' }), deps),
      messageSrt('No embedded subtitles in Spanish')
    );
    healthy = true;
    assert.equal((await listEmbeddedTracks('EMPTY2', deps)).tracks.length, 2);
    assert.equal(
      await serveEmbeddedSubtitle(payload({ target: 'EMPTY3' }), deps),
      await expectedSpanishSrt()
    );
  });

  it('aThrowingResolverIsRejectedWithoutItsMessage', async () => {
    const deps = testDeps({
      resolveTarget: async () => {
        throw new Error('failed: https://signed.example/secret');
      },
    });
    await assert.rejects(listEmbeddedTracks('LIST9', deps), (e) => {
      assert.ok(e instanceof EmbeddedSubsError);
      assert.equal(e.code, 'SOURCE_UNAVAILABLE');
      assert.doesNotMatch(e.message, /failed|signed\.example|secret/);
      assert.equal(e.cause, undefined);
      return true;
    });
  });

  it('aListingItsCallerGaveUpOnStillCachesTheHeaderAndReleasesPrewarms', async () => {
    const { opened, open } = gate();
    const starts: number[] = [];
    const deps = testDeps({
      reader: () =>
        fixtureReader(async (_call, start) => {
          starts.push(start);
          await opened;
        }),
    });
    const winner = await Promise.race([
      listEmbeddedTracks('LIST10', deps),
      sleep(10).then(() => 'gave up'),
    ]);
    assert.equal(winner, 'gave up');
    open();
    await sleep(20);
    assert.equal((await listEmbeddedTracks('LIST10', deps)).tracks.length, 2);
    assert.equal(starts.filter((start) => start === 0).length, 1);

    const before = deps.opened.length;
    prewarmEmbeddedSubtitle(payload({ target: 'WARM6' }), deps);
    await sleep(50);
    assert.equal(deps.opened.length, before + 1);
  });

  it('listsWhichTracksCanBeExtracted', async () => {
    const { tracks, extractable } = await listEmbeddedTracks(
      'CUES1',
      testDeps()
    );
    assert.deepEqual(extractable, [2, 3]);

    // The same tracks with no index to extract them by
    const header: MkvHeader = {
      segmentStart: 0,
      timecodeScaleNs: 1_000_000,
      tracks,
    };
    const deps = testDeps({ headers: { fetch: async () => header } });
    assert.deepEqual(await listEmbeddedTracks('CUES1', deps), {
      tracks,
      extractable: [],
    });
  });

  it('twoListingsInARowReadTheCuesOnce', async () => {
    let reads = 0;
    const deps = testDeps({
      reader: () => fixtureReader(async () => void reads++),
    });
    const [a, b] = await Promise.all([
      listEmbeddedTracks('CUES2', deps),
      listEmbeddedTracks('CUES2', deps),
    ]);
    assert.deepEqual(a, b);
    assert.deepEqual(await listEmbeddedTracks('CUES2', deps), a);
    // Head, then the header and body of Cues
    assert.equal(reads, 3);
  });

  it('listingReadsCuesWithoutAnExtractionSlot', async () => {
    const { opened, open } = gate();
    let headerLimited = 0;
    const deps = testDeps({
      reader: () =>
        fixtureReader(async () => {
          headerLimited += deps.headerLimit.activeCount;
        }),
    });
    const others = [deps.limit(() => opened), deps.limit(() => opened)];
    const { extractable } = await listEmbeddedTracks('CUES3', deps);
    assert.deepEqual(extractable, [2, 3]);
    assert.equal(deps.limit.pendingCount, 0);
    // Each of the three reads held one header slot
    assert.equal(headerLimited, 3);
    open();
    await Promise.all(others);
  });

  it('noPrewarmStartsWhileAListingReadsTheCues', async () => {
    const { opened, open } = gate();
    const deps = testDeps({ reader: heldAfterHeader(opened) });
    const listing = listEmbeddedTracks('CUES4', deps);
    await sleep(20);
    prewarmEmbeddedSubtitle(payload({ target: 'WARM7' }), deps);
    await sleep(20);
    assert.equal(deps.opened.length, 1);
    open();
    await listing;
    prewarmEmbeddedSubtitle(payload({ target: 'WARM7' }), deps);
    await sleep(50);
    assert.equal(deps.opened.length, 2);
  });

  it('aCuesReadThatFailsRejectsWithoutACauseAndIsNotCached', async () => {
    let fail = true;
    const deps = testDeps({
      reader: () =>
        fixtureReader(async (_call, start) => {
          if (fail && start !== 0) {
            throw new Error('failed: https://signed.example/secret');
          }
        }),
    });
    await assert.rejects(listEmbeddedTracks('CUES5', deps), (e) => {
      assert.ok(e instanceof EmbeddedSubsError);
      assert.equal(e.code, 'SOURCE_UNAVAILABLE');
      assert.doesNotMatch(e.message, /failed|signed\.example|secret/);
      assert.equal(e.cause, undefined);
      return true;
    });
    fail = false;
    // The failed listing no longer holds prewarms back
    prewarmEmbeddedSubtitle(payload({ target: 'WARM8' }), deps);
    await sleep(50);
    assert.equal(deps.opened.length, 2);
    const { extractable } = await listEmbeddedTracks('CUES5', deps);
    assert.deepEqual(extractable, [2, 3]);
  });

  it('aBadCuesResponseIsRejectedAndNotCached', async () => {
    const page = new TextEncoder().encode('<html>Try again later</html>');
    // What each read past the head answers instead of `bytes`
    const responses: Record<string, (bytes: Uint8Array) => Uint8Array> = {
      HTML: () => page,
      EMPTY: () => new Uint8Array(0),
      // The 16-byte element header arrives, its body doesn't
      EMPTYBODY: (bytes) => (bytes.length === 16 ? bytes : new Uint8Array(0)),
      TRUNCATED: (bytes) =>
        bytes.length === 16 ? bytes : bytes.slice(0, bytes.length / 2),
    };
    for (const [name, respond] of Object.entries(responses)) {
      let healthy = false;
      const deps = testDeps({
        reader: () => {
          const fixture = fixtureReader();
          return {
            async read(start, length) {
              const bytes = await fixture.read(start, length);
              return healthy || start === 0 ? bytes : respond(bytes);
            },
          };
        },
      });
      await assert.rejects(
        listEmbeddedTracks(`BAD-${name}`, deps),
        (e) =>
          e instanceof EmbeddedSubsError &&
          e.code === 'SOURCE_UNAVAILABLE' &&
          e.cause === undefined,
        name
      );
      healthy = true;
      const { extractable } = await listEmbeddedTracks(`BAD-${name}`, deps);
      assert.deepEqual(extractable, [2, 3], name);
    }
  });

  it('nothingExtractableIsSharedButNotKept', async () => {
    let reads = 0;
    // Two hours long, so the fixture's few cues are a sparse index
    const header = {
      ...(await readHeader(fixtureReader())),
      durationMs: 7_200_000,
    };
    const deps = testDeps({
      headers: { fetch: async () => header },
      reader: () => fixtureReader(async () => void reads++),
    });
    const listings = await Promise.all([
      listEmbeddedTracks('CUES6', deps),
      listEmbeddedTracks('CUES6', deps),
    ]);
    for (const { tracks, extractable } of listings) {
      assert.equal(tracks.length, 2);
      assert.deepEqual(extractable, []);
    }
    // The header and body of Cues, once
    assert.equal(reads, 2);
    await listEmbeddedTracks('CUES6', deps);
    assert.equal(reads, 4);
  });

  it('aTargetThatIsNotOnRealDebridIsRejected', async () => {
    const cases = [
      ['https://example.com/file.mkv', 'NOT_REAL_DEBRID'],
      [undefined, 'SOURCE_UNAVAILABLE'],
    ] as const;
    for (const [direct, code] of cases) {
      const deps = testDeps({ resolveTarget: async () => direct });
      await assert.rejects(
        listEmbeddedTracks('LIST8', deps),
        (e) => e instanceof EmbeddedSubsError && e.code === code
      );
      assert.equal(deps.opened.length, 0);
    }
  });
});
