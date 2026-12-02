import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { parseMonth, runFetch } from './fetch.js';

const USAGE = `Usage: pnpm etl <command> [options]

Commands:
  fetch --from YYYY-MM --to YYYY-MM [--out DIR]
        Download OECE monthly bulk files, verify sha256, write manifest.json
        (default --out: <repo>/data/raw)
`;

const defaultOut = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../data/raw');

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command !== 'fetch') {
    console.error(USAGE);
    return command ? 1 : 0;
  }
  const { values } = parseArgs({
    args: rest,
    options: { from: { type: 'string' }, to: { type: 'string' }, out: { type: 'string' } },
  });
  if (!values.from || !values.to) {
    console.error('fetch needs --from and --to (YYYY-MM)\n\n' + USAGE);
    return 1;
  }
  const manifest = await runFetch({
    from: parseMonth(values.from),
    to: parseMonth(values.to),
    outDir: values.out ? resolve(values.out) : defaultOut,
    log: (line) => console.log(line),
  });
  console.log(`Snapshot ${manifest.snapshot}: ${manifest.files.length} files verified.`);
  return 0;
}

// Set exitCode instead of calling process.exit(): on Windows, exiting while fetch is still
// closing its sockets aborts with "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)".
main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(`etl fetch failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
