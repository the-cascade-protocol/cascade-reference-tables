import { type Build, type Release, Refusal } from "../../host/src/builder.js";

const NAMES = "urn:uuid:b6ba7e56-1361-4d73-abef-42efe31e6943";
const STATUS = "urn:uuid:8caff025-8214-4910-81d7-16dfac334dae";
const MEMBERS = "urn:uuid:bc968e29-9f45-4160-b910-a70a06bbca9c";
const HEADINGS = "urn:uuid:441f6c82-a978-4438-b59c-c85ad82e280c";
const LOINC = "https://ns.cascadeprotocol.org/cascade#LOINC";
const HAS_MEMBER = "http://purl.obolibrary.org/obo/RO_0002351";
const CURATED = "https://w3id.org/semapv/vocab/ManualMappingCuration";
const MEMBER_OF = "http://purl.obolibrary.org/obo/RO_0002350";
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const CASCADE = "https://ns.cascadeprotocol.org/cascade#";
const OTHER = `${CASCADE}LabHeadingOther`;
const HEADINGS_MAP = "lab-headings";

/** The field of the LOINC Table each key of a lab heading rule matches; `code` is the code itself. */
const RULE_KEYS = new Map([
  [`${CASCADE}whenCode`, "code"],
  [`${CASCADE}whenClass`, "CLASS"],
  [`${CASCADE}whenComponent`, "COMPONENT"],
  [`${CASCADE}whenSystem`, "SYSTEM"],
]);

const TERMS = "LoincTable/Loinc.csv";
const MAP_TO = "LoincTable/MapTo.csv";
const PANELS = "AccessoryFiles/PanelsAndForms/PanelsAndForms.csv";

/** The CLASSTYPEs whose codes and panels ship: laboratory and clinical. Claims attachments and surveys do not. */
const SHIPPED_CLASSES = new Set(["1", "2"]);

const RETIRED = new Map([
  ["ACTIVE", false],
  ["TRIAL", false],
  ["DISCOURAGED", false],
  ["DEPRECATED", true],
]);

const CODE = /^[0-9]+-[0-9]$/;

function loincCode(code: string, where: string): string {
  if (!CODE.test(code))
    throw new Refusal(`${where} has "${code}", which is no LOINC code`);
  return code;
}

interface Term {
  readonly number: number;
  readonly classType: string;
  readonly status: string;
  readonly noticed: boolean;
  readonly name: string;
  readonly fields: ReadonlyMap<string, string>;
}

interface Member {
  readonly code: string;
  readonly sequence: number;
  readonly required: string;
  readonly noticed: boolean;
}

/** A panel as one copy of it lists its members: whether the copy is the panel's own, and its ParentId as a number. */
interface Copy {
  readonly parentId: number;
  root: boolean;
  readonly members: Member[];
}

/**
 * `Loinc.csv` gives the names and statuses of the codes, `MapTo.csv` what retires them, and `PanelsAndForms.csv` the
 * panels. The vocabulary's lab headings map, applied to the CLASS, COMPONENT and SYSTEM of each code that ships, retired or
 * not, gives the lab headings. LOINC's own fields are written as they are, and what carries a third party's copyright notice is left out:
 * a code with a notice, and a panel that has, or whose rows (in any copy of it) or members have, one. A retired code's
 * replacement is written only when this build names the replacement, so no relation points at an unnamed code.
 *
 * `PanelsAndForms.csv` lists a panel again under each panel that holds it, so a panel's members are read from its own
 * copy, the one whose `ID` is its `ParentId`, else from the copy with the lowest `ParentId`.
 */
