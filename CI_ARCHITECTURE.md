# CI Architecture

## 1. Baseline (`.github/workflows/ci.yml`)
`ubuntu-latest` (`7 GB` RAM / `14 GB` disk, Node `22`): `Lint -> Type Check -> Unit (~2m) -> Integration (~4m) -> E2E (~6m) -> Build`.
- **5-run baseline mean:** _TBD_ (time, peak RSS, disk, 0% flakes target).

## 2. Candidates
- **Candidate A (`ci-candidate-a-parallel-unit.yml`):** Single runner, shared `npm ci` + lockfile cache, 4-worker unit (`--test-concurrency=4`), sequential Integration + E2E.
- **Candidate B (`ci-candidate-b-selective.yml`):** Path-based selective execution via `test-selection-map.json`; skips unaffected installs and layers (full run on lockfile/workflow changes).
- **Candidate C (`ci-candidate-c-split-jobs.yml`):** 3 split jobs (`Install+Unit` -> `Integration` -> `E2E+Build`) passing `.tar` `node_modules` artifacts.

## 3. Selection Criteria (5 Runs Each on GitHub UI)
Compare against baseline on:
1. **>= 20% faster** total runtime
2. **< 3 min** feedback latency
3. **0% flakes** across 5 runs
4. **Within limits** (`< 7 GB` RAM, `< 14 GB` disk)

**Promotion:** Copy the winning candidate into `.github/workflows/ci.yml` with `push`/`pull_request` on `main`/`master`.

## 4. Local Dev (No MongoDB Required)
- **Fast check:** `cd frontendnext && npm run lint:ci && npx tsc --noEmit` + `cd backend && npm run test:unit`
- **Full suite:** `cd backend && npm run test:ci` + `cd frontendnext && npm run build && npm run test:e2e:ci`
