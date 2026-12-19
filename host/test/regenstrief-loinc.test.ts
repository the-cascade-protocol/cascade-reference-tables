import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { appendFile, cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Feed } from "../src/feed.js";
import { canonical } from "../src/names.js";
import {
  build,
  builtRows,
  type Contract,
  readContract,
} from "../src/pipeline.js";
import { csv } from "../src/readers.js";
import { CASCADE, OWL, parseTurtle, SKOS } from "../src/rdf.js";
import { keyed, type SeriesRows, toRdf } from "../src/rows.js";
import { loadBuild, readSource } from "../src/source.js";
import { refusal, releaseFolder } from "./release-folder.js";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const FOLDER = join(ROOT, "builders", "regenstrief-loinc");
const FIXTURE = join(FOLDER, "fixtures", "release");
/** The vocabulary's lab headings map and its app codes, copied, so an edit to the vocabulary's turns nothing here red. */
const VOCABULARY_COPY = join(FOLDER, "fixtures", "vocabulary");
const SIBLING = join(ROOT, "..", "cascade-vocabulary");
const MAP_TITLE = "cascade-vocabulary/maps/lab-headings.ttl";

const NAMES = "urn:uuid:b6ba7e56-1361-4d73-abef-42efe31e6943";
const STATUS = "urn:uuid:8caff025-8214-4910-81d7-16dfac334dae";
const MEMBERS = "urn:uuid:bc968e29-9f45-4160-b910-a70a06bbca9c";
const HEADINGS = "urn:uuid:441f6c82-a978-4438-b59c-c85ad82e280c";
const DCT = "http://purl.org/dc/terms/";
const TERMS = "LoincTable/Loinc.csv";
const MAP_TO = "LoincTable/MapTo.csv";
const PANELS = "AccessoryFiles/PanelsAndForms/PanelsAndForms.csv";
const CODE_STEM = "http://loinc.org/rdf/";
const HAS_MEMBER = "http://purl.obolibrary.org/obo/RO_0002351";
const CURATED = "https://w3id.org/semapv/vocab/ManualMappingCuration";

let contract: Contract;

type Edits = Partial<Record<string, (text: string) => string>>;

/** The text with the one place `from` is replaced; an edit that finds no such place, or several, fails loudly. */
function swap(text: string, from: string, to: string): string {
  const parts = text.split(from);
  assert.equal(parts.length, 2, `${from} is not in the text exactly once`);
  return parts.join(to);
}

/** The number of the line holding the text, counted from 1. */
function lineOf(text: string, needle: string): number {
  return text.slice(0, text.indexOf(needle)).split("\n").length;
}

/** The rows of the fixture release with the files edited as given, read with the contract given. */
async function built(
  edits: Edits,
  using: Contract = contract,
): Promise<Map<string, SeriesRows>> {
  const { folder, remove } = await releaseFolder();
  try {
    await cp(FIXTURE, folder, { recursive: true });
    for (const [file, edit] of Object.entries(edits)) {
      const path = join(folder, file);
      await writeFile(path, edit!(await readFile(path, "utf8")));
    }
    return await builtRows(
      using,
      await readSource(FOLDER),
      await loadBuild(ROOT, FOLDER),
      folder,
    );
  } finally {
    await remove();
  }
}

function codeOf(iri: string): string {
  return iri.slice(CODE_STEM.length);
}

function namedCodes(rows: Map<string, SeriesRows>): Set<string> {
  return new Set([...rows.get(NAMES)!.rows.keys()].map(codeOf));
}

interface Member {
  readonly panel: string;
  readonly member: string;
  readonly sequence: number;
  readonly required?: string;
}

function membersOf(rows: Map<string, SeriesRows>): Member[] {
  const byRow = new Map<string, Record<string, string>>();
  for (const q of rows.get(MEMBERS)!.triples()) {
    const row = byRow.get(q.subject.value) ?? {};
    byRow.set(q.subject.value, row);
    row[q.predicate.value] = q.object.value;
  }
  return [...byRow.values()]
    .map((row) => ({
      panel: codeOf(row[`${OWL}annotatedSource`]!),
      member: codeOf(row[`${OWL}annotatedTarget`]!),
      sequence: Number(row[`${CASCADE}panelSequence`]),
      ...(row[`${CASCADE}observationRequiredInPanel`] === undefined
        ? {}
        : { required: row[`${CASCADE}observationRequiredInPanel`]! }),
    }))
    .sort(
      (a, b) =>
        a.panel.localeCompare(b.panel) ||
        a.sequence - b.sequence ||
        a.member.localeCompare(b.member),
    );
}