const build: Build = async function* (release) {
  const terms = new Map<string, Term>();
  for await (const line of release
    .file(TERMS)
    .csv([
      "LOINC_NUM",
      "CLASSTYPE",
      "STATUS",
      "EXTERNAL_COPYRIGHT_NOTICE",
      "LONG_COMMON_NAME",
      "CLASS",
      "COMPONENT",
      "SYSTEM",
    ])) {
    const code = line.get("LOINC_NUM");
    if (terms.has(code))
      throw new Refusal(`${TERMS} line ${line.number} repeats ${code}`);
    terms.set(code, {
      number: line.number,
      classType: line.get("CLASSTYPE"),
      status: line.get("STATUS"),
      noticed: line.get("EXTERNAL_COPYRIGHT_NOTICE") !== "",
      name: line.get("LONG_COMMON_NAME"),
      fields: new Map([
        ["code", code],
        ...["CLASS", "COMPONENT", "SYSTEM"].map(
          (field) => [field, line.get(field)] as const,
        ),
      ]),
    });
  }

  const copies = new Map<string, Map<string, Copy>>();
  for await (const line of release
    .file(PANELS)
    .csv([
      "ParentId",
      "ParentLoinc",
      "ID",
      "SEQUENCE",
      "Loinc",
      "ObservationRequiredInPanel",
      "EXTERNAL_COPYRIGHT_NOTICE",
      "AdditionalCopyright",
    ])) {
    const panel = line.get("ParentLoinc");
    const parent = terms.get(panel);
    if (parent === undefined)
      throw new Refusal(
        `${PANELS} line ${line.number} is of the panel ${panel}, which ${TERMS} lacks`,
      );
    if (!SHIPPED_CLASSES.has(parent.classType)) continue;
    const parentId = line.get("ParentId");
    if (!/^[0-9]+$/.test(parentId))
      throw new Refusal(
        `${PANELS} line ${line.number} has the ParentId "${parentId}", which is no number`,
      );
    const sequence = line.get("SEQUENCE");
    if (!/^-?[0-9]+$/.test(sequence))
      throw new Refusal(
        `${PANELS} line ${line.number} has the SEQUENCE "${sequence}", which is no integer`,
      );
    const ofPanel = copies.get(panel) ?? new Map<string, Copy>();
    copies.set(panel, ofPanel);
    const copy = ofPanel.get(parentId) ?? {
      parentId: Number(parentId),
      root: false,
      members: [],
    };
    ofPanel.set(parentId, copy);
    if (line.get("ID") === parentId) copy.root = true;
    copy.members.push({
      code: loincCode(line.get("Loinc"), `${PANELS} line ${line.number}`),
      sequence: Number(sequence),
      required: line.get("ObservationRequiredInPanel"),
      noticed:
        line.get("EXTERNAL_COPYRIGHT_NOTICE") !== "" ||
        line.get("AdditionalCopyright") !== "",
    });
  }

  const named = new Set<string>();
  for (const [code, term] of terms)
    if (SHIPPED_CLASSES.has(term.classType) && !term.noticed) named.add(code);

  const rows: {
    panel: string;
    member: string;
    sequence: number;
    required: string;
  }[] = [];
  for (const [panel, ofPanel] of copies) {
    const [copy] = [...ofPanel.values()].sort(
      (a, b) => Number(b.root) - Number(a.root) || a.parentId - b.parentId,
    );
    const members = copy!.members.filter((m) => m.code !== panel);
    for (const { code } of members)
      if (!terms.has(code))
        throw new Refusal(
          `${PANELS} gives ${panel} the member ${code}, which ${TERMS} lacks`,
        );
    if (
      terms.get(panel)!.noticed ||
      [...ofPanel.values()].some((c) => c.members.some((m) => m.noticed)) ||
      members.some((m) => terms.get(m.code)!.noticed)
    )
      continue;
    for (const { code, sequence, required } of members) {
      rows.push({ panel, member: code, sequence, required });
      named.add(panel);
      named.add(code);
    }
  }

  const retired = new Set<string>();
  for (const code of [...named].sort()) {
    const term = terms.get(code)!;
    loincCode(code, `${TERMS} line ${term.number}`);
    if (term.name === "")
      throw new Refusal(
        `${TERMS} line ${term.number} gives ${code} no LONG_COMMON_NAME`,
      );
    yield {
      series: NAMES,
      subject: release.codeIri(LOINC, code),
      prefLabel: term.name,
      notation: code,
    };
    const isRetired = RETIRED.get(term.status);
    if (isRetired === undefined)
      throw new Refusal(
        `${TERMS} line ${term.number} has the status "${term.status}", which this builder does not map`,
      );
    if (isRetired) retired.add(code);
  }

  const replacedBy = new Map<string, Set<string>>();
  for await (const line of release.file(MAP_TO).csv(["LOINC", "MAP_TO"])) {
    const code = line.get("LOINC");
    if (!retired.has(code)) continue;
    const target = loincCode(
      line.get("MAP_TO"),
      `${MAP_TO} line ${line.number}`,
    );
    if (!terms.has(target))
      throw new Refusal(
        `${MAP_TO} line ${line.number} replaces ${code} with ${target}, which ${TERMS} lacks`,
      );
    if (!named.has(target)) continue;
    (replacedBy.get(code) ?? replacedBy.set(code, new Set()).get(code)!).add(
      target,
    );
  }
  for (const code of [...retired].sort())
    yield {
      series: STATUS,
      subject: release.codeIri(LOINC, code),
      replacedBy: [...(replacedBy.get(code) ?? [])]
        .sort()
        .map((target) => release.codeIri(LOINC, target)),
    };

  for (const { panel, member, sequence, required } of rows)
    yield {
      series: MEMBERS,
      subject_id: release.codeIri(LOINC, panel),
      predicate_id: HAS_MEMBER,
      object_id: release.codeIri(LOINC, member),
      mapping_justification: CURATED,
      sequence,
      ...(required === "" ? {} : { required }),
    };

  const labCodes = [...terms]
    .filter(([, term]) => SHIPPED_CLASSES.has(term.classType) && !term.noticed)
    .map(([code]) => code)
    .sort();
  for (const [code, heading] of headingsOf(release, labCodes, terms))
    yield {
      series: HEADINGS,
      subject_id: release.codeIri(LOINC, code),
      predicate_id: MEMBER_OF,
      object_id: heading,
      mapping_justification: CURATED,
    };
};

