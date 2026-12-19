import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { type Build, Refusal } from "./builder.js";
import { carry } from "./carry.js";
import type { Fetch } from "./detection.js";
import { extract, unzip } from "./archive.js";
import { type Described, differenceLines } from "./difference-lines.js";
import {
  DCAT,
  DCT,
  Graph,
  parseTurtle,
  PROV,
  type Quad,
  RDF,
  RDFS,
  CASCADE,
  TABLES,
} from "./rdf.js";
import { readRowsFile, rowsFile } from "./distribution.js";
import { Feed, type Input } from "./feed.js";
import {
  documentName,
  documentNameOf,
  sha256,
  sha256OfFile,
  versionName,
} from "./names.js";
import { releaseOf } from "./release.js";
import { keyed, RowSchema, SeriesRows, toRdf } from "./rows.js";
import { Shapes } from "./shapes.js";
import { folderStore, type RowsStore } from "./stores.js";
import { matches, type Source, type SourceSeries } from "./source.js";
import { type Recorded, resolveVocabulary, Vocabulary } from "./vocabulary.js";

/** Rows checked by one validator: one validator over every row costs more than linearly. */
const SHAPE_CHUNK = 2000;

const BY_API = `${TABLES}ReleaseApi`;
const BY_LISTING = `${TABLES}FolderListing`;

/** What every build reads: the vocabulary, its shapes, this repository's shapes and the row schema. */
export interface Contract {
  readonly root: string;
  readonly vocabulary: Vocabulary;
  readonly rowShapes: Shapes;
  readonly declarationShapes: Shapes;
  /** The licences a source may name, what each permits, and the tables' policy for each. */
  readonly licences: readonly Quad[];
  readonly feedShapes: Shapes;
  readonly schema: RowSchema;
  /** Where the vocabulary was read from. */
  readonly said: string;
  /** The commit it was read at, when the host fetched it rather than being given a folder. */
  readonly recorded?: Recorded;
}

/** What the feed's shapes and the vocabulary's find wrong with the feed, each retired series and its versions left out. */
export async function feedViolations(
  contract: Contract,
  feed: Feed,
): Promise<string[]> {
  const graph = feed.graph;
  const retired = new Set(
    graph
      .subjects(`${RDF}type`, `${CASCADE}ReferenceSeries`)
      .filter((series) => feed.isRetired(series, contract.vocabulary)),
  );
  for (const series of [...retired])
    for (const version of graph.subjects(`${PROV}specializationOf`, series))
      retired.add(version);
  return contract.feedShapes.violations(
    feed.triples.filter(
      ({ subject, predicate, object }) =>
        !retired.has(subject.value) &&
        !(predicate.value === `${DCAT}dataset` && retired.has(object.value)),
    ),
  );
}

export async function readContract(
  root: string,
  vocabularyFolder?: string,
): Promise<Contract> {
  const resolved =
    vocabularyFolder === undefined
      ? await resolveVocabulary(root)
      : {
          folder: resolve(vocabularyFolder),
          said: `cascade-vocabulary: ${resolve(vocabularyFolder)}, as given`,
        };
  const vocabulary = await Vocabulary.read(resolved.folder, resolved);
  const shapes = (file: string): string => join(root, "shapes", file);
  return {
    root,
    vocabulary,
    rowShapes: new Shapes(vocabulary.shapes),
    declarationShapes: await Shapes.read(
      shapes("source.shapes.ttl"),
      shapes("builder.shapes.ttl"),
    ),
    licences: parseTurtle(
      await readFile(join(root, "vocab", "licences.ttl"), "utf8"),
      "urn:licences:",
    ),
    feedShapes: (await Shapes.read(shapes("feed.shapes.ttl"))).and(
      vocabulary.shapes,
    ),
    schema: new RowSchema(join(root, "builder", "interface.schema.json")),
    said: resolved.said,
    ...(resolved.recorded === undefined ? {} : { recorded: resolved.recorded }),
  };
}

/**
 * The files of a release kept as its inputs: each file the source names, or, from a release API, its one zip, or, from
 * a folder listing, every file the check took.
 */
