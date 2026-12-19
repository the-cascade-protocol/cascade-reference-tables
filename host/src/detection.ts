import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { Refusal } from "./builder.js";
import { Feed, type MapsNow } from "./feed.js";
import {
  build,
  type BuildOptions,
  type Contract,
  type Outcome,
  type Seen,
  writeChecked,
} from "./pipeline.js";
import { DCAT, TABLES } from "./rdf.js";
import {
  BY_ANNOUNCEMENT,
  type Listing,
  matches,
  type Source,
} from "./source.js";

export type Fetch = typeof fetch;

/**
 * What a check found: nothing new, a version announced that a person builds by hand, or a release saved into a folder
 * with each file's `Last-Modified`.
 */
export type Checked =
  | { readonly found: "nothing new" }
  | { readonly found: "announced"; readonly version: string }
  | {
      readonly found: "new";
      readonly folder: string;
      readonly modified: ReadonlyMap<string, string>;
      /** The date of the newest `Last-Modified`, the publisher giving no release label. */
      readonly label: string;
    };

/**
 * Each file's checksums and newest `Last-Modified` as the feed's current versions of the source's series record them,
 * and as the last check saw them.
 */
function held(
  source: Source,
  feed: Feed,
  seen: Seen,
): Map<string, { checksums: Set<string>; modified?: string }> {
  const found = new Map<
    string,
    { checksums: Set<string>; modified?: string }
  >();
  const inputs = [
    ...source.series.flatMap((series) => [...feed.inputsOf(series.iri)]),
    ...Object.entries(seen.inputs),
  ];
  for (const [title, input] of inputs) {
    const before = found.get(title) ?? { checksums: new Set<string>() };
    before.checksums.add(input.checksum);
    if ((input.modified ?? "") > (before.modified ?? ""))
      before.modified = input.modified;
    found.set(title, before);
  }
  return found;
}

function xsdDateTime(httpDate: string | null): string | undefined {
  const time = Date.parse(httpDate ?? "");
  return Number.isNaN(time)
    ? undefined
    : new Date(time).toISOString().replace(/\.000Z$/, "Z");
}

/**
 * A conditional GET of each file of the source: `If-Modified-Since` its recorded `Last-Modified`. Nothing new when
 * every series has a version, one of them built by the builder at its present version and with the vocabulary's maps
 * as they are (`maps`, each checksum by its title), and every file answers 304, or 200 with a checksum recorded.
 * Otherwise every file is saved into the folder.
 */