/** The label of each named code. */
function labelsOf(rows: Map<string, SeriesRows>): Map<string, string> {
  return new Map(
    rows
      .get(NAMES)!
      .triples()
      .filter((q) => q.predicate.value === `${SKOS}prefLabel`)
      .map((q) => [codeOf(q.subject.value), q.object.value]),
  );
}

/** The given columns of each record of a release file. */
async function recordsOf(
  file: string,
  columns: readonly string[],
): Promise<Record<string, string>[]> {
  const records: Record<string, string>[] = [];
  for await (const row of csv(join(FIXTURE, file), file, columns))
    records.push(Object.fromEntries(columns.map((c) => [c, row.get(c)])));
  return records;
}

/** What differs between what the builder wrote and the release's own fields. */
async function editedFields(
  labels: ReadonlyMap<string, string>,
  members: readonly Member[],
): Promise<string[]> {
  const edited: string[] = [];
  const names = new Map(
    (await recordsOf(TERMS, ["LOINC_NUM", "LONG_COMMON_NAME"])).map((r) => [
      r.LOINC_NUM!,
      r.LONG_COMMON_NAME!,
    ]),
  );
  for (const [code, label] of labels)
    if (names.get(code) !== label)
      edited.push(`${code}: "${label}" is not "${names.get(code)}"`);
  const listed = new Set(
    (
      await recordsOf(PANELS, [
        "ParentLoinc",
        "Loinc",
        "SEQUENCE",
        "ObservationRequiredInPanel",
      ])
    ).map((r) =>
      [r.ParentLoinc, r.Loinc, r.SEQUENCE, r.ObservationRequiredInPanel].join(
        "|",
      ),
    ),
  );
  for (const m of members)
    if (
      !listed.has([m.panel, m.member, m.sequence, m.required ?? ""].join("|"))
    )
      edited.push(
        `${m.panel} has the member ${m.member} at ${m.sequence} as ${m.required ?? "unstated"}, which the release does not list`,
      );
  return edited;
}

const refused: [
  what: string,
  file: string,
  from: string,
  to: string,
  reason: (text: string) => string,
][] = [
  [
    "a panel member that is a part, not a LOINC code",
    PANELS,
    '"2160-0","R"',
    '"LP7819-8","R"',
    (text) =>
      `${PANELS} line ${lineOf(text, "LP7819-8")} has "LP7819-8", which is no LOINC code`,
  ],
  [
    "a code of the names that is an answer list, not a LOINC code",
    TERMS,
    '"100854-9","1","TRIAL"',
    '"LL1001-8","1","TRIAL"',
    (text) =>
      `${TERMS} line ${lineOf(text, "LL1001-8")} has "LL1001-8", which is no LOINC code`,
  ],
  [
    "a replacement that is an answer, not a LOINC code",
    MAP_TO,
    '"1009-0","1007-4"',
    '"1009-0","LA6576-8"',
    (text) =>
      `${MAP_TO} line ${lineOf(text, "LA6576-8")} has "LA6576-8", which is no LOINC code`,
  ],
  [
    "a panel member the names do not carry",
    PANELS,
    '"2160-0","R"',
    '"9999-9","R"',
    () => `${PANELS} gives 24320-4 the member 9999-9, which ${TERMS} lacks`,
  ],
  [
    "a panel the names do not carry",
    PANELS,
    '"10322","24320-4","10325"',
    '"10322","9999-9","10325"',
    (text) =>
      `${PANELS} line ${lineOf(text, "9999-9")} is of the panel 9999-9, which ${TERMS} lacks`,
  ],
  [
    "a code with no display name",
    TERMS,
    '"Respiratory rate"',
    '""',
    (text) =>
      `${TERMS} line ${lineOf(text, '"9279-1"')} gives 9279-1 no LONG_COMMON_NAME`,
  ],
  [
    "a status the builder does not map",
    TERMS,
    '"2","ACTIVE","","Respiratory rate"',
    '"2","SUPERSEDED","","Respiratory rate"',
    (text) =>
      `${TERMS} line ${lineOf(text, "SUPERSEDED")} has the status "SUPERSEDED", which this builder does not map`,
  ],
  [
    "a code given twice",
    TERMS,
    '"Ser/Plas"\n"2345-7"',
    '"Ser/Plas"\n"2160-0","1","ACTIVE","","Creatinine","CHEM","Creatinine","Ser/Plas"\n"2345-7"',
    (text) =>
      `${TERMS} line ${lineOf(text, '"Creatinine","CHEM"')} repeats 2160-0`,
  ],
  [
    "a column the builder reads gone",
    TERMS,
    '"LONG_COMMON_NAME"',
    '"LONG_NAME"',
    () => `${TERMS} has no column LONG_COMMON_NAME`,
  ],
  [
    "a record of another width",
    TERMS,
    '"Respiratory rate"',
    '"Respiratory rate","x"',
    (text) =>
      `${TERMS} line ${lineOf(text, '"x"')}: Invalid Record Length: columns length is 8, got 9 on line ${lineOf(text, '"x"')}`,
  ],
  [
    "a replacement the names lack",
    MAP_TO,
    '"1009-0","1007-4"',
    '"1009-0","9999-9"',
    (text) =>
      `${MAP_TO} line ${lineOf(text, "9999-9")} replaces 1009-0 with 9999-9, which ${TERMS} lacks`,
  ],
  [
    "a sequence that is no integer",
    PANELS,
    '"10325","3"',
    '"10325","three"',
    (text) =>
      `${PANELS} line ${lineOf(text, "three")} has the SEQUENCE "three", which is no integer`,
  ],
  [
    "a ParentId that is no number",
    PANELS,
    '"10322","24320-4","10325"',
    '"x","24320-4","10325"',
    (text) =>
      `${PANELS} line ${lineOf(text, '"x"')} has the ParentId "x", which is no number`,
  ],
];

