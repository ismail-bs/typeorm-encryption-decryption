## What and why

## Checklist

- [ ] Build, lint, types and tests pass (`npm run gates`)
- [ ] No query can return a silently wrong result or send plaintext: new query shapes have a test, on TypeORM 0.3 and 1.x
- [ ] New behavior has tests; tests that guard a bug or attack say so
- [ ] Comments, TSDoc and docs (QUERYING, SECURITY-MODEL, ARCHITECTURE) match the code
- [ ] Stored format unchanged, or a new format with golden fixtures and a decision in docs/ARCHITECTURE.md
- [ ] A changeset is added for user-facing changes (`npx changeset`)
- [ ] No secrets, real keys or real personal data
