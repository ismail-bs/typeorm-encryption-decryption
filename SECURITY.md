# Security policy

## Supported versions

The newest version on the npm tag `latest` gets security fixes.

## Reporting a vulnerability

Please do not open a public issue. Report privately through GitHub: on the
repository page open **Security → Report a vulnerability**. Include what you
found, the versions, and how to reproduce it, with fake keys and data only.

You can expect an answer within 7 days, and a fix or a plan within 30 days for
confirmed problems. Fixes are developed in a private fork, credited if you
wish, and get a CVE when warranted. The process is in
[docs/RELEASING.md](docs/RELEASING.md#security-incident).

## Scope

In scope:

- reading an encrypted value without the key, or changing one unnoticed;
- **a repository, `EntityManager` or query builder that returns wrong rows for an
  encrypted column, or sends a readable value to the database**;
- values or keys in errors, warnings or logs of this package.

Out of scope: the limits in [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md),
such as an attacker with the keys, values copied between rows, visible lengths,
and SQL written as text.

This package has not had an independent security audit.