/** A change of one place in a release file, and what it should leave out of the rows. */
const noticed: [
  what: string,
  file: string,
  from: string,
  to: string,
  panels: string[],
  codes: string[],
][] = [
  [
    "a notice on a row of the panel",
    PANELS,
    '"10326","1","2345-7","R","",""',
    '"10326","1","2345-7","R","(c) a third party",""',
    ["24320-4"],
    [],
  ],
  [
    "an additional copyright on a row of the panel",
    PANELS,
    '"10325","3","2160-0","R","",""',
    '"10325","3","2160-0","R","","(c) a third party"',
    ["24320-4"],
    [],
  ],
  [
    "a notice on a member",
    TERMS,
    '"2345-7","1","ACTIVE",""',
    '"2345-7","1","ACTIVE","(c) a third party"',
    ["24320-4"],
    ["2345-7"],
  ],
  [
    "a notice on the panel itself",
    TERMS,
    '"24320-4","1","ACTIVE",""',
    '"24320-4","1","ACTIVE","(c) a third party"',
    ["24320-4"],
    ["24320-4"],
  ],
];

const header =
  '"ParentId","ParentLoinc","ID","SEQUENCE","Loinc","ObservationRequiredInPanel","EXTERNAL_COPYRIGHT_NOTICE","AdditionalCopyright"\n';
const panels = (rows: string[]): Edits => ({
  [PANELS]: () =>
    header +
    rows
      .map((row) =>
        row
          .split(",")
          .map((field) => `"${field}"`)
          .concat('"",""')
          .join(","),
      )
      .join("\n") +
    "\n",
});

const copies: [what: string, rows: string[], expected: Member[]][] = [
  [
    "reads its own copy, not a nested one with a lower ParentId, and not the panel as its own member",
    [
      "5,24320-4,9,1,2160-0,R",
      "10,24320-4,10,360,24320-4,",
      "10,24320-4,11,2,2345-7,",
    ],
    [{ panel: "24320-4", member: "2345-7", sequence: 2 }],
  ],
  [
    "reads the copy with the lowest ParentId, counted as numbers, when it has no copy of its own",
    ["10,24320-4,12,1,2160-0,R", "9,24320-4,13,2,2345-7,O"],
    [{ panel: "24320-4", member: "2345-7", sequence: 2, required: "O" }],
  ],
  [
    "gives a member listed at two places as two rows",
    [
      "10,24320-4,10,360,24320-4,",
      "10,24320-4,11,4,2160-0,C",
      "10,24320-4,12,9,2160-0,O",
    ],
    [
      { panel: "24320-4", member: "2160-0", sequence: 4, required: "C" },
      { panel: "24320-4", member: "2160-0", sequence: 9, required: "O" },
    ],
  ],
];

/**
 * The builder reads a LOINC release a person downloaded: code names, code status, panel members and, by the
 * vocabulary's map, lab headings. LOINC's licence shapes it: nothing carrying a third party's copyright notice is
 * published, and no field is edited.
 */
