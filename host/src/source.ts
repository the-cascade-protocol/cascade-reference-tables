import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { Build } from "./builder.js";
import type { SeriesDescription } from "./feed.js";
import {
  DCAT,
  DCT,
  Graph,
  parseTurtle,
  type Quad,
  type Term,
  RDF,
  RDFS,
  CASCADE,
  TABLES,
} from "./rdf.js";

/** A kind of release folder: the folders whose name matches, dated by the one year the pattern's group gives. */
export interface ReleaseFolder {
  readonly namePattern: string;
  /** The day of the year it takes effect, as `xsd:gMonthDay` writes it: `--10-01`. */
  readonly effectiveFrom: string;
  readonly yearOffset: number;
}

/** A file of a release found in a folder listing: its name pattern, and the pattern of the zips that may hold it. */
export interface ListedFile {
  readonly namePattern: string;
  readonly archivePattern?: string;
}

export const BY_ANNOUNCEMENT = `${TABLES}Announcement`;

export const matches = (pattern: string, name: string): boolean =>
  new RegExp(pattern, "i").test(name);

/** A source detected by its folder listing: the listing, its kinds of release folder, and each file by its name. */
export interface Listing {
  readonly url: string;
  readonly releaseFolders: readonly ReleaseFolder[];
  readonly files: ReadonlyMap<string, ListedFile>;
}

/** A series a source declares, whether its rows are kept when their code leaves the release, and the genes it covers. */
export interface SourceSeries extends SeriesDescription {
  readonly carriesForward: boolean;
  /** The `cascade:coversGene` symbols the declaration states, sorted. */
  readonly coversGene: readonly string[];
}

const GZIP = "https://www.iana.org/assignments/media-types/application/gzip";

/** Where the history of a code is asked for: its code system, and the address with `{code}` where the code goes. */
export interface HistoryLookup {
  readonly system: string;
  readonly urlTemplate: string;
}

/** A source folder: its declaration (`source.ttl`), its builder's (`builder.ttl`), and its code (`build.ts`). */
export interface Source {
  readonly folder: string;
  readonly iri: string;
  readonly label: string;
  readonly detectedBy: string;
  /** The publisher's list of releases, for a source detected by its release API. */
  readonly releaseApi?: string;
  /** The publisher's folder of release folders, for a source detected by its folder listing. */
  readonly listing?: Listing;
  /**
   * The public page that announces a release, and the pattern whose one group is a version, for a source detected by
   * its announcement. Each file is named by its path in the release's folder.
   */
  readonly announcement?: { readonly page: string; readonly pattern: string };
  /** The credit its publisher asks for. */
  readonly credit: string;
  /**
   * Each file of a release by its name, the last segment of where it is: its download URL, or, for a source detected
   * by its release API, its path in the release's zip.
   */
  readonly files: ReadonlyMap<string, string>;
  /** The names of the files that are gzip. */
  readonly gzipped: ReadonlySet<string>;
  /** The names of the files a version names and the release does not keep. */
  readonly unarchived: ReadonlySet<string>;
  /** For a source detected by a dated address, the files whose address holds `{month}`, by name. */
  readonly dated: ReadonlyMap<string, string>;
  readonly series: readonly SourceSeries[];
  readonly historyLookup?: HistoryLookup;
  readonly builder: {
    readonly iri: string;
    readonly label: string;
    readonly version: string;
  };
  /** `source.ttl`'s and `builder.ttl`'s triples, for the shapes. */
  readonly declarations: readonly Quad[];
}

/** The folder a source names: a folder under `builders/`, or a path. */
export function sourceFolder(root: string, name: string): string {
  const under = join(root, "builders", name);
  return existsSync(under) ? under : resolve(name);
}

function only(found: readonly string[], what: string, folder: string): string {
  if (found.length !== 1)
    throw new Error(`${folder} declares ${found.length} ${what}, not one`);
  return found[0]!;
}

