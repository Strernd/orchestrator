# Contributing

## Development setup

1. Install Node.js 20+.
2. Install dependencies: `npm install`.
3. Run checks before opening a PR:
   - `npm test`
   - `npm run typecheck`
   - `npm run build`

## Pull requests

1. Keep changes focused and include tests for behavior changes.
2. Update docs (`README.md`, `SPEC.md`) when changing user-facing behavior.
3. Ensure workflows in `workflows/` remain portable and do not rely on machine-specific shell aliases by default.

## Commit quality

1. Avoid breaking spec/runtime alignment.
2. If behavior intentionally diverges from `SPEC.md`, include a spec update in the same change.