describe("Lab codes and panels from Regenstrief's LOINC · builders/regenstrief-loinc", () => {
  let base: Map<string, SeriesRows>;
  let live: Contract;
  let removeCopy: () => Promise<void>;

  before(async () => {
    live = await readContract(ROOT);
    const { folder, remove } = await releaseFolder();
    removeCopy = remove;
    await cp(
      join(live.vocabulary.folder, "ontologies"),
      join(folder, "ontologies"),
      { recursive: true },
    );
    await cp(
      join(VOCABULARY_COPY, "lab-headings.ttl"),
      join(folder, "maps", "lab-headings.ttl"),
    );
    contract = await readContract(ROOT, folder);
    base = await built({});
  });
  after(() => removeCopy());

  describe("given a line LOINC would not write", () => {
    for (const [what, file, from, to, reason] of refused)
      it(`refuses ${what}`, async () => {
        let edited = "";
        const message = await refusal(
          built({
            [file]: (text) => {
              edited = swap(text, from, to);
              return edited;
            },
          }),
        );
        assert.equal(message, reason(edited));
      });
  });

  describe("given a third party's copyright notice", () => {
    const left = new Map<string, { panels: string[]; codes: string[] }>();
    const panelsOf = (rows: Map<string, SeriesRows>) =>
      new Set(membersOf(rows).map((m) => m.panel));

    before(async () => {
      for (const [what, file, from, to] of noticed) {
        const rows = await built({ [file]: (text) => swap(text, from, to) });
        left.set(what, {
          panels: [...panelsOf(base)]
            .filter((panel) => !panelsOf(rows).has(panel))
            .sort(),
          codes: [...namedCodes(base)]
            .filter((code) => !namedCodes(rows).has(code))
            .sort(),
        });
      }
    });

    /** Whether everything a case should leave out is left out, whatever else is. */
    const leavesOut = (what: string): void => {
      const [, , , , panels, codes] = noticed.find(([name]) => name === what)!;
      const found = left.get(what)!;
      assert.deepEqual(
        panels.filter((panel) => !found.panels.includes(panel)),
        [],
        `${what}: panels not left out`,
      );
      assert.deepEqual(
        codes.filter((code) => !found.codes.includes(code)),
        [],
        `${what}: codes not left out`,
      );
    };

    it("leaves out the whole panel when a row of it carries a notice", () => {
      leavesOut("a notice on a row of the panel");
      leavesOut("an additional copyright on a row of the panel");
    });

    it("leaves out a member's name and the panel when the member carries one", () => {
      leavesOut("a notice on a member");
    });

    it("leaves out the panel and its name when the panel itself carries one", () => {
      leavesOut("a notice on the panel itself");
    });

    it("leaves out nothing else", () => {
      assert.deepEqual(
        [...panelsOf(base)].sort(),
        ["24318-8", "24320-4", "55175-4", "85353-1", "85354-9"],
        "the fixture's panels",
      );
      for (const [what, , , , panels, codes] of noticed)
        assert.deepEqual(
          left.get(what),
          { panels, codes },
          `${what}: what is left out`,
        );
    });
  });

  describe("given a retired code", () => {
    let withNotice: Map<string, SeriesRows>;
    const replacements = (rows: Map<string, SeriesRows>) => {
      const found = new Map<string, string[]>();
      for (const q of rows.get(STATUS)!.triples()) {
        const code = codeOf(q.subject.value);
        found.set(code, found.get(code) ?? []);
        if (q.predicate.value === `${DCT}isReplacedBy`)
          found.get(code)!.push(codeOf(q.object.value));
      }
      return found;
    };

    before(async () => {
      withNotice = await built({
        [TERMS]: (text) =>
          swap(
            text,
            '"1007-4","1","ACTIVE",""',
            '"1007-4","1","ACTIVE","(c) a third party"',
          ),
      });
    });

    it("writes its replacement when this build names the replacing code", () => {
      assert.deepEqual(
        [...replacements(base)]
          .filter(([, targets]) => targets.length > 0)
          .sort(),
        [
          ["1009-0", ["1007-4"]],
          ["11491-6", ["15507-7"]],
          ["5895-7", ["6301-6"]],
        ],
      );
    });

    it("writes the retirement with no replacement when the replacing code is left out", () => {
      assert.deepEqual(
        [...replacements(base).keys()].sort(),
        ["1009-0", "11491-6", "33727-9", "5895-7"],
        "33727-9's replacement carries a notice, so it is retired with none",
      );
      assert.deepEqual(replacements(base).get("33727-9"), []);
      assert.deepEqual(replacements(withNotice).get("1009-0"), []);
    });

    it("names only codes this build names as replacements", () => {
      const named = namedCodes(base);
      for (const targets of replacements(base).values())
        for (const target of targets) assert.ok(named.has(target), target);
    });
  });

  describe("given a panel listed in more than one copy", () => {
    for (const [what, rows, expected] of copies)
      it(what, async () => {
        assert.deepEqual(membersOf(await built(panels(rows))), expected);
      });
  });

  describe("given the fixture release", () => {
    it("writes each label and each panel row's fields as the release has them", async () => {
      assert.deepEqual(await editedFields(labelsOf(base), membersOf(base)), []);
    });

    /** Rule H2 of `rules/rows.feature`, as the vocabulary's vector for panel member rows holds it. */
    it("names a panel member row as the vocabulary's panel-members-1.ttl does", async () => {
      const vector = keyed(
        parseTurtle(
          await readFile(
            join(
              live.vocabulary.folder,
              "tests",
              "table-versions",
              "panel-members-1.ttl",
            ),
            "utf8",
          ),
          "http://example/",
        ),
      );
      const row = (
        panel: string,
        member: string,
        sequence: number,
        required?: string,
      ) =>
        toRdf({
          series: MEMBERS,
          subject_id: `${CODE_STEM}${panel}`,
          predicate_id: HAS_MEMBER,
          object_id: `${CODE_STEM}${member}`,
          mapping_justification: CURATED,
          sequence,
          ...(required === undefined ? {} : { required }),
        });
      const made = [
        row("24318-8", "24320-4", 1),
        row("24318-8", "30395-8", 4, "R"),
        row("24318-8", "30395-8", 9, "O"),
        row("24318-8", "30394-1", 5),
        row("24320-4", "718-7", 1, "R"),
      ];
      assert.deepEqual(
        new Map(made.map((m) => [m.key, keyed(m.triples).get(m.key)])),
        vector,
      );
    });
  });

  describe("given the vocabulary's lab headings map", () => {
    /** The lab codes of the boards' fixtures and the heading each is drawn under, as the vocabulary's tests/test_lab_headings.py lists them. */
    const BOARD_CODES: Record<string, string> = {
      "2093-3": "Cholesterol",
      "13457-7": "Cholesterol",
      "2085-9": "Cholesterol",
      "2571-8": "Cholesterol",
      "718-7": "Blood count",
      "6690-2": "Blood count",
      "777-3": "Blood count",
      "62292-8": "Vitamins and iron",
      "2276-4": "Vitamins and iron",
      "20150-9": "Lungs",
      "19926-5": "Lungs",
      "3016-3": "Thyroid",
    };

    /** cascade-workbench's hand-mapped codes, each with its heading and the LOINC Table fields the map names, as the vocabulary holds them. */
    let appCodes: Record<string, string>[];
    let withAppCodes: Map<string, SeriesRows>;

    /** A line of `Loinc.csv`, every field quoted. */
    const termLine = (fields: readonly string[]): string =>
      fields.map((f) => `"${f.replaceAll('"', '""')}"`).join(",") + "\n";

    /** Each code's heading, by the heading's label. */
    const headingsOf = (
      rows: Map<string, SeriesRows>,
      using: Contract = contract,
    ): Map<string, string> => {
      const byRow = new Map<string, Record<string, string>>();
      for (const q of rows.get(HEADINGS)!.triples()) {
        const row = byRow.get(q.subject.value) ?? {};
        byRow.set(q.subject.value, row);
        row[q.predicate.value] = q.object.value;
      }
      return new Map(
        [...byRow.values()].map((row) => {
          const heading = row[`${OWL}annotatedTarget`]!;
          return [
            codeOf(row[`${OWL}annotatedSource`]!),
            using.vocabulary.labelOf(heading) ?? heading,
          ];
        }),
      );
    };

    /** A contract whose vocabulary's lab headings map has the rules given added. */
    const withRules = async (
      turtle: string,
    ): Promise<{ using: Contract; remove: () => Promise<void> }> => {
      const { folder, remove } = await releaseFolder();
      for (const part of ["ontologies", "maps"])
        await cp(join(contract.vocabulary.folder, part), join(folder, part), {
          recursive: true,
        });
      await appendFile(
        join(folder, "maps", "lab-headings.ttl"),
        `\n${turtle}\n`,
      );
      return { using: await readContract(ROOT, folder), remove };
    };

    before(async () => {
      const [header, ...lines] = (
        await readFile(
          join(VOCABULARY_COPY, "cascade-workbench-codes.tsv"),
          "utf8",
        )
      )
        .split(/\r?\n/)
        .filter((line) => line !== "");
      const columns = header!.split("\t");
      appCodes = lines.map((line) => {
        const fields = line.split("\t");
        return Object.fromEntries(columns.map((c, i) => [c, fields[i] ?? ""]));
      });
      const inFixture = new Set(
        (await recordsOf(TERMS, ["LOINC_NUM"])).map((r) => r.LOINC_NUM!),
      );
      withAppCodes = await built({
        [TERMS]: (text) =>
          text +
          appCodes
            .filter((r) => !inFixture.has(r.code!))
            .map((r) =>
              termLine([
                r.code!,
                "1",
                "ACTIVE",
                "",
                `Test ${r.code!}`,
                r.class!,
                r.component!,
                r.system!,
              ]),
            )
            .join(""),
      });
    });

    it("gives each of cascade-workbench's 94 hand-mapped codes the heading the app gives it", () => {
      assert.equal(appCodes.length, 94);
      const headings = headingsOf(withAppCodes);
      assert.deepEqual(
        Object.fromEntries(
          appCodes.map((r) => [r.code!, headings.get(r.code!) ?? "Other"]),
        ),
        Object.fromEntries(appCodes.map((r) => [r.code!, r.heading!])),
      );
    });

    it("gives each of the boards' 12 lab codes the heading its board draws it under", () => {
      const headings = headingsOf(withAppCodes);
      assert.deepEqual(
        Object.fromEntries(
          Object.keys(BOARD_CODES).map((code) => [code, headings.get(code)]),
        ),
        BOARD_CODES,
      );
    });

    it("places the fixture's lab codes, one row each", () => {
      assert.deepEqual(Object.fromEntries([...headingsOf(base)].sort()), {
        "100854-9": "Infections and screening",
        "10875-3": "Urine",
        "2160-0": "Kidney",
        "2345-7": "Blood sugar",
        "24318-8": "Blood count",
        "26464-8": "Blood count",
        "30394-1": "Blood count",
        "30395-8": "Blood count",
        "3094-0": "Kidney",
        "3097-3": "Kidney",
        "5895-7": "Blood clotting",
        "6301-6": "Blood clotting",
      });
      assert.equal(base.get(HEADINGS)!.rows.size, 12);
    });

    it("gives no row to a code no rule places", () => {
      assert.ok(namedCodes(base).has("1007-4"));
      assert.ok(!headingsOf(base).has("1007-4"), "1007-4 is of BLDBK");
    });

    it("gives no row to a code with no CLASS, COMPONENT or SYSTEM", async () => {
      const rows = await built({
        [TERMS]: (text) => swap(text, '"COAG","Coagulation","PPP"', '"","",""'),
      });
      assert.equal(headingsOf(base).get("6301-6"), "Blood clotting");
      assert.ok(!headingsOf(rows).has("6301-6"));
    });

    it("places a deprecated code, as the names series names it", () => {
      assert.ok(namedCodes(base).has("5895-7"));
      assert.equal(headingsOf(base).get("5895-7"), "Blood clotting");
    });

    it("gives no row to a code with a third party's notice", async () => {
      const rows = await built({
        [TERMS]: (text) =>
          swap(
            text,
            '"6301-6","1","ACTIVE",""',
            '"6301-6","1","ACTIVE","(c) a third party"',
          ),
      });
      assert.equal(headingsOf(base).get("6301-6"), "Blood clotting");
      assert.ok(!headingsOf(rows).has("6301-6"));
    });

    it("places a clinical code, and gives no row to a survey code", async () => {
      const rows = await built({
        [TERMS]: (text) =>
          swap(
            swap(
              text,
              '"State provider number","Facility"',
              '"State provider number","Urine"',
            ),
            '"Federal provider number","Facility"',
            '"Federal provider number","Urine"',
          ),
      });
      assert.equal(headingsOf(rows).get("45398-5"), "Urine");
      assert.ok(!headingsOf(rows).has("45399-3"), "45399-3 is of CLASSTYPE 4");
    });

    it("matches a value whole and as written", async () => {
      const rows = await built({
        [TERMS]: (text) =>
          swap(
            text,
            '"CHEM","Glucose","Ser/Plas"',
            '"CHEM","glucose","Ser/Plas"',
          ),
      });
      assert.ok(!headingsOf(rows).has("2345-7"));
    });

    it("gives a code the heading of the first step that places it", async () => {
      const rows = await built({
        [TERMS]: (text) =>
          swap(
            swap(
              text,
              '"CHEM","Creatinine","Ser/Plas"',
              '"CHEM","Creatinine","Urine"',
            ),
            '"HEM/BC","Leukocytes","Bld"',
            '"HEM/BC","Glucose","Bld"',
          ),
      });
      assert.equal(
        headingsOf(rows).get("2160-0"),
        "Kidney",
        "step 2 (Creatinine in Urine), not step 3 (Urine)",
      );
      assert.equal(
        headingsOf(rows).get("26464-8"),
        "Blood count",
        "step 4 (HEM/BC), not step 5 (Glucose)",
      );
    });

    it("writes no row for a code a rule gives Other, and tries no later step", async () => {
      const { using, remove } = await withRules(
        "[] a cascade:LabHeadingRule ; cascade:headingStep 1 ; cascade:whenCode loinc:6301-6 ; cascade:givesHeading cascade:LabHeadingOther .",
      );
      try {
        const rows = await built({}, using);
        assert.ok(!headingsOf(rows, using).has("6301-6"));
        assert.equal(headingsOf(rows, using).size, 11);
      } finally {
        await remove();
      }
    });

    it("reads a triple the map states twice as one", async () => {
      const { using, remove } = await withRules(
        "[] a cascade:LabHeadingRule ; cascade:headingStep 1, 1 ; cascade:whenCode loinc:6301-6, loinc:6301-6 ; cascade:givesHeading cascade:LabHeadingKidney .",
      );
      try {
        assert.equal(
          headingsOf(await built({}, using), using).get("6301-6"),
          "Kidney",
        );
      } finally {
        await remove();
      }
    });

    const unreadable: [what: string, rule: string, reason: RegExp][] = [
      [
        "a rule keyed on a field it does not read",
        '[] a cascade:LabHeadingRule ; cascade:headingStep 5 ; cascade:whenProperty "MCnc" ; cascade:givesHeading cascade:LabHeadingKidney .',
        /keys the rule \(step 5, giving \S+LabHeadingKidney\) on https:\/\/ns\.cascadeprotocol\.org\/cascade#whenProperty, which this builder does not read/,
      ],
      [
        "a rule keyed on a code that is no LOINC code",
        "[] a cascade:LabHeadingRule ; cascade:headingStep 1 ; cascade:whenCode <urn:x:6301-6> ; cascade:givesHeading cascade:LabHeadingKidney .",
        /keys the rule \(step 1, code urn:x:6301-6, giving \S+LabHeadingKidney\) on urn:x:6301-6, which is no LOINC code/,
      ],
      [
        "a rule keyed on nothing",
        "[] a cascade:LabHeadingRule ; cascade:headingStep 5 ; cascade:givesHeading cascade:LabHeadingKidney .",
        /keys the rule \(step 5, giving \S+LabHeadingKidney\) on nothing/,
      ],
      [
        "a rule with two steps",
        '[] a cascade:LabHeadingRule ; cascade:headingStep 4, 5 ; cascade:whenClass "UA" ; cascade:givesHeading cascade:LabHeadingKidney .',
        /gives the rule \(step 4, step 5, CLASS "UA", giving \S+LabHeadingKidney\) 2 https:\/\/ns\.cascadeprotocol\.org\/cascade#headingStep/,
      ],
      [
        "two rules giving one code two headings at one step",
        '[] a cascade:LabHeadingRule ; cascade:headingStep 4 ; cascade:whenClass "COAG" ; cascade:givesHeading cascade:LabHeadingKidney .',
        /gives \d+-\d \S+LabHeadingBloodClotting and \S+LabHeadingKidney at one step/,
      ],
    ];
    for (const [what, rule, reason] of unreadable)
      it(`fails on ${what}`, async () => {
        const { using, remove } = await withRules(rule);
        try {
          await assert.rejects(built({}, using), (error: Error) => {
            assert.match(error.message, reason);
            assert.doesNotMatch(error.message, /BlankNode|_:/);
            return true;
          });
        } finally {
          await remove();
        }
      });

    it("names each rule that places no code of the release, as a finding", async () => {
      const findings: string[] = [];
      await builtRows(
        contract,
        await readSource(FOLDER),
        await loadBuild(ROOT, FOLDER),
        FIXTURE,
        findings,
      );
      const unplaced = findings.filter((f) => f.includes("place no code"));
      assert.equal(unplaced.length, 1, findings.join("\n"));
      assert.match(unplaced[0]!, /step 1: code 2692-2 /);
      assert.doesNotMatch(unplaced[0]!, /"Glucose"/, "Glucose places 2345-7");
    });
  });

  describe("given a change to the vocabulary's lab headings map", () => {
    const SERIES = [NAMES, STATUS, MEMBERS, HEADINGS];
    let feed: Feed;
    let removeOut: () => Promise<void>;

    /** The contract with the map given in place of the copy's. */
    const withMap = async (
      turtle: string,
    ): Promise<{ using: Contract; remove: () => Promise<void> }> => {
      const { folder, remove } = await releaseFolder({
        "maps/lab-headings.ttl": turtle,
      });
      await cp(
        join(contract.vocabulary.folder, "ontologies"),
        join(folder, "ontologies"),
        { recursive: true },
      );
      return { using: await readContract(ROOT, folder), remove };
    };

    before(async () => {
      const { folder, remove } = await releaseFolder();
      removeOut = remove;
      await build(contract, {
        source: await readSource(FOLDER),
        build: await loadBuild(ROOT, FOLDER),
        release: FIXTURE,
        label: "2.83",
        feed: join(folder, "feed.ttl"),
        out: join(folder, "out"),
        now: "2026-12-18T00:00:00Z",
      });
      feed = await Feed.read(join(folder, "feed.ttl"));
    });
    after(() => removeOut());

    it("names the map a headings version applied among its inputs, by its content", () => {
      const input = feed.inputsOf(HEADINGS).get(MAP_TITLE);
      assert.ok(
        input !== undefined,
        [...feed.inputsOf(HEADINGS).keys()].join(", "),
      );
      assert.equal(
        input.checksum,
        contract.vocabulary.mapChecksums().get(MAP_TITLE),
      );
    });

    it("is built again when the map changes, with no new LOINC release or builder", async () => {
      const builder = (await readSource(FOLDER)).builder.version;
      assert.equal(
        feed.unbuilt(SERIES, builder, undefined, {
          now: contract.vocabulary.mapChecksums(),
        }),
        false,
      );
      const original = await readFile(
        join(VOCABULARY_COPY, "lab-headings.ttl"),
        "utf8",
      );
      const { using, remove } = await withMap(
        `${original}\n[] a cascade:LabHeadingRule ; cascade:headingStep 1 ; cascade:whenCode loinc:6301-6 ; cascade:givesHeading cascade:LabHeadingKidney .\n`,
      );
      try {
        const now = using.vocabulary.mapChecksums();
        assert.equal(feed.unbuilt(SERIES, builder, undefined, { now }), true);
        assert.equal(
          feed.unbuilt(SERIES, builder, undefined, {
            now,
            seen: { [MAP_TITLE]: { checksum: now.get(MAP_TITLE)! } },
          }),
          false,
          "a check that saw the map build nothing new",
        );
      } finally {
        await remove();
      }
    });

    it("is not built again for a map that says the same in other words", async () => {
      const original = await readFile(
        join(VOCABULARY_COPY, "lab-headings.ttl"),
        "utf8",
      );
      const { using, remove } = await withMap(
        original.replace(/^#.*$/gm, "").replaceAll(" ; ", " ;\r\n  "),
      );
      try {
        assert.equal(
          feed.unbuilt(
            SERIES,
            (await readSource(FOLDER)).builder.version,
            undefined,
            { now: using.vocabulary.mapChecksums() },
          ),
          false,
        );
      } finally {
        await remove();
      }
    });
  });

  describe("given the vocabulary checked out beside this repository", () => {
    it(
      "has the copy of its lab headings map and app codes this repository's tests read",
      { skip: !existsSync(join(SIBLING, "maps", "lab-headings.ttl")) },
      async () => {
        const rows = async (path: string): Promise<string[]> =>
          (await readFile(path, "utf8"))
            .split(/\r?\n/)
            .filter((line) => line !== "");
        assert.equal(
          await canonical(contract.vocabulary.map("lab-headings")),
          await canonical(
            parseTurtle(
              await readFile(join(SIBLING, "maps", "lab-headings.ttl"), "utf8"),
              CASCADE,
            ),
          ),
          `copy ${join(SIBLING, "maps", "lab-headings.ttl")} to ${VOCABULARY_COPY}`,
        );
        assert.deepEqual(
          await rows(join(VOCABULARY_COPY, "cascade-workbench-codes.tsv")),
          await rows(
            join(
              SIBLING,
              "tests",
              "lab-headings",
              "cascade-workbench-codes.tsv",
            ),
          ),
        );
      },
    );
  });

  describe("given the page LOINC announces versions on", () => {
    it("finds each version with the source's announcement pattern", async () => {
      const { announcement } = await readSource(FOLDER);
      const answer =
        '{"resourceType":"Bundle","entry":[{"resource":{"resourceType":"CodeSystem","url":"http://loinc.org","version":"2.77","name":"LOINC"}},{"resource":{"resourceType":"CodeSystem","url":"http://loinc.org","version":"2.82","name":"LOINC"}}]}';
      assert.deepEqual(
        [...answer.matchAll(new RegExp(announcement!.pattern, "gi"))].map(
          (found) => found[1],
        ),
        ["2.77", "2.82"],
      );
    });
  });
});