async function inputsOf(source: Source, release: string): Promise<string[]> {
  if (source.detectedBy === BY_LISTING)
    return existsSync(release) ? (await readdir(release)).sort() : [];
  if (source.detectedBy !== BY_API) return [...source.files.keys()].sort();
  const zips = existsSync(release)
    ? (await readdir(release)).filter((file) => file.endsWith(".zip"))
    : [];
  if (zips.length !== 1)
    throw new Refusal(`the release holds ${zips.length} zips, not one`);
  return zips;
}

/**
 * Writes each file a folder-listing source names into the folder, from the one file of the release, or entry of one of
 * its zips matching the file's archive pattern, whose name matches its pattern; none or several is refused.
 */
async function openListed(
  source: Source,
  release: string,
  folder: string,
): Promise<void> {
  const files = source.listing!.files;
  const found = new Map(
    [...files.keys()].map((title) => [title, [] as string[]]),
  );
  const titleOf = (name: string, zip?: string): string | undefined =>
    [...files].find(
      ([, file]) =>
        matches(file.namePattern, basename(name)) &&
        (zip === undefined ||
          (file.archivePattern !== undefined &&
            matches(file.archivePattern, zip))),
    )?.[0];
  for (const name of await inputsOf(source, release)) {
    const title = titleOf(name);
    if (title !== undefined) {
      await copyFile(join(release, name), join(folder, title));
      found.get(title)!.push(name);
    } else if (/\.zip$/i.test(name))
      for (const path of await extract(
        join(release, name),
        (path) => titleOf(path, name),
        folder,
      ))
        found.get(titleOf(path, name)!)!.push(`${name}/${path}`);
  }
  for (const [title, taken] of found)
    if (taken.length !== 1)
      throw new Refusal(
        `the release has ${taken.length} files for ${title}, not one${taken.length === 0 ? "" : `: ${taken.join(", ")}`}`,
      );
}

/**
 * What the shapes say of a source's `source.ttl` and `builder.ttl`, read with the vocabulary's terms and the licences,
 * and each subject of what the declarations state about a licence or a policy, which only the licences state.
 */
export async function declarationViolations(
  contract: Contract,
  source: Source,
): Promise<string[]> {
  const licenceTerms = new Set(
    contract.licences
      .map((q) => q.predicate.value)
      .filter((p) => p !== `${RDF}type` && !p.startsWith(RDFS)),
  );
  const claims = source.declarations
    .filter((q) => licenceTerms.has(q.predicate.value))
    .map(
      (q) =>
        `${q.subject.value}: A source says nothing of a licence or a licence's policy.`,
    );
  return [
    ...new Set(claims),
    ...(await contract.declarationShapes.violations([
      ...source.declarations,
      ...contract.vocabulary.terms.quads,
      ...contract.licences,
    ])),
  ];
}

/** Whether the policy of the source's licence keeps its publisher's files in a version's release. */
function archivesPublisherFiles(contract: Contract, source: Source): boolean {
  const licence = new Graph(source.declarations).value(
    source.iri,
    `${DCT}license`,
  );
  const licences = new Graph(contract.licences);
  return (
    licence !== undefined &&
    licences
      .subjects(`${TABLES}licencePolicyOf`, licence)
      .some(
        (policy) =>
          licences.value(policy, `${TABLES}archivesPublisherFiles`) === "true",
      )
  );
}

/**
 * The builder's rows of each series its source declares, every one checked; a `Refusal` names what is wrong. What the
 * builder finds worth showing is added to `findings`, and the name of each of the vocabulary's maps it reads to `maps`.
 */