export default build;

interface Rule {
  readonly step: number;
  /** The fields the rule keys on, each with the value it matches, in the order of `RULE_KEYS`. */
  readonly keys: readonly (readonly [string, string])[];
  readonly heading: string;
}

/** The rules of the vocabulary's lab headings map; one this builder cannot read fails the build. */
function headingRules(release: Release): Rule[] {
  const stem = release.codeIri(LOINC, "");
  const bySubject = new Map<string, Map<string, string[]>>();
  for (const q of release.map(HEADINGS_MAP)) {
    const subject = `${q.subject.termType}:${q.subject.value}`;
    const of = bySubject.get(subject) ?? new Map<string, string[]>();
    bySubject.set(subject, of);
    const values = of.get(q.predicate.value) ?? [];
    if (!values.includes(q.object.value)) values.push(q.object.value);
    of.set(q.predicate.value, values);
  }
  const rules: Rule[] = [];
  for (const of of bySubject.values()) {
    if (!(of.get(RDF_TYPE) ?? []).includes(`${CASCADE}LabHeadingRule`))
      continue;
    const stated = (predicate: string, what: string): string =>
      (of.get(predicate) ?? []).map((v) => `${what} ${v}`).join(", ");
    const described = [
      stated(`${CASCADE}headingStep`, "step"),
      ...[...RULE_KEYS].map(([predicate, field]) =>
        (of.get(predicate) ?? [])
          .map((v) => (field === "code" ? `code ${v}` : `${field} "${v}"`))
          .join(", "),
      ),
      stated(`${CASCADE}givesHeading`, "giving"),
    ]
      .filter((part) => part !== "")
      .join(", ");
    const rule = `the rule (${described === "" ? "stating nothing" : described})`;
    const one = (predicate: string): string => {
      const values = of.get(predicate) ?? [];
      if (values.length !== 1)
        throw new Error(
          `the vocabulary's map ${HEADINGS_MAP} gives ${rule} ${values.length} ${predicate}`,
        );
      return values[0]!;
    };
    for (const predicate of of.keys())
      if (
        ![RDF_TYPE, `${CASCADE}headingStep`, `${CASCADE}givesHeading`].includes(
          predicate,
        ) &&
        !RULE_KEYS.has(predicate)
      )
        throw new Error(
          `the vocabulary's map ${HEADINGS_MAP} keys ${rule} on ${predicate}, which this builder does not read`,
        );
    const keys = [...RULE_KEYS]
      .filter(([predicate]) => of.has(predicate))
      .map(([predicate, field]) => {
        const value = one(predicate);
        if (field !== "code") return [field, value] as const;
        if (!value.startsWith(stem))
          throw new Error(
            `the vocabulary's map ${HEADINGS_MAP} keys ${rule} on ${value}, which is no LOINC code`,
          );
        return [field, value.slice(stem.length)] as const;
      });
    if (keys.length === 0)
      throw new Error(
        `the vocabulary's map ${HEADINGS_MAP} keys ${rule} on nothing`,
      );
    rules.push({
      step: Number(one(`${CASCADE}headingStep`)),
      keys,
      heading: one(`${CASCADE}givesHeading`),
    });
  }
  return rules;
}

