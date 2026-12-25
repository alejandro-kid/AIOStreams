import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Subtitle } from '../db/schemas.js';
import { mergeFileSubtitles, needsSubtitleLookup } from './subtitles.js';
import type { MediaSourceRecord } from './types.js';

const subtitle = (id: string): Subtitle => ({
  id,
  lang: 'eng',
  url: `https://subs.example.com/${id}.srt`,
});

function record(over: Partial<MediaSourceRecord> = {}): MediaSourceRecord {
  return { msid: 'm1', subtitles: [], ...over } as MediaSourceRecord;
}

const ids = (r: MediaSourceRecord) => r.subtitles.map((s) => s.id);

describe('subtitles looked up for a version', () => {
  it('oneCompleteLookupIsEnough', () => {
    const source = record();
    assert.equal(needsSubtitleLookup(source), true);
    assert.equal(mergeFileSubtitles(source, [subtitle('a')]), 1);
    assert.equal(needsSubtitleLookup(source), false);
  });

  it('aLookupThatRanOutOfTimeIsRepeatedAndOnlyAppends', () => {
    const source = record();
    mergeFileSubtitles(source, [subtitle('a'), subtitle('b')], true);
    // Still enriched, so a new run of the item keeps the tracks it added
    assert.equal(source.subtitlesEnriched, true);
    assert.equal(needsSubtitleLookup(source), true);

    const added = mergeFileSubtitles(source, [
      subtitle('embedded-spa'),
      subtitle('b'),
      subtitle('a'),
    ]);
    assert.equal(added, 1);
    assert.deepEqual(ids(source), ['a', 'b', 'embedded-spa']);
    assert.equal(needsSubtitleLookup(source), false);
  });

  it('aSecondTimeoutIsTheLast', () => {
    const source = record();
    mergeFileSubtitles(source, [subtitle('a')], true);
    assert.equal(needsSubtitleLookup(source), true);
    mergeFileSubtitles(source, [subtitle('a')], true);
    assert.equal(needsSubtitleLookup(source), false);
    assert.deepEqual(ids(source), ['a']);
  });

  it('aNoticeIsNeverLookedUp', () => {
    assert.equal(needsSubtitleLookup(record({ notice: true })), false);
  });
});