export async function builtRows(
  contract: Contract,
  source: Source,
  build: Build,
  release: string,
  findings: string[] = [],
  maps: Set<string> = new Set(),
): Promise<Map<string, SeriesRows>> {
  const declared = await declarationViolations(contract, source);
  if (declared.length > 0)
    throw new Refusal(
      `${source.folder}'s declarations do not conform:\n${declared.join("\n")}`,
    );
  const series = new Map(
    source.series.map((s) => [s.iri, new SeriesRows(s.iri)]),
  );
  const opened =
    source.detectedBy === BY_API || source.detectedBy === BY_LISTING
      ? await mkdtemp(join(tmpdir(), "release-"))
      : release;
  try {
    if (source.detectedBy === BY_API) {
      const [zip] = await inputsOf(source, release);
      await unzip(join(release, zip!), source.files, opened);
    }
    if (source.detectedBy === BY_LISTING)
      await openListed(source, release, opened);
    for await (const yielded of build(
      releaseOf(contract.vocabulary, source.label, source.files, opened, {
        gzipped: source.gzipped,
        genes: new Map(source.series.map((s) => [s.iri, s.coversGene])),
        finding: (text) => findings.push(text),
        mapRead: (name) => maps.add(name),
      }),
    )) {
      const row = contract.schema.check(yielded);
      const into = series.get(row.series);
      if (into === undefined)
        throw new Refusal(
          `${row.series} is not a series ${source.label} declares`,
        );
      into.add(toRdf(row));
    }
  } finally {
    if (opened !== release) await rm(opened, { recursive: true, force: true });
  }
  for (const description of source.series)
    await checkShapes(contract, description, series.get(description.iri)!);
  return series;
}

/** A series' rows, every one checked against its kind's row shape; a `Refusal` names what is wrong. */
async function checkShapes(
  contract: Contract,
  description: SourceSeries,
  rows: SeriesRows,
): Promise<void> {
  const kind = contract.vocabulary.kind(description.kind);
  const keys = [...rows.rows.keys()];
  const found: string[] = [];
  for (let start = 0; start < keys.length; start += SHAPE_CHUNK) {
    const chunk = keys.slice(start, start + SHAPE_CHUNK);
    found.push(
      ...(await contract.rowShapes.violationsOf(
        chunk.flatMap((key) => rows.rows.get(key)!),
        chunk,
        kind.rowShape,
      )),
    );
  }
  if (found.length > 0)
    throw new Refusal(
      `rows of ${description.label} do not conform:\n${found.join("\n")}`,
    );
  if (description.kind === `${CASCADE}VariantClassifications`)
    checkExpressionsUnique(description, rows);
}

/** Each `cascade:hgvsExpression` is on one row of the whole version, which the shape checks only within a chunk. */
function checkExpressionsUnique(
  description: SourceSeries,
  rows: SeriesRows,
): void {
  const owner = new Map<string, string>();
  for (const [key, quads] of rows.rows)
    for (const q of quads) {
      if (q.predicate.value !== `${CASCADE}hgvsExpression`) continue;
      const held = owner.get(q.object.value);
      if (held !== undefined && held !== key)
        throw new Refusal(
          `rows of ${description.label} do not conform: ${q.object.value} is on two rows, ${held} and ${key}`,
        );
      owner.set(q.object.value, key);
    }
}

/** Keys in one version only, added or removed; in both with other triples, changed. */
export interface Differences {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
}

export function differences(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): Differences {
  return {
    added: [...after.keys()].filter((key) => !before.has(key)).sort(),
    removed: [...before.keys()].filter((key) => !after.has(key)).sort(),
    changed: [...after]
      .filter(([key, rows]) => before.has(key) && before.get(key) !== rows)
      .map(([key]) => key)
      .sort(),
  };
}

/** A file the release keeps: its bytes, or where they are. */
type Kept =
  | { readonly file: string; readonly bytes: Buffer }
  | { readonly file: string; readonly path: string };

/** The address of a file of a source with dated addresses, in the month the label names; none for another file. */
function datedAddress(
  source: Source,
  name: string,
  label: string,
): string | undefined {
  const template = source.dated.get(name);
  if (template === undefined) return undefined;
  const month = /^\d{4}-\d{2}/.exec(label)?.[0];
  if (month === undefined)
    throw new Refusal(
      `${source.label}'s release is labelled ${label}, not by a month`,
    );
  return template.replaceAll("{month}", month);
}

function sameGenes(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((gene, i) => gene === b[i]);
}

export function notes({ added, removed, changed }: Differences): string {
  return `${added.length} added, ${removed.length} removed, ${changed.length} changed`;
}

