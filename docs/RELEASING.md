# Releasing

The release and rollback runbook. Only the maintainer publishes. Nothing in
this repository publishes by itself, and no npm token exists anywhere: the
`release` workflow uses npm **trusted publishing** (OIDC) and needs two
approvals: the `npm-publish` environment on GitHub, then the staged version on
npmjs.com with 2FA. A stolen GitHub account alone cannot publish.

Facts about npm were checked on 2026-12-22 in
<https://docs.npmjs.com/trusted-publishers>,
<https://docs.npmjs.com/staged-publishing>,
<https://docs.npmjs.com/cli/v11/commands/npm-trust> and
<https://github.blog/changelog/2026-10-02-npm-staged-publishing-now-supports-creating-new-packages>.
Staged publishing needs npm 11.15.0 and Node.js 22.14.0 or newer.

## Model

- `main` is protected. Work happens on short branches, merged by pull request.
- Semantic versioning. Every change that users notice adds a changeset
  (`npx changeset`).
- On every push to `main`, `version-pr` keeps a pull request "chore: version
  packages" up to date. Merging it publishes nothing. GitHub does not start
  workflows for pull requests made with its own token: close and reopen that
  pull request to run CI on it.
- `release` is started by hand with the exact version and the dist-tag.
  Prereleases go to `next`, stable versions to `latest`; the workflow refuses
  the other way round.

## Gates

```bash
npm run gates
```

Format, lint, types, TSDoc, build, types of the build on both TypeORM versions,
publint, arethetypeswrong, size, files in the tarball, npm audit, tests with at
least 90% coverage over both TypeORM versions (85% of the branches without the servers
in `TFE_PG_URL` and `TFE_MYSQL_URL`), examples and doc samples, and the
packed tarball in fresh projects. Then the versions, on your machine or in CI:

```bash
npm run test:matrix
```

## First release

Trusted publishing can only be set up for a package that exists on npm. So the
first version is staged from your computer, and every later one by the workflow.
The first version has no provenance statement, because it is not built on
GitHub.

