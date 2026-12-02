import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { unzipSync } from 'fflate';

export const BASE_URL = 'https://contratacionesabiertas.oece.gob.pe/api/v1/file/seace_v3';
// OECE answers 403 to default HTTP clients; see okf/gotchas/oece-api-403-without-browser-user-agent.md
export const USER_AGENT = 'Mozilla/5.0 (compatible; huella-mype-etl)';

export type Month = { year: number; month: number };
export type FetchFn = typeof fetch;

export type ManifestFile = {
  month: string; // YYYY-MM (tender start month, how OECE groups its files)
  url: string;
  sha256: string; // sha256 of the inner JSON, equal to what OECE publishes at /sha/
  bytes: number; // size of the inner JSON
  zipSha256: string | null; // sha256 of the downloaded ZIP (changes on each OECE rebuild)
  retrievedAt: string; // ISO timestamp
};

export type Manifest = {
  source: 'seace_v3';
  snapshot: string; // YYYY-MM-DD of the run; the archive release is named after it
  files: ManifestFile[];
};

export type FetchOptions = {
  from: Month;
  to: Month;
  outDir: string;
  fetchFn?: FetchFn;
  delayMs?: number;
  now?: () => Date;
  log?: (line: string) => void;
};

export function parseMonth(input: string): Month {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(input);
  if (!m) throw new Error(`Invalid month "${input}", expected YYYY-MM`);
  return { year: Number(m[1]), month: Number(m[2]) };
}

export const monthKey = ({ year, month }: Month): string => `${year}-${String(month).padStart(2, '0')}`;

export function monthRange(from: Month, to: Month): Month[] {
  const out: Month[] = [];
  let { year, month } = from;
  const end = to.year * 12 + to.month;
  if (year * 12 + month > end) throw new Error(`Range start ${monthKey(from)} is after end ${monthKey(to)}`);
  while (year * 12 + month <= end) {
    out.push({ year, month });
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return out;
}

/** Snapshot names use the Lima calendar day (the team and OECE both work on GMT-5), not UTC. */
export function limaDate(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima' }).format(d);
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** OECE serves a ZIP with one JSON inside. A bare JSON body is accepted too. */
export function extractJson(body: Uint8Array): Uint8Array {
  const isZip = body[0] === 0x50 && body[1] === 0x4b;
  if (!isZip) return body;
  const entries = Object.entries(unzipSync(body)).filter(([name]) => name.toLowerCase().endsWith('.json'));
  if (entries.length !== 1) {
    throw new Error(`Expected exactly one .json inside the ZIP, found ${entries.length}`);
  }
  return entries[0]![1];
}

async function getBytes(url: string, fetchFn: FetchFn): Promise<Uint8Array> {
  const res = await fetchFn(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) throw new Error(`GET ${url} failed with HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

async function getExpectedSha(url: string, fetchFn: FetchFn): Promise<string> {
  const text = new TextDecoder().decode(await getBytes(url, fetchFn));
  const m = /[0-9a-f]{64}/i.exec(text);
  if (!m) throw new Error(`No sha256 found in response from ${url}`);
  return m[0].toLowerCase();
}

async function readIfExists(path: string): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await readFile(path));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function fetchMonthFile(
  m: Month,
  opts: Required<Pick<FetchOptions, 'outDir' | 'fetchFn' | 'now'>>,
  previous: ManifestFile | undefined,
): Promise<{ entry: ManifestFile; cached: boolean }> {
  const key = monthKey(m);
  const mm = String(m.month).padStart(2, '0');
  const jsonUrl = `${BASE_URL}/json/${m.year}/${mm}/`;
  const expected = await getExpectedSha(`${BASE_URL}/sha/${m.year}/${mm}/`, opts.fetchFn);

  const jsonPath = join(opts.outDir, `${key}.json`);
  const cached = await readIfExists(jsonPath);
  if (cached && sha256Hex(cached) === expected) {
    const keep = previous && previous.sha256 === expected ? previous : undefined;
    return {
      cached: true,
      entry: keep ?? {
        month: key,
        url: jsonUrl,
        sha256: expected,
        bytes: cached.byteLength,
        zipSha256: null,
        retrievedAt: opts.now().toISOString(),
      },
    };
  }

  const zip = await getBytes(jsonUrl, opts.fetchFn);
  const inner = extractJson(zip);
  const actual = sha256Hex(inner);
  if (actual !== expected) {
    // Nothing is written on mismatch, so a bad download can never enter the snapshot.
    throw new Error(`sha256 mismatch for ${key}: OECE publishes ${expected}, downloaded file hashes to ${actual}`);
  }

  await writeFile(join(opts.outDir, `${key}.zip`), zip);
  await writeFile(jsonPath, inner);
  return {
    cached: false,
    entry: {
      month: key,
      url: jsonUrl,
      sha256: actual,
      bytes: inner.byteLength,
      zipSha256: sha256Hex(zip),
      retrievedAt: opts.now().toISOString(),
    },
  };
}

export async function runFetch(options: FetchOptions): Promise<Manifest> {
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const delayMs = options.delayMs ?? 500;
  const months = monthRange(options.from, options.to);

  await mkdir(options.outDir, { recursive: true });
  const manifestPath = join(options.outDir, 'manifest.json');
  const prevRaw = await readIfExists(manifestPath);
  const prevFiles = new Map<string, ManifestFile>(
    prevRaw ? (JSON.parse(new TextDecoder().decode(prevRaw)) as Manifest).files.map((f) => [f.month, f]) : [],
  );

  const files: ManifestFile[] = [];
  for (const [i, m] of months.entries()) {
    const key = monthKey(m);
    const { entry, cached } = await fetchMonthFile(m, { outDir: options.outDir, fetchFn, now }, prevFiles.get(key));
    files.push(entry);
    log(`${key} ${cached ? 'cached' : 'downloaded'} sha256=${entry.sha256.slice(0, 12)}… (${entry.bytes} bytes) [${i + 1}/${months.length}]`);
    if (!cached && delayMs > 0 && i < months.length - 1) await sleep(delayMs);
  }

  const manifest: Manifest = { source: 'seace_v3', snapshot: limaDate(now()), files };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}