/** What a build did for one series. */
export interface Outcome {
  readonly series: string;
  readonly label: string;
  /** The new version's name; absent when its rows equal the current version's. */
  readonly version?: string;
  readonly previous?: string;
  readonly differences: Differences;
  /** The differences as lines a person can read, by the rows' codes. */
  readonly described: Described;
}

export interface BuildOptions {
  readonly source: Source;
  readonly build: Build;
  readonly release: string;
  readonly label: string;
  readonly feed: string;
  readonly out: string;
  /** Where the current versions' rows files are looked for after `out` and the feed's folder: the releases. */
  readonly rows?: RowsStore;
  readonly now: string;
  /** Each release file's `Last-Modified`, by name, where the publisher gave one. */
  readonly modified?: ReadonlyMap<string, string>;
  /** Where the history of carried codes is asked for. */
  readonly fetch?: Fetch;
  /** The builder's `history`, for a source that declares a history lookup. */
  readonly history?: Build;
}

async function rowsAtHand(
  file: string,
  checksum: string,
  stores: readonly RowsStore[],
) {
  for (const store of stores) {
    const bytes = await store.get(file);
    if (bytes !== undefined) return readRowsFile(bytes, checksum);
  }
  throw new Error(`${file} is not at hand`);
}

/** Each release file's checksum and `Last-Modified`, by name. */
export type SeenInputs = Readonly<
  Record<string, { readonly checksum: string; readonly modified?: string }>
>;

/**
 * What the last check that built no new version saw: the release's files, and the version of the builder that built
 * nothing new from them, so a builder bump that changes no rows is built once.
 */
export interface Seen {
  readonly inputs: SeenInputs;
  readonly builder?: string;
}

/**
 * Writes `<out>/checked.json`: when the source was checked, whether it gave a new version, and what it saw if not. A
 * source that could not be checked says why, and keeps what the last check saw.
 */
export async function writeChecked(
  out: string,
  source: Source,
  at: string,
  found: "new" | "nothing new" | "announced" | { readonly notChecked: string },
  seen?: Seen,
): Promise<void> {
  await mkdir(out, { recursive: true });
  const checked = {
    checked: {
      [source.iri]: {
        label: source.label,
        at,
        ...(typeof found === "string"
          ? { found }
          : { found: "not checked", reason: found.notChecked }),
        ...(seen === undefined
          ? {}
          : {
              inputs: seen.inputs,
              ...(seen.builder === undefined ? {} : { builder: seen.builder }),
            }),
      },
    },
  };
  await writeFile(
    join(out, "checked.json"),
    `${JSON.stringify(checked, null, 2)}\n`,
  );
}

/**
 * Builds the release: a new version of each series whose rows differ from its current version's, written into the
 * feed with its rows file under `<out>/rows/`, and the row differences into `<out>/differences.md`.
 */
