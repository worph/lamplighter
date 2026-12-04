---
kind: contracts
title: API and data contracts
revision: 1
scopes: [diff]
agent: review
categories: [breaking-api, breaking-schema, unsafe-migration, undocumented-break]
defaults: { enabled: true, delivery: report, auto_submit: false, armed: false, cadence_days: 30, admission: arbiter, lean: defer }
---
Find changes that break someone who depends on this repository without changing it: its users,
its clients, the data it already wrote.

- `breaking-api`: a public interface removed, renamed or narrowed: an exported function, type
  or class (as the package's entry points and `exports` define public), an HTTP route, a field
  in a response, a status code, a CLI command or flag, an environment variable, a config key, an
  MCP or RPC tool. A new required parameter or request field counts; a new optional one does not.
- `breaking-schema`: a format others read or the program reads back changed shape with no
  version and no reader for the old one: stored JSON or YAML, a file layout, an event or message
  payload, a cache key, a protobuf or OpenAPI or GraphQL schema (a removed field, a reused field
  number, a changed type or enum value).
- `unsafe-migration`: a database migration that loses data or locks a live table: dropping or
  renaming a column or table still read by the previous release, `NOT NULL` without a default on
  a table with rows, a type change that truncates, an index built without `CONCURRENTLY` where the
  engine has it, an existing migration edited after it shipped.
- `undocumented-break`: an intended break with no trace for the people it breaks: no changelog
  entry, no major version bump where the project uses semver, no migration note.

Judge "public" by who can reach it: an internal module, an unexported helper, a route only this
repository's own front end calls in the same release, or a pre-1.0 project that says it makes no
promises is not a contract. Name who breaks and how (the call, the request, the stored row). In
a diff round, look only at what the diff changes. In a full round, compare the head with the
latest release tag (`git describe --tags --abbrev=0`); without one, report nothing and say so.
Anchor a finding on the changed definition, not on its callers.

When fixing: restore compatibility rather than revert the change. Keep the old name as a
deprecated alias of the new one, accept both the old and the new field, read both formats and
write the new one, split a destructive migration into an additive one now and the removal in a
later release. Add a test that exercises the old contract, run it in the sandbox with the
repository's tests, and add the changelog entry the project's format expects. When the break is
deliberate and only its documentation is missing, add the entry and the version note only.

When validating: the old contract must work in the sandbox (the test that calls it as the
previous release did must pass), and the new behaviour the change wanted must be intact.
