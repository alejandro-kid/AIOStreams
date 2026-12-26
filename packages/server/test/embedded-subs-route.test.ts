import './env.js';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  APIError,
  encodeEmbeddedSubsPayload,
  LOAD_FAILED_MESSAGE,
  messageSrt,
  serveEmbeddedSubtitle,
} from '@aiostreams/core';
import router from '../src/routes/api/debrid.js';

/* Only the extraction is stubbed; the payload is really encrypted and decoded. */
vi.mock('@aiostreams/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aiostreams/core')>()),
  serveEmbeddedSubtitle: vi.fn(),
  defaultEmbeddedSubsDeps: vi.fn(() => ({})),
}));

const SRT = '1\n00:00:01,000 --> 00:00:02,000\nhola\n';
const payload = {
  target: 'https://example.com/playback/abc',
  iso6392: 'spa',
  name: 'Spanish',
  apiKey: 'rd-key',
};

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use('/debrid', router);
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(err instanceof APIError ? err.statusCode : 500).end();
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/debrid`;
});
afterAll(() => {
  server.close();
});
beforeEach(() => {
  vi.mocked(serveEmbeddedSubtitle).mockReset();
});

const get = (encoded: string) => fetch(`${base}/subtitles/${encoded}/spa.srt`);

describe('GET /subtitles/:payload/:filename', () => {
  it('serves the srt extracted for the decoded payload', async () => {
    vi.mocked(serveEmbeddedSubtitle).mockResolvedValue(SRT);
    const res = await get(encodeEmbeddedSubsPayload(payload));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(
      'application/x-subrip; charset=utf-8'
    );
    expect(await res.text()).toBe(SRT);
    expect(vi.mocked(serveEmbeddedSubtitle).mock.calls[0][0]).toEqual(payload);
  });

  it('rejects a payload it cannot decode', async () => {
    const res = await get('not-a-payload');
    expect(res.status).toBe(400);
    expect(serveEmbeddedSubtitle).not.toHaveBeenCalled();
  });

  it('answers with a readable message when extraction fails', async () => {
    vi.mocked(serveEmbeddedSubtitle).mockRejectedValue(new Error('boom'));
    const res = await get(encodeEmbeddedSubsPayload(payload));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(messageSrt(LOAD_FAILED_MESSAGE));
  });
});