/** A rule as a person reads it: its step, what it keys on and its heading. */
function said(rule: Rule): string {
  const keys = rule.keys
    .map(([field, value]) =>
      field === "code" ? `code ${value}` : `${field} "${value}"`,
    )
    .join(" and ");
  return `step ${rule.step}: ${keys} gives ${rule.heading.slice(CASCADE.length)}`;
}

/**
 * Each code's heading by the map: the heading of the first step at which a rule matches the code, a rule matching
 * when each value it keys on equals the code's, whole. A code no rule matches, and one a rule gives Other, has none.
 * Each rule no code matched is a finding.
 */
function headingsOf(
  release: Release,
  codes: readonly string[],
  terms: ReadonlyMap<string, Term>,
): Map<string, string> {
  const rules = headingRules(release);
  const steps = new Map<number, Map<string, Map<string, Rule[]>>>();
  for (const rule of rules) {
    const step = steps.get(rule.step) ?? new Map<string, Map<string, Rule[]>>();
    steps.set(rule.step, step);
    const fields = JSON.stringify(rule.keys.map(([field]) => field));
    const byValues = step.get(fields) ?? new Map<string, Rule[]>();
    step.set(fields, byValues);
    const values = JSON.stringify(rule.keys.map(([, value]) => value));
    byValues.set(values, [...(byValues.get(values) ?? []), rule]);
  }
  const ordered = [...steps].sort(([a], [b]) => a - b);
  const placing = new Set<Rule>();
  const found = new Map<string, string>();
  for (const code of codes) {
    const { fields } = terms.get(code)!;
    for (const [, step] of ordered) {
      const matched = [...step].flatMap(
        ([keyed, byValues]) =>
          byValues.get(
            JSON.stringify(
              (JSON.parse(keyed) as string[]).map((f) => fields.get(f)),
            ),
          ) ?? [],
      );
      if (matched.length === 0) continue;
      const headings = new Set(matched.map((rule) => rule.heading));
      if (headings.size > 1)
        throw new Error(
          `the vocabulary's map ${HEADINGS_MAP} gives ${code} ${[...headings].sort().join(" and ")} at one step`,
        );
      for (const rule of matched) placing.add(rule);
      if (matched[0]!.heading !== OTHER) found.set(code, matched[0]!.heading);
      break;
    }
  }
  const unplacing = rules.filter((rule) => !placing.has(rule));
  if (unplacing.length > 0)
    release.finding(
      `the lab headings map has rules that place no code of this release: ${unplacing.map(said).join("; ")}`,
    );
  return found;
}