export async function check(
  source: Source,
  feed: Feed,
  fetchWith: Fetch,
  folder: string,
  seen: Seen = { inputs: {} },
  now: string = new Date().toISOString(),
  maps?: ReadonlyMap<string, string>,
): Promise<Checked> {
  const mapsNow =
    maps === undefined ? undefined : { now: maps, seen: seen.inputs };
  if (source.detectedBy === BY_ANNOUNCEMENT)
    return checkAnnouncement(source, feed, fetchWith, mapsNow);
  if (source.detectedBy === `${TABLES}ReleaseApi`)
    return checkReleaseApi(source, feed, fetchWith, folder, seen, mapsNow);
  if (source.detectedBy === `${TABLES}FolderListing`)
    return checkFolderListing(
      source,
      feed,
      fetchWith,
      folder,
      seen,
      now,
      mapsNow,
    );
  if (source.detectedBy === `${TABLES}DatedUrl`)
    return checkDatedUrl(source, feed, fetchWith, folder, seen, now, mapsNow);
  if (source.detectedBy !== `${TABLES}ConditionalGet`)
    throw new Error(
      `the host cannot yet detect a release by ${source.detectedBy}`,
    );
  const recorded = held(source, feed, seen);
  const answers = new Map<string, { checksum?: string; modified?: string }>();
  await mkdir(folder, { recursive: true });
  try {
    for (const [name, url] of source.files) {
      const since = recorded.get(name)?.modified;
      const response = await fetchWith(url, {
        headers:
          since === undefined
            ? {}
            : { "If-Modified-Since": new Date(since).toUTCString() },
      });
      if (response.status === 304) {
        answers.set(name, {});
        continue;
      }
      if (!response.ok) throw new Error(`${url} answered ${response.status}`);
      const modified = xsdDateTime(response.headers.get("Last-Modified"));
      answers.set(name, {
        checksum: await save(response, join(folder, name)),
        ...(modified === undefined ? {} : { modified }),
      });
    }
    const changed = [...answers].some(
      ([name, { checksum }]) =>
        checksum !== undefined && !recorded.get(name)?.checksums.has(checksum),
    );
    const unbuilt = feed.unbuilt(
      source.series.map((series) => series.iri),
      source.builder.version,
      seen.builder,
      mapsNow,
    );
    if (!changed && !unbuilt) {
      await rm(folder, { recursive: true, force: true });
      return { found: "nothing new" };
    }
    const modified = new Map<string, string>();
    for (const [name, url] of source.files) {
      const { checksum } = answers.get(name)!;
      let when = answers.get(name)!.modified;
      if (checksum === undefined) {
        const response = await fetchWith(url);
        if (!response.ok) throw new Error(`${url} answered ${response.status}`);
        await save(response, join(folder, name));
        when = xsdDateTime(response.headers.get("Last-Modified"));
      }
      if (when !== undefined) modified.set(name, when);
    }
    const newest = [...modified.values()].sort().at(-1);
    return {
      found: "new",
      folder,
      modified,
      label: newest === undefined ? "unlabelled" : newest.slice(0, 10),
    };
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

/** A version's numbers, from the number it opens with: `2.10` is 2, 10. */
function versionParts(text: string): number[] | undefined {
  const found = /^\d+(\.\d+)*/.exec(text.trim());
  return found === null ? undefined : found[0].split(".").map(Number);
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const order = (a[i] ?? 0) - (b[i] ?? 0);
    if (order !== 0) return order;
  }
  return 0;
}

/**
 * Reads the publisher's public page and downloads nothing. The newest version the page names by the source's pattern
 * is announced when it is newer than every version of the source's series in the feed, or when a map the series were
 * built with has changed. A page that cannot be read, or names no version, is an error, never nothing new.
 */
async function checkAnnouncement(
  source: Source,
  feed: Feed,
  fetchWith: Fetch,
  maps?: MapsNow,
): Promise<Checked> {
  const { page, pattern } = source.announcement!;
  const response = await fetchWith(page);
  if (!response.ok) throw new Error(`${page} answered ${response.status}`);
  const text = await response.text();
  const named = [...text.matchAll(new RegExp(pattern, "gi"))].flatMap(
    (found) => {
      const parts = versionParts(found[1] ?? "");
      return parts === undefined ? [] : [{ version: found[1]!, parts }];
    },
  );
  if (named.length === 0)
    throw new Error(`${page} names no version by the pattern ${pattern}`);
  const newest = named.reduce((a, b) =>
    compareVersions(b.parts, a.parts) > 0 ? b : a,
  );
  const held = source.series.flatMap((series) =>
    feed.graph.objects(series.iri, `${DCAT}hasVersion`).flatMap((version) => {
      const parts = versionParts(feed.labelOf(version.value) ?? "");
      return parts === undefined ? [] : [parts];
    }),
  );
  return held.length > 0 &&
    held.every((parts) => compareVersions(newest.parts, parts) <= 0) &&
    (maps === undefined ||
      !feed.mapsChanged(
        source.series.map((series) => series.iri),
        maps,
      ))
    ? { found: "nothing new" }
    : { found: "announced", version: newest.version };
}

/** A response's body written to the path as it arrives; its SHA-256 in hex. */
async function save(response: Response, path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(
    response.body === null
      ? Readable.from([])
      : Readable.fromWeb(response.body as unknown as WebReadableStream),
    async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        hash.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(path),
  );
  return hash.digest("hex");
}

const MONTH = /^\d{4}-\d{2}/;

function monthAfter(month: string, step = 1): string {
  const total = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
  const next = total + step;
  return `${Math.floor(next / 12)}-${String((next % 12) + 1).padStart(2, "0")}`;
}

/** The newest month a current version of the source's series is labelled with. */
function latestMonth(source: Source, feed: Feed): string | undefined {
  return source.series
    .flatMap((series) => {
      const version = feed.current(series.iri);
      const month =
        version === undefined
          ? undefined
          : MONTH.exec(feed.labelOf(version) ?? "")?.[0];
      return month === undefined ? [] : [month];
    })
    .sort()
    .at(-1);
}

const MONTHS_LOOKED_BACK = 3;

/**
 * Asks for the file of the month after the newest version's, at the address the source gives it. Nothing new when the
 * publisher has none yet, unless the builder is newer than the version's, which re-reads the month it built. With no
 * version, the newest of the last few months that has a file is new. The release is labelled by its month; the
 * source's other files are taken as they are.
 */
async function checkDatedUrl(
  source: Source,
  feed: Feed,
  fetchWith: Fetch,
  folder: string,
  seen: Seen,
  now: string,
  maps?: MapsNow,
): Promise<Checked> {
  if (source.dated.size === 0)
    throw new Error(`${source.label} has no file with a dated address`);
  const latest = latestMonth(source, feed);
  const unbuilt = feed.unbuilt(
    source.series.map((series) => series.iri),
    source.builder.version,
    seen.builder,
    maps,
  );
  const modified = new Map<string, string>();
  await mkdir(folder, { recursive: true });
  const take = async (
    name: string,
    url: string,
    mayBeAbsent = false,
  ): Promise<boolean> => {
    const response = await fetchWith(url);
    if (mayBeAbsent && response.status === 404) {
      await response.body?.cancel();
      return false;
    }
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    const when = xsdDateTime(response.headers.get("Last-Modified"));
    await save(response, join(folder, name));
    if (when !== undefined) modified.set(name, when);
    return true;
  };
  const dated = [...source.dated];
  const takeMonth = async (month: string, mayBeAbsent = false) => {
    for (const [i, [name, template]] of dated.entries())
      if (
        !(await take(
          name,
          template.replaceAll("{month}", month),
          mayBeAbsent && i === 0,
        ))
      )
        return false;
    return true;
  };
  try {
    const months =
      latest === undefined
        ? Array.from({ length: MONTHS_LOOKED_BACK }, (_, i) =>
            monthAfter(now.slice(0, 7), -i),
          )
        : [monthAfter(latest)];
    let found: string | undefined;
    for (const month of months)
      if (await takeMonth(month, true)) {
        found = month;
        break;
      }
    if (found === undefined && latest !== undefined && unbuilt) {
      await takeMonth(latest);
      found = latest;
    }
    if (found === undefined) {
      await rm(folder, { recursive: true, force: true });
      return { found: "nothing new" };
    }
    for (const [name, url] of source.files)
      if (!source.dated.has(name)) await take(name, url);
    return { found: "new", folder, modified, label: found };
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

/** A release as the publisher's API lists it. */
interface Listed {
  readonly fileName: string;
  readonly releaseVersion: string;
  readonly downloadUrl: string;
}

function listed(entry: unknown): entry is Listed & { current: true } {
  const { fileName, releaseVersion, downloadUrl, current } = (entry ??
    {}) as Record<string, unknown>;
  return (
    current === true &&
    [fileName, releaseVersion, downloadUrl].every(
      (field) => typeof field === "string" && field !== "",
    )
  );
}

/**
 * Asks the publisher's API for its releases and takes the one it marks current. Nothing new when every series has a
 * version and the feed or the last check records that release's file; otherwise its zip is saved into the folder,
 * labelled by its release version.
 */
async function checkReleaseApi(
  source: Source,
  feed: Feed,
  fetchWith: Fetch,
  folder: string,
  seen: Seen,
  maps?: MapsNow,
): Promise<Checked> {
  const api = source.releaseApi ?? "";
  const response = await fetchWith(api);
  if (!response.ok) throw new Error(`${api} answered ${response.status}`);
  const answer = (await response.json()) as unknown;
  const current = Array.isArray(answer) ? answer.filter(listed) : [];
  if (current.length !== 1)
    throw new Error(
      `${api} lists ${current.length} current releases with a file, a version and a download URL, not one`,
    );
  const release = current[0]!;
  const unbuilt = feed.unbuilt(
    source.series.map((series) => series.iri),
    source.builder.version,
    seen.builder,
    maps,
  );
  if (!unbuilt && held(source, feed, seen).has(release.fileName))
    return { found: "nothing new" };
  const download = await fetchWith(release.downloadUrl);
  if (!download.ok)
    throw new Error(`${release.downloadUrl} answered ${download.status}`);
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  await save(download, join(folder, basename(release.fileName)));
  return {
    found: "new",
    folder,
    modified: new Map(),
    label: release.releaseVersion,
  };
}

/** An entry of a folder listing: a folder or a file, and the time the listing gives it. */
interface Entry {
  readonly name: string;
  readonly url: string;
  readonly folder: boolean;
  readonly modified?: string;
}

/** A listing's time, `8/13/2026  2:25 PM` as IIS writes it, as an `xsd:dateTime`. */
function listedTime(text: string): string | undefined {
  const found =
    /(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})\s*([AP]M)/i.exec(text);
  if (found === null) return undefined;
  const [, month, day, year, hour, minute, half] = found;
  const hours = (Number(hour) % 12) + (half!.toUpperCase() === "PM" ? 12 : 0);
  const two = (n: string | number) => String(n).padStart(2, "0");
  return `${year}-${two(month!)}-${two(day!)}T${two(hours)}:${minute}:00Z`;
}

/** The links of an HTML folder listing below its own address, each with the text before it on its line as its time. */
async function listingOf(fetchWith: Fetch, url: string): Promise<Entry[]> {
  const response = await fetchWith(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const html = await response.text();
  const entries: Entry[] = [];
  const link = /<a\s[^>]*href="([^"]+)"[^>]*>/gi;
  let previous = 0;
  for (let found = link.exec(html); found !== null; found = link.exec(html)) {
    const before = html
      .slice(previous, found.index)
      .split(/<br\s*\/?>|\n/i)
      .pop()!;
    previous = link.lastIndex;
    const target = new URL(found[1]!.replace(/&amp;/g, "&"), url).href;
    if (!target.startsWith(url) || target === url) continue;
    const folder = target.endsWith("/");
    const name = decodeURIComponent(
      target.slice(url.length).replace(/\/$/, ""),
    );
    if (name.includes("/")) continue;
    const modified = listedTime(before);
    entries.push({
      name,
      url: target,
      folder,
      ...(modified === undefined ? {} : { modified }),
    });
  }
  return entries;
}

/** The release folders in effect on the day, newest first, each with the date it took effect. */
function inEffect(
  listing: Listing,
  entries: readonly Entry[],
  day: string,
): { entry: Entry; effective: string }[] {
  return entries
    .filter((entry) => entry.folder)
    .flatMap((entry) =>
      listing.releaseFolders.flatMap((kind) => {
        const year = new RegExp(kind.namePattern, "i").exec(entry.name)?.[1];
        if (year === undefined) return [];
        const effective = `${Number(year) + kind.yearOffset}${kind.effectiveFrom.slice(1)}`;
        return effective <= day ? [{ entry, effective }] : [];
      }),
    )
    .sort(
      (a, b) =>
        b.effective.localeCompare(a.effective) ||
        b.entry.name.localeCompare(a.entry.name),
    );
}

/**
 * Reads the publisher's folder listing, and takes each file the source names from the newest release folder in effect
 * that has it: a file matching its name, or a zip matching its archive's. Nothing new when every series has a version
 * and the feed or the last check records every file taken with the time the listing gives it; otherwise they are
 * saved into the folder, labelled by the date the newest folder they came from took effect.
 */
async function checkFolderListing(
  source: Source,
  feed: Feed,
  fetchWith: Fetch,
  folder: string,
  seen: Seen,
  now: string,
  maps?: MapsNow,
): Promise<Checked> {
  const listing = source.listing!;
  const folders = inEffect(
    listing,
    await listingOf(fetchWith, listing.url),
    now.slice(0, 10),
  );
  const listed = new Map<string, Entry[]>();
  const taken = new Map<string, Entry>();
  let label = "";
  for (const [title, file] of listing.files) {
    let found = false;
    for (const { entry, effective } of folders) {
      if (!listed.has(entry.url))
        listed.set(entry.url, await listingOf(fetchWith, entry.url));
      const candidates = listed
        .get(entry.url)!
        .filter(
          (candidate) =>
            !candidate.folder &&
            (matches(file.namePattern, candidate.name) ||
              (file.archivePattern !== undefined &&
                /\.zip$/i.test(candidate.name) &&
                matches(file.archivePattern, candidate.name))),
        );
      if (candidates.length === 0) continue;
      for (const candidate of candidates) taken.set(candidate.name, candidate);
      if (effective > label) label = effective;
      found = true;
      break;
    }
    if (!found)
      throw new Error(
        `no release folder in effect at ${listing.url} has a file for ${title}`,
      );
  }
  const unbuilt = feed.unbuilt(
    source.series.map((series) => series.iri),
    source.builder.version,
    seen.builder,
    maps,
  );
  const recorded = held(source, feed, seen);
  if (
    !unbuilt &&
    [...taken.values()].every(
      ({ name, modified }) =>
        modified !== undefined && recorded.get(name)?.modified === modified,
    )
  )
    return { found: "nothing new" };
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  const modified = new Map<string, string>();
  for (const { name, url, modified: when } of taken.values()) {
    const response = await fetchWith(url);
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    await save(response, join(folder, name));
    if (when !== undefined) modified.set(name, when);
  }
  return { found: "new", folder, modified, label };
}

/** Checks the source, and builds what the publisher has when it is new: the release is saved under `<out>/release/`. */
export async function buildLatest(
  contract: Contract,
  options: Omit<BuildOptions, "release" | "label" | "modified"> & {
    readonly fetch: Fetch;
    readonly seen?: Seen;
  },
): Promise<Outcome[] | "nothing new" | { readonly announced: string }> {
  const feed = await Feed.readOrEmpty(options.feed);
  const checked = await check(
    options.source,
    feed,
    options.fetch,
    join(options.out, "release"),
    options.seen,
    options.now,
    contract.vocabulary.mapChecksums(),
  ).catch(async (error: unknown) => {
    await writeChecked(
      options.out,
      options.source,
      options.now,
      {
        notChecked: error instanceof Error ? error.message : String(error),
      },
      options.seen,
    );
    throw error;
  });
  if (checked.found === "nothing new") {
    await writeChecked(
      options.out,
      options.source,
      options.now,
      "nothing new",
      {
        inputs: options.seen?.inputs ?? {},
        builder: options.source.builder.version,
      },
    );
    return "nothing new";
  }
  if (checked.found === "announced") {
    await mkdir(options.out, { recursive: true });
    await writeFile(
      join(options.out, "announced.json"),
      `${JSON.stringify(
        {
          source: basename(options.source.folder),
          label: options.source.label,
          version: checked.version,
          command: `npm run host -- build ${basename(options.source.folder)} --release <folder> --label ${checked.version} --out build/${basename(options.source.folder)} --feed feed/feed.ttl`,
        },
        null,
        2,
      )}\n`,
    );
    await writeChecked(
      options.out,
      options.source,
      options.now,
      "announced",
      options.seen,
    );
    return { announced: checked.version };
  }
  return build(contract, {
    ...options,
    release: checked.folder,
    label: checked.label,
    modified: checked.modified,
  }).catch(async (error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    await writeChecked(
      options.out,
      options.source,
      options.now,
      { notChecked: reason },
      options.seen,
    );
    const failed = `${options.source.label} could not be built: ${reason}`;
    throw error instanceof Refusal
      ? new Refusal(failed)
      : new Error(failed, { cause: error });
  });
}