1. Set up GitHub (see [the checklist](#setup-checklist)), push, and wait until
   `ci` is green on `main`.
2. Enter prerelease mode and make the version `1.0.0-next.0`, on a branch, by
   pull request:

   ```bash
   npx changeset pre enter next
   ```

   ```bash
   npx changeset version
   ```

   Not on a branch named `release/…`: the `npm-publish` environment accepts
   those. After the merge, close an open "chore: version packages" pull request:
   it still holds the plain `1.0.0`, and the workflow does not update it in
   prerelease mode.

3. On `main`, with a clean checkout and npm 11.15.0 or newer (`npm --version`;
   Node.js 22 comes with npm 10, which has no `npm stage`), sign in and run the
   gates:

   ```bash
   npm login
   ```

   ```bash
   yarn install --frozen-lockfile && npm run gates
   ```

4. Stage the version. `--provenance=false`, because provenance needs CI:

   ```bash
   npm stage publish --tag next --access public --provenance=false
   ```

   For a new package npm shows a public placeholder (`0.0.0-stage`). The real
   version stays hidden until step 5.

5. Compare the `shasum` of the output with `npm pack --json` of the same commit,
   then approve with 2FA, on npmjs.com or with the id of the output:

   ```bash
   npm stage approve ID
   ```

   `409 … automated review hasn't finished`: npm still checks the package. Wait
   some minutes and approve again; do not stage it again.

6. Check it from the registry:

   ```bash
   npm view typeorm-encryption-decryption dist-tags
   ```

   ```bash
   node scripts/runtimes.mjs --from-registry 1.0.0-next.0
   ```

   `latest` is still the empty placeholder, and `npm install` without `@next`
   installs that. Announce the package only after step 10.

7. Try the prerelease in a real application on a staging database.
8. Leave prerelease mode on a branch, merge, and merge the version pull request
   that follows (`1.0.0`):

   ```bash
   npx changeset pre exit
   ```

9. Set up the trusted publisher (see [the checklist](#setup-checklist)).
10. Run the `release` workflow with `1.0.0` and `latest`. Approve on GitHub, then
    on npmjs.com. The workflow waits up to 2 hours for that, tests the
    published version, and makes the tag and the GitHub Release.

A new trusted publisher expires if nothing is published with it within 2 days,
so do step 10 soon after step 9, or set it up again. Staging a version counts as
that first use (seen on npmjs.com on 2026-12-19; npm does not document it).

## Every later release

1. Merge the "chore: version packages" pull request.
2. Actions → `release` → Run workflow, with the version and `latest`.
3. Approve on GitHub, then on npmjs.com. Before you approve on npmjs.com, compare
   the shasum shown there with the one in the log of the job `Build and pack`.
   That job runs before anything that installs unlocked packages.
4. After it is done: the npm page shows the version, the provenance and the
   README; the GitHub Release exists.

## Rollback

Never `npm unpublish`. For a bad version `X` with the last good version `G`:

```bash
npm dist-tag add typeorm-encryption-decryption@G latest
```

```bash
npm deprecate typeorm-encryption-decryption@X "Broken: <one line>. Use G. See <issue URL>."
```

Then fix it with a new version. If `X` was the first version, there is no `G`:
deprecate it and publish the fix.

## Data-format incident

If a version writes values that others cannot read or find:

1. Move `latest` back and deprecate the version. Ask users not to run
   `reencrypt()` until the cause is known.
2. Say in a pinned issue: which versions, what symptom, and that values are not
   lost as long as the keys are kept.
3. Publish a version that reads both the right and the wrong values, with
   golden values for the case (`test/fixtures/golden.json`).

## Security incident

1. Answer the private report within 7 days.
2. Make a draft advisory with a private fork; fix and test it there.
3. Agree on a date with the reporter. Request a CVE in the advisory if it is
   warranted.
4. Release the fix, publish the advisory, and deprecate the affected versions
   with its URL.

A query shape that returns wrong rows or sends readable values is a security
incident, not an ordinary bug.

## New TypeORM versions

1. The `canary` workflow is red, or a new version is out: run the tests with it.
2. Read the changes of `driver/`, `query-runner/`, `query-builder/` and `entity-manager/` in
   that version.
3. Widen `peerDependencies` only after the whole matrix passes.

## Setup checklist

**GitHub**, once:

1. Settings → Environments → New environment `npm-publish` → Required
   reviewers: yourself; Deployment branches: `main` and `release/*`.
2. After the first push, because the rules would refuse it: Settings → Rules →
   Rulesets → New branch ruleset, named `main`, Active, with
   an empty bypass list, for the default branch: restrict deletions; block force
   pushes; require a pull request (0 approvals while there is one maintainer,
   because GitHub does not let you approve your own; allowed merge method:
   Squash); require the status checks `Lint, types, docs, package`,
   `Coverage, examples, docs samples`, `Windows` and `CodeQL`. `CodeQL` fails on
   a new finding; the job `analyze` only shows that the scan ran. Add
   `release/**` to the targets before you create the first release branch,
   because it can start a release too.
3. Settings → Advanced Security: secret scanning, push protection, Dependabot
   alerts, private vulnerability reporting.
4. Settings → Actions → General: workflow permissions "Read repository
   contents", and allow GitHub Actions to create pull requests.
5. About: the description of `package.json`, and the topics `typeorm nestjs
postgresql mysql mariadb sqlite encryption field-level-encryption aes-256-gcm blind-index
key-rotation kms pii typescript nodejs`.

**npm**, once:

1. Account → Two-Factor Authentication: for sign-in and for publishing.
2. After the first version: the package → Settings → Trusted Publisher → GitHub
   Actions: user `ismail-bs`, repository `typeorm-encryption-decryption`,
   workflow `release.yml`, environment `npm-publish`. Leave "Allow npm publish"
   and "Allow npm dist-tag" off, so that it can only stage.
3. The same page → Publishing access → "Require two-factor authentication and
   disallow tokens".