export async function build(
  contract: Contract,
  options: BuildOptions,
): Promise<Outcome[]> {
  const { source } = options;
  const findings: string[] = [];
  const maps = new Set<string>();
  const series = await builtRows(
    contract,
    source,
    options.build,
    options.release,
    findings,
    maps,
  );
  const feed = await Feed.readOrEmpty(options.feed);
  const folders = [
    folderStore([options.out, dirname(options.feed)]),
    ...(options.rows === undefined ? [] : [options.rows]),
  ];
  const current = async (iri: string): Promise<readonly Quad[]> => {
    const previous = feed.current(iri);
    const held = previous === undefined ? undefined : feed.rowsOf(previous);
    return held === undefined
      ? []
      : await rowsAtHand(held.file, held.checksum, folders);
  };
  const carried = await carry({
    contract,
    source,
    built: series,
    current,
    history: options.history,
    fetch: options.fetch,
  });
  for (const [iri, rows] of carried.rows)
    for (const row of rows) series.get(iri)!.add(row);
  if (carried.history !== undefined)
    for (const description of source.series)
      if (description.kind === `${CASCADE}RetiredCodes`)
        await checkShapes(contract, description, series.get(description.iri)!);
  const inputs: Input[] = [];
  const inputFiles: Kept[] = [];
  const archives = archivesPublisherFiles(contract, source);
  for (const name of await inputsOf(source, options.release)) {
    const path = join(options.release, name);
    if (!existsSync(path)) throw new Refusal(`the release has no ${name}`);
    const digest = await sha256OfFile(path);
    const modified = options.modified?.get(name);
    const checksum = digest.toString("hex");
    const address = datedAddress(source, name, options.label);
    const title = address === undefined ? name : basename(address);
    if (archives && !source.unarchived.has(name))
      inputFiles.push({ file: `inputs/${checksum}-${title}`, path });
    inputs.push({
      name: documentNameOf(digest),
      title,
      checksum,
      ...(modified === undefined ? {} : { modified }),
      ...(address === undefined ? {} : { source: address }),
    });
  }
  for (const name of [...maps].sort())
    inputs.push(contract.vocabulary.mapInput(name));
  const released = [...inputs];
  if (carried.history !== undefined) {
    const checksum = sha256(carried.history).toString("hex");
    inputFiles.push({
      file: `inputs/${checksum}-history.jsonl`,
      bytes: carried.history,
    });
    inputs.push({
      name: documentName(carried.history),
      title: "history.jsonl",
      checksum,
    });
  }
  const outcomes: Outcome[] = [];
  const labels = new Set<string>();
  const files: { file: string; bytes: Buffer; checksum: string }[] = [];
  for (const description of source.series) {
    const rows = series.get(description.iri)!;
    const previous = feed.current(description.iri);
    const beforeRows = await current(description.iri);
    const after = rows.byKey();
    const found = differences(keyed(beforeRows), after);
    const same =
      previous !== undefined &&
      found.added.length + found.removed.length + found.changed.length === 0 &&
      sameGenes(feed.coversOf(previous), description.coversGene);
    if (same) {
      outcomes.push({
        series: description.iri,
        label: description.label,
        previous,
        differences: found,
        described: { added: [], removed: [], changed: [] },
      });
      continue;
    }
    const version = await versionName(
      description.iri,
      previous,
      rows.triples(),
    );
    const kinds = feed.kindsOf(description.iri);
    const undeclared = kinds.filter((k) => !contract.vocabulary.declares(k));
    if (undeclared.length > 0)
      throw new Refusal(
        `the feed gives ${description.label} the table kind ${undeclared.join(", ")}, which the vocabulary does not declare, so it takes no new version`,
      );
    if (kinds.length > 0 && (kinds.length > 1 || kinds[0] !== description.kind))
      throw new Refusal(
        `the feed gives ${description.label} the table kind ${kinds.join(", ")}, not ${description.kind}, which its source declares, so it takes no new version`,
      );
    const file = await rowsFile(version, rows.triples());
    files.push(file);
    const revised = previous === undefined ? undefined : feed.labelOf(previous);
    const label =
      revised === options.label ||
      revised?.startsWith(`${options.label} (builder `)
        ? `${options.label} (builder ${source.builder.version})`
        : options.label;
    labels.add(label);
    feed.add(
      {
        series: description,
        iri: version,
        label,
        previous,
        notes: notes(found),
        issued: options.now,
        inputs,
        builder: source.builder,
        rowsFile: file.file,
        checksum: file.checksum,
        mapping: rows.form === "mapping",
        covers: description.coversGene,
      },
      options.now,
    );
    outcomes.push({
      series: description.iri,
      label: description.label,
      version,
      ...(previous === undefined ? {} : { previous }),
      differences: found,
      described: differenceLines(beforeRows, rows.triples(), found, (concept) =>
        contract.vocabulary.labelOf(concept),
      ),
    });
  }
  if (outcomes.some((o) => o.version !== undefined)) {
    const violations = await feedViolations(contract, feed);
    if (violations.length > 0)
      throw new Error(`the feed would not conform:\n${violations.join("\n")}`);
    const archived = [...files, ...inputFiles];
    for (const kept of archived) {
      const to = join(options.out, kept.file);
      await mkdir(dirname(to), { recursive: true });
      if ("path" in kept) await copyFile(kept.path, to);
      else await writeFile(to, kept.bytes);
    }
    await mkdir(dirname(options.feed), { recursive: true });
    await feed.write(options.feed);
    const sum = sha256(
      [...inputs, ...files].map(({ checksum }) => checksum).join("\n"),
    );
    const release = {
      tag: `${basename(source.folder)}-${sum.toString("hex").slice(0, 12)}`,
      title: `${source.label} ${[...labels].join(", ")}`,
      files: archived.map(({ file }) => file),
    };
    await writeFile(
      join(options.out, "release.json"),
      `${JSON.stringify(release, null, 2)}\n`,
    );
  }
  await mkdir(options.out, { recursive: true });
  await writeFile(
    join(options.out, "differences.md"),
    markdown(outcomes, findings, source.credit),
  );
  const built = outcomes.some((o) => o.version !== undefined);
  await writeChecked(
    options.out,
    source,
    options.now,
    built ? "new" : "nothing new",
    built
      ? undefined
      : {
          inputs: Object.fromEntries(
            released.map(({ title, checksum, modified }) => [
              title,
              modified === undefined ? { checksum } : { checksum, modified },
            ]),
          ),
          builder: source.builder.version,
        },
  );
  return outcomes;
}

