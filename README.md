# cascade-reference-tables

The project's reference tables, kept current from open publishers: the contract a table builder and its host
follow, the host, the builders of the open sources, and the feed apps read. The design and its steps are
[the-cascade-protocol/cascade-vocabulary#60](https://github.com/the-cascade-protocol/cascade-vocabulary/issues/60).

**DRAFT: no compatibility is promised before a numbered v1.**

| you are building         | start at                                                                               |
| ------------------------ | -------------------------------------------------------------------------------------- |
| a builder                | [`builder/`](builder/), with [`fixtures/builder/`](fixtures/builder/) as an example    |
| a host                   | [`shapes/`](shapes/) and [`rules/`](rules/)                                            |
| an app that reads tables | [`feed/`](feed/), with [`fixtures/feeds/valid/`](fixtures/feeds/valid/) as a test feed |

Table kinds and their rows are [cascade-vocabulary](https://github.com/the-cascade-protocol/cascade-vocabulary)'s, at its
newest main; a package build names the commit it was tested with in its `vocabulary.json`.

## Docs

- [The Cascade hub](https://reference.cascadeprotocol.org/): where to go for each thing, and every repository.
- [This repository's site](https://the-cascade-protocol.github.io/cascade-reference-tables/): the tables and the feed this repository publishes.

## What the public feed cannot hold

The feed never holds SNOMED CT or CPT value-set expansions or hierarchy. SNOMED CT ids with names are openly publishable
from the Global Patient Set (CC BY-ND 4.0), which the project does not use for membership.

The reason: the UMLS licence §3 forbids redistributing subsets; SNOMED CT's Affiliate Licence §2.7 requires access
control and §2.2.4 limits extracting a substantial portion; CPT needs an AMA licence for every use.

The feed publishes only freely publishable code systems, each with its own attribution: LOINC and UCUM carry their
notices (UCUM's verbatim); RxNorm, MED-RT, CVX, NDC and HL7 THO are public; ICD-10-CM is cleared for US use, with CDC's
attribution and disclaimer; HCPCS Level II is published without its CPT and CDT rows (VSAC's "hcpcs" system also carries
them).

What that costs a rule that checks a value set:

| rule checks              | free codes cover                                         | effect                                                                                                                                                                                                                    |
| ------------------------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| lab tests                | 92-100%                                                  | none                                                                                                                                                                                                                      |
| medications              | ~100%                                                    | none                                                                                                                                                                                                                      |
| diagnoses                | 4-82% across diabetes, hypertension, CKD and hepatitis C | a list that says who a rule applies to (people with diabetes) lacks a code: a missed question. A list that is evidence of something done or an exclusion (colonoscopy done; colon removed) lacks a code: a false question |
| procedures (colonoscopy) | ~4%                                                      | nearly every colonoscopy is missed: only Medicare's screening G-codes are free (FIT, FOBT and sDNA tests are LOINC)                                                                                                       |

A licensed list is published as its definition (its VSAC OID or URL and version, or ECL) and built where the licence is
held: [#68](https://github.com/the-cascade-protocol/cascade-reference-tables/issues/68).

This is not legal advice; the [licence reading](https://github.com/the-cascade-protocol/cascade-reference-tables/issues/68) is on #68.

## The host

On Node 24:

```sh
npm ci
npm test
npm run host -- test [<source>...]
npm run host -- check <source> [--checked <checked.json>]
npm run host -- build <source> [--release <folder> --label <text>] [--out build] [--feed feed/feed.ttl] [--releases <owner/repo>] [--checked <checked.json>]
npm run host -- publish --site <folder> --repository <owner/repo> [--releases <owner/repo>] [--rows <folder>]... [<checked.json>...]
```

A source is a folder under `builders/`, or a path. Without `--release`, `build` checks the publisher and builds what
it has when it is new, keeping its files in `<out>/release/`; for a source detected by a release API, a release is
its one zip, in `--release`'s folder too, for one detected by a folder listing, every file the check took, and for one
detected by a dated address, the file of the month after the newest version's, labelled by that month. A source
detected by its announcement is never downloaded: `build` without `--release` writes `<out>/announced.json` when its
public page names a newer version, and a person builds it with `--release <folder> --label <version>` from a release
they unzipped outside every repository. `--checked` reads what the last check saw from a `checked.json`. The host reads the vocabulary from
`$CASCADE_VOCABULARY`, else the sibling checkout `../cascade-vocabulary`, else the commit a package build's
`vocabulary.json` names, else the head of its default branch, each commit fetched into `.cache/`.

A Node program uses the host as a package, installing a build of a commit of main:
`npm install --save-exact https://github.com/the-cascade-protocol/cascade-reference-tables/releases/download/package-builds/cascade-reference-tables-0.0.0-commit-<commit>.tgz`.
It imports `readContract`,
`readSource`, `sourceFolder`, `loadBuild` and `buildLatest` from `cascade-reference-tables`, and passes
`readContract` the vocabulary folder it uses. A builder outside this repository imports from
`cascade-reference-tables/builder` and is loaded from the compiled `build.js` it provides beside its
`source.ttl`.

## The builders

| builder                                                                  | reads                                                                                                            |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| [`builders/cdc-cvx/`](builders/cdc-cvx/)                                 | CDC's CVX codes and vaccine groups                                                                               |
| [`builders/cdc-icd-10-cm/`](builders/cdc-icd-10-cm/)                     | CDC's ICD-10-CM order file and conversion table                                                                  |
| [`builders/nlm-rxnorm-prescribable/`](builders/nlm-rxnorm-prescribable/) | NLM's prescribable RxNorm content                                                                                |
| [`builders/ncbi-clinvar/`](builders/ncbi-clinvar/)                       | NCBI's monthly ClinVar `variant_summary` and current `hgvs4variation`                                            |
| [`builders/va-med-rt/`](builders/va-med-rt/)                             | VA's MED-RT drug classes of FDA's labelling, and the class names                                                 |
| [`builders/regenstrief-loinc/`](builders/regenstrief-loinc/)             | Regenstrief's LOINC release: code names, code status, panel members and lab headings by cascade-vocabulary's map |

LOINC is built by hand from a release a person downloaded, under [its licence](https://loinc.org/license/): the
credit it asks for is each version's, and what carries a third party's copyright notice is left out.

## The feed

**https://the-cascade-protocol.github.io/cascade-reference-tables/feed.ttl**, a DRAFT. Beside it, `checked.json` says when each
source was last checked, and `rows/` holds each series' current rows and the rows they revise. Every version's rows
and the publisher's input it was built from are kept in this repository's GitHub releases, but for an input its source
marks not archived because its publisher keeps it, and every input of a source whose licence's policy archives none. A
source names one of the licences in [`vocab/licences.ttl`](vocab/licences.ttl), which says what each permits and the
tables' policy under it; one whose policy publishes no rows is refused.

A version is published through review:

1. `watch.yml`, daily, checks each source. For a new release, it builds and runs the checks, creates the GitHub
   release, and opens a pull request from `watch/<source>` with the row differences.
2. Merging the pull request runs `publish.yml`, which deploys the site. Each rows file is checked against its
   checksum and its version's name first.
3. `keep-alive.yml`, on every push and pull request, enables `watch.yml` again, and warns of a source not checked
   in three days.

Apache-2.0. Each table states its own licence.
