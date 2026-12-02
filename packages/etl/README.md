# @huella-mype/etl

Lane B. Turns OECE monthly bulk files into per-supplier huellas. Spec: [`okf/specs/data-pipeline.md`](../../okf/specs/data-pipeline.md).

## Commands

```
pnpm install
pnpm etl fetch --from 2023-07 --to 2025-12 [--out DIR]   # B1, implemented
pnpm lint    # tsc --noEmit
pnpm test    # vitest, fixtures and mocked HTTP only
```

### `etl fetch`
For each month it asks OECE for the published sha256 (`/sha/{Y}/{M}/`), downloads the ZIP (`/json/{Y}/{M}/`) with a browser-like User-Agent, extracts the inner JSON and compares its sha256. A mismatch or any HTTP error fails the whole run and writes nothing for that month.

Output in `data/raw/` (git-ignored): `{Y}-{M}.json`, `{Y}-{M}.zip` and `manifest.json` (per month: inner sha256, size, ZIP sha256, `retrievedAt`; plus the snapshot date, in Lima time). A verified file already on disk is reused, so reruns are cheap and keep the original `retrievedAt`.

## Notes
- OECE rebuilds the bulk files daily, so the same month can have a different sha256 tomorrow. That is why the manifest is pinned and `etl archive` (B1, next) must upload the snapshot the day it is fetched. See [the constraint](../../okf/constraints/attestation-pins-source-snapshots.md).
- This package has its own `pnpm-lock.yaml` until the root workspace (task C1) exists. After C1 lands, delete it and regenerate from the root.
- Still to do in lane B: `archive`, `sanctions`, `build`, `report`, `publish`, `demo`, `reproduce`.