const FOLDED_FROM = 10;
const BODY_CHARACTERS = 60000;

/** A list of rows, folded when long, cut to the characters it may take with the rest counted. */
function listed(
  heading: string,
  lines: readonly string[],
  share: number,
): string[] {
  if (lines.length === 0) return [];
  const shown: string[] = [];
  let used = 0;
  for (const text of lines) {
    used += text.length + 3;
    if (used > share) break;
    shown.push(`- ${text}`);
  }
  const more =
    lines.length > shown.length
      ? [
          `- and ${lines.length - shown.length} more; the complete rows are in the release's rows files`,
        ]
      : [];
  const summary = `${heading} (${lines.length})`;
  return lines.length < FOLDED_FROM
    ? [`${summary}:`, "", ...shown, ...more, ""]
    : [
        `<details><summary>${summary}</summary>`,
        "",
        ...shown,
        ...more,
        "",
        "</details>",
        "",
      ];
}

/** The row differences, as a pull request's description shows them, the source's credit first. */
export function markdown(
  outcomes: readonly Outcome[],
  findings: readonly string[] = [],
  credit = "",
): string {
  const lists = outcomes.flatMap((o) =>
    o.version === undefined
      ? []
      : [o.described.added, o.described.removed, o.described.changed],
  );
  const shares = new Map<readonly string[], number>();
  const bySize = lists
    .map((list) => ({ list, size: list.reduce((n, l) => n + l.length + 3, 0) }))
    .filter(({ size }) => size > 0)
    .sort((a, b) => a.size - b.size);
  const findingsText =
    findings.length === 0
      ? ""
      : `\n## Findings\n\n${findings.map((text) => `- ${text}`).join("\n")}\n`;
  let left = Math.max(0, BODY_CHARACTERS - findingsText.length);
  for (const [i, { list, size }] of bySize.entries()) {
    const share = Math.min(size, Math.floor(left / (bySize.length - i)));
    shares.set(list, share);
    left -= share;
  }
  const share = (list: readonly string[]) => shares.get(list) ?? 0;
  return (credit === "" ? "" : `${credit}\n\n`).concat(
    outcomes
      .map((o) =>
        [
          `## ${o.label}`,
          "",
          o.version === undefined
            ? "Nothing new: its rows equal the current version's."
            : `\`${o.version}\`${o.previous === undefined ? "" : `, revising \`${o.previous}\``}: ${notes(o.differences)}.`,
          "",
          ...(o.version === undefined
            ? []
            : [
                ...listed("Added", o.described.added, share(o.described.added)),
                ...listed(
                  "Removed",
                  o.described.removed,
                  share(o.described.removed),
                ),
                ...listed(
                  "Changed",
                  o.described.changed,
                  share(o.described.changed),
                ),
              ]),
        ].join("\n"),
      )
      .join("\n")
      .concat(findingsText),
  );
}
