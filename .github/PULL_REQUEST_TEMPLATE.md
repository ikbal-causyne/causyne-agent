## Summary

Describe what changed and why.

## Verification Checklist

- [ ] Authored strictly in TypeScript (`.ts`) and compiled via `npm run build` (`git diff` clean on build artifacts)
- [ ] `npm run typecheck:strict` passes with 0 errors
- [ ] `npm run check:public` passes with 0 credential/scanner violations
- [ ] `npm test` passes cleanly
- [ ] No secrets, private credentials, or unsafe regex/URL substring checks introduced
