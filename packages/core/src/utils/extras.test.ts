import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ExtrasParser } from './extras.js';

describe('ExtrasParser filename', () => {
  it('decodesAnEncodedFilename', () => {
    const name = 'Tom & Jerry = 100% [Cap.302] ñ.mkv';
    const extras = new ExtrasParser(
      `filename=${encodeURIComponent(name)}&videoSize=9964324127`
    );
    assert.equal(extras.filename, name);
  });

  it('acceptsAnUnencodedFilename', () => {
    const extras = new ExtrasParser(
      'videoSize=1&filename=El señor de los anillos [4k 2160p][Cap.302].mkv'
    );
    assert.equal(
      extras.filename,
      'El señor de los anillos [4k 2160p][Cap.302].mkv'
    );
  });

  it('decodesOnlyOnce', () => {
    assert.equal(
      new ExtrasParser('filename=a%2520b.mkv').filename,
      'a%20b.mkv'
    );
  });

  it('keepsABarePercentSign', () => {
    assert.equal(
      new ExtrasParser('filename=100% Wolf.mkv').filename,
      '100% Wolf.mkv'
    );
  });

  it('isUndefinedWithoutAFilename', () => {
    assert.equal(new ExtrasParser().filename, undefined);
    assert.equal(new ExtrasParser('videoSize=1').filename, undefined);
  });

  it('staysEncodedInTheExtrasSentToAddons', () => {
    assert.equal(
      new ExtrasParser('filename=a%20%26%20b.mkv').toString(),
      'filename=a%20%26%20b.mkv'
    );
  });
});