export async function readSource(folder: string): Promise<Source> {
  const read = async (file: string): Promise<Quad[]> =>
    parseTurtle(
      await readFile(join(folder, file), "utf8"),
      pathToFileURL(join(folder, file)).href,
    );
  const declarations = [
    ...(await read("source.ttl")),
    ...(await read("builder.ttl")),
  ];
  const graph = new Graph(declarations);
  const iri = only(
    graph.subjects(`${RDF}type`, `${TABLES}Source`),
    "sources",
    folder,
  );
  const builder = only(
    graph.subjects(`${RDF}type`, `${TABLES}Builder`),
    "builders",
    folder,
  );
  const value = (subject: string | Term, predicate: string): string =>
    graph.value(subject, predicate) ?? "";
  const files = new Map<string, string>();
  const gzipped = new Set<string>();
  const unarchived = new Set<string>();
  const dated = new Map<string, string>();
  const announced = value(iri, `${TABLES}detectedBy`) === BY_ANNOUNCEMENT;
  for (const distribution of graph.objects(iri, `${DCAT}distribution`)) {
    const template = graph.value(distribution, `${TABLES}urlTemplate`);
    const where =
      template ??
      graph.value(distribution, `${DCAT}downloadURL`) ??
      graph.value(distribution, `${DCT}title`) ??
      "";
    const name =
      template !== undefined
        ? value(distribution, `${DCT}title`)
        : announced
          ? where
          : decodeURIComponent(where.split("/").pop() ?? "");
    files.set(name, where);
    if (template !== undefined) dated.set(name, template);
    if (graph.value(distribution, `${DCAT}compressFormat`) === GZIP)
      gzipped.add(name);
    if (graph.value(distribution, `${TABLES}archived`) === "false")
      unarchived.add(name);
  }
  const lookup = graph.one(iri, `${TABLES}historyLookup`);
  const historyLookup =
    lookup === undefined
      ? undefined
      : {
          system: value(lookup, `${TABLES}codeSystem`),
          urlTemplate: value(lookup, `${TABLES}urlTemplate`),
        };
  const releaseApi = graph.value(iri, `${TABLES}releaseApi`);
  const announcementPage = graph.value(iri, `${TABLES}announcementPage`);
  const listingUrl = graph.value(iri, `${TABLES}folderListing`);
  const listing =
    listingUrl === undefined
      ? undefined
      : {
          url: listingUrl,
          releaseFolders: graph
            .objects(iri, `${TABLES}releaseFolder`)
            .map((folder) => ({
              namePattern: value(folder, `${TABLES}namePattern`),
              effectiveFrom: value(folder, `${TABLES}effectiveFrom`),
              yearOffset: Number(value(folder, `${TABLES}yearOffset`)),
            })),
          files: new Map(
            graph.objects(iri, `${DCAT}distribution`).map((file) => {
              const archivePattern = graph.value(
                file,
                `${TABLES}archivePattern`,
              );
              return [
                value(file, `${DCT}title`),
                {
                  namePattern: value(file, `${TABLES}namePattern`),
                  ...(archivePattern === undefined ? {} : { archivePattern }),
                },
              ];
            }),
          ),
        };
  return {
    folder,
    iri,
    label: value(iri, `${RDFS}label`),
    detectedBy: value(iri, `${TABLES}detectedBy`),
    ...(releaseApi === undefined ? {} : { releaseApi }),
    ...(listing === undefined ? {} : { listing }),
    ...(announcementPage === undefined
      ? {}
      : {
          announcement: {
            page: announcementPage,
            pattern: value(iri, `${TABLES}namePattern`),
          },
        }),
    credit: value(iri, `${DCT}bibliographicCitation`),
    ...(historyLookup === undefined ? {} : { historyLookup }),
    files,
    gzipped,
    unarchived,
    dated,
    series: graph
      .subjects(`${DCT}source`, iri)
      .sort()
      .map((series) => ({
        iri: series,
        label: value(series, `${RDFS}label`),
        description: value(series, `${DCT}description`),
        kind: value(series, `${CASCADE}tableKind`),
        source: iri,
        license: value(iri, `${DCT}license`),
        publisher: value(iri, `${DCT}publisher`),
        credit: value(iri, `${DCT}bibliographicCitation`),
        carriesForward: ["true", "1"].includes(
          value(series, `${TABLES}carriesForward`),
        ),
        coversGene: graph
          .objects(series, `${CASCADE}coversGene`)
          .map((gene) => gene.value)
          .sort(),
      })),
    builder: {
      iri: builder,
      label: value(builder, `${RDFS}label`),
      version: value(builder, `${TABLES}builderVersion`),
    },
    declarations,
  };
}

/** The builder's module: as `tsc` compiled it under `dist/` for a folder in `root`, else the folder's own `build.js`. */
async function loadModule(
  root: string,
  folder: string,
): Promise<{ default: Build; history?: Build }> {
  const inside = relative(resolve(root), resolve(folder));
  const outside =
    inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside);
  const compiled = outside
    ? join(folder, "build.js")
    : join(root, "dist", inside, "build.js");
  if (!existsSync(compiled))
    throw new Error(
      outside
        ? `${compiled} does not exist; a builder outside the repository provides its compiled build.js beside its source.ttl`
        : `${compiled} is not built; run npm run build`,
    );
  return (await import(pathToFileURL(compiled).href)) as {
    default: Build;
    history?: Build;
  };
}

/** The builder's code: its default export. */
export async function loadBuild(root: string, folder: string): Promise<Build> {
  return (await loadModule(root, folder)).default;
}

/** The builder's `history` export; a source that declares a history lookup, and a builder with none, is an error. */
export async function loadHistory(
  root: string,
  folder: string,
): Promise<Build | undefined> {
  const { history } = await loadModule(root, folder);
  if (history === undefined && (await readSource(folder)).historyLookup)
    throw new Error(
      `${folder} declares a history lookup, and its build module has no history export`,
    );
  return history;
}
