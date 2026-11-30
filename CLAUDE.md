# cascade-reference-tables — Agent Context

- **No comment, `rdfs:comment` or `sh:description` that restates a name, a constraint or another file.**
  Rename instead.
- **No reasoning in files.** Why goes in the commit message.

## The rules

- **Standards, not inventions.** A source, a series and a version are DCAT, DCTERMS, PROV and SPDX. A new term goes
  in `vocab/tables.ttl`, and only where none of those has one.
- **Table kinds are cascade-vocabulary's**, at its newest main. Nothing here defines what a row means.
- **A builder knows its source and nothing else.** It never touches the network, a file it was not handed, or a
  pod. The host detects, downloads, checks, names and publishes.
- **A source's declaration is RDF** (`source.ttl`), checked by `shapes/source.shapes.ttl`. Its code is only the
  mapping from the release's lines to rows.
- **A build is deterministic:** the same release gives the same rows, by meaning. Conformance runs it twice.
- **A published version is never changed or removed.** A change is a new version that revises the current one.
- **Tests assert meaning, never bytes.** One test per behaviour, on the smallest input that shows it.
- **Nothing a version records names a host.** A series is a `urn:uuid:`, a version is named by its content, and
  the feed's address is configuration.

## Conventions

- Dependencies are pinned exactly.
- Conventional commits: `feat(host): ...`, `feat(cdc-cvx): ...`, `fix(shapes): ...`.
