# Contributing to cascade-reference-tables

This repository is a draft; no compatibility is promised before a numbered v1. [`README.md`](README.md) says where to
start for a builder, a host or an app, and [`CLAUDE.md`](CLAUDE.md) holds the rules a change here follows; read it before
you change a shape, a rule or a builder.

Report a security problem privately, by email to contact@cascadeprotocol.org, never in a public issue.

## The vocabulary

Table kinds come from [cascade-vocabulary](https://github.com/the-cascade-protocol/cascade-vocabulary).
The host reads it from `$CASCADE_VOCABULARY`, else from a checkout beside this repository named `cascade-vocabulary`, as
it is on disk, else fetches the head of its default branch into `.cache/`. Clone it beside this repository to work
offline. With no checkout beside it, two builds of one commit a day apart can read different vocabulary heads, so a
`build` in that mode writes the commit it read to `<out>/vocabulary.json` (as a package build does); offline, the host
uses the newest vocabulary already in `.cache/` and says it could not check for a newer one.

While you work, run one test file, for example `npm run build && node --test dist/host/test/feed.test.js`.

## Commits and pull requests

Do not put a closing keyword (`closes`, `fixes`, `resolves`) before an issue the pull request does not finish: GitHub
closes it whatever the rest of the sentence says.

## A change that spans two repositories

Nothing here pins cascade-vocabulary: CI reads its newest main, or the open pull request a line
`Depends-On: https://github.com/the-cascade-protocol/cascade-vocabulary/pull/<N>` in this pull request's description
names, merged into main. A change both need is a pair of pull requests, each naming the other on that line.

A hand-started release of an older commit is tested against today's vocabulary main, so an older commit that no longer
passes with it cannot be released: a release records the vocabulary it passed with.

A vocabulary pull request checks the tables' rows against its own row shapes by running `npm test` in a checkout of this
repository, after `npm ci`, with the vocabulary under test checked out beside it as `cascade-vocabulary` or named by
`$CASCADE_VOCABULARY`.

## Licence

Apache-2.0. The feed carries only freely publishable code systems, each with its own attribution; the README says what
it cannot hold and why, so check it before adding a source.
