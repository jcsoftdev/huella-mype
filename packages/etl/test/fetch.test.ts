import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BASE_URL,
  USER_AGENT,
  extractJson,
  limaDate,
  monthRange,
  parseMonth,
  runFetch,
  sha256Hex,
  type FetchFn,
} from '../src/fetch.js';

const JSON_2024_01 = strToU8('{"records":[{"ocid":"a"}]}');
const JSON_2024_02 = strToU8('{"records":[{"ocid":"b"}]}');

function fakeOece(opts: { badSha?: string; status?: number } = {}) {
  const calls: { url: string; ua: string | undefined }[] = [];
  const files: Record<string, Uint8Array> = { '2024/01': JSON_2024_01, '2024/02': JSON_2024_02 };
  const fetchFn: FetchFn = async (input, init) => {
    const url = String(input);
    const ua = (init?.headers as Record<string, string> | undefined)?.['User-Agent'];
    calls.push({ url, ua });
    if (opts.status) return new Response('blocked', { status: opts.status });
    const m = /\/(json|sha)\/(\d{4})\/(\d{2})\/$/.exec(url);
    if (!m) return new Response('not found', { status: 404 });
    const inner = files[`${m[2]}/${m[3]}`]!;
    if (m[1] === 'sha') return new Response(opts.badSha ?? sha256Hex(inner));
    return new Response(zipSync({ [`${m[2]}-${m[3]}_seace_v3.json`]: inner }));
  };
  return { fetchFn, calls };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'etl-test-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('months', () => {
  it('parses YYYY-MM and rejects anything else', () => {
    expect(parseMonth('2023-07')).toEqual({ year: 2023, month: 7 });
    expect(() => parseMonth('2023-13')).toThrow();
    expect(() => parseMonth('2023-7')).toThrow();
  });

  it('builds an inclusive range across a year boundary', () => {
    const r = monthRange(parseMonth('2023-11'), parseMonth('2024-02'));
    expect(r.map((m) => `${m.year}-${m.month}`)).toEqual(['2023-11', '2023-12', '2024-1', '2024-2']);
  });

  it('covers the full ETL window of 30 months', () => {
    expect(monthRange(parseMonth('2023-07'), parseMonth('2025-12'))).toHaveLength(30);
  });

  it('rejects a reversed range', () => {
    expect(() => monthRange(parseMonth('2025-01'), parseMonth('2024-01'))).toThrow();
  });
});

describe('limaDate', () => {
  it('uses the Lima day, which trails UTC by 5 hours', () => {
    expect(limaDate(new Date('2026-12-02T02:47:00Z'))).toBe('2026-12-01');
    expect(limaDate(new Date('2026-12-02T05:00:00Z'))).toBe('2026-12-02');
  });
});

describe('extractJson', () => {
  it('reads the single JSON inside a ZIP', () => {
    expect(extractJson(zipSync({ 'x.json': JSON_2024_01 }))).toEqual(JSON_2024_01);
  });

  it('passes a bare JSON body through', () => {
    expect(extractJson(JSON_2024_01)).toEqual(JSON_2024_01);
  });

  it('rejects a ZIP without exactly one JSON', () => {
    expect(() => extractJson(zipSync({ 'a.txt': strToU8('x') }))).toThrow(/exactly one/);
  });
});

describe('runFetch', () => {
  const range = { from: parseMonth('2024-01'), to: parseMonth('2024-02'), delayMs: 0 };
  const fixedNow = () => new Date('2026-12-01T10:00:00Z');

  it('downloads, verifies, stores files and writes the manifest', async () => {
    const { fetchFn } = fakeOece();
    const manifest = await runFetch({ ...range, outDir: dir, fetchFn, now: fixedNow });

    expect(manifest.snapshot).toBe('2026-12-01');
    expect(manifest.files.map((f) => f.month)).toEqual(['2024-01', '2024-02']);
    expect(manifest.files[0]).toMatchObject({
      sha256: sha256Hex(JSON_2024_01),
      bytes: JSON_2024_01.byteLength,
      url: `${BASE_URL}/json/2024/01/`,
    });
    expect(manifest.files[0]!.zipSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(new Uint8Array(await readFile(join(dir, '2024-01.json')))).toEqual(JSON_2024_01);
    expect((await readdir(dir)).sort()).toEqual(['2024-01.json', '2024-01.zip', '2024-02.json', '2024-02.zip', 'manifest.json']);
    expect(JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))).toEqual(manifest);
  });

  it('sends the browser-like User-Agent on every request', async () => {
    const { fetchFn, calls } = fakeOece();
    await runFetch({ ...range, outDir: dir, fetchFn });
    expect(calls).toHaveLength(4);
    expect(calls.every((c) => c.ua === USER_AGENT)).toBe(true);
  });

  it('fails on a sha mismatch and writes nothing for that month', async () => {
    const { fetchFn } = fakeOece({ badSha: 'f'.repeat(64) });
    await expect(runFetch({ ...range, outDir: dir, fetchFn })).rejects.toThrow(/sha256 mismatch for 2024-01/);
    expect(await readdir(dir)).toEqual([]);
  });

  it('fails on HTTP errors such as the 403 without a User-Agent', async () => {
    const { fetchFn } = fakeOece({ status: 403 });
    await expect(runFetch({ ...range, outDir: dir, fetchFn })).rejects.toThrow(/HTTP 403/);
  });

  it('reuses verified files and keeps the original retrievedAt', async () => {
    const first = fakeOece();
    const m1 = await runFetch({ ...range, outDir: dir, fetchFn: first.fetchFn, now: fixedNow });

    const second = fakeOece();
    const m2 = await runFetch({ ...range, outDir: dir, fetchFn: second.fetchFn, now: () => new Date('2026-12-02T10:00:00Z') });

    expect(second.calls.filter((c) => c.url.includes('/json/'))).toHaveLength(0);
    expect(m2.files).toEqual(m1.files);
  });

  it('re-downloads a corrupted cached file', async () => {
    await runFetch({ ...range, outDir: dir, fetchFn: fakeOece().fetchFn });
    await (await import('node:fs/promises')).writeFile(join(dir, '2024-01.json'), 'corrupted');

    const again = fakeOece();
    await runFetch({ ...range, outDir: dir, fetchFn: again.fetchFn });
    expect(again.calls.filter((c) => c.url.includes('/json/2024/01/'))).toHaveLength(1);
    expect(new Uint8Array(await readFile(join(dir, '2024-01.json')))).toEqual(JSON_2024_01);
  });
});
