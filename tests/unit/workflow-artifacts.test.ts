// The artifacts that one job of a workflow hands to another job of the same run (FU-36; threat T16 and residual risk 16 of the threat
// model in the docs repository). An artifact is found by its name, and a later upload in the same run, by any job that holds the run's
// runtime token, can put another artifact under that name, so every actions/download-artifact step in every workflow of this repository
// downloads by the ID that the artifact service gave the upload: upload-artifact's artifact-id output, passed through the producing job's
// outputs to the consuming job, which needs that job. A matrix job's runs share one set of outputs, so a matrix job passes each run's ID
// in an output of its own, which only the run of that matrix value sets. download-artifact downloads every artifact of the run when it is
// given an empty ID, so the consuming job's first step stops it unless the ID is a number. Each check is also tested on a broken example.
// The workflows are read as text (tests/unit/workflows.ts). The shared workflows (codeql.yml and scorecard.yml) are also checked, in all
// five repositories, by .github/supply-chain/test_shared_workflows.py, with the SHA-256 of codeql.yml's SARIF files and its CodeQL caches.

import { describe, expect, it } from "vitest";
import {
  firstStep,
  jobBodies,
  jobKeys,
  jobNeeds,
  jobSteps,
  mappingBelow,
  matrixLines,
  matrixValues,
  stepKeys,
  stepMapping,
  stepScript,
  workflows,
} from "./workflows.ts";

const downloadAction = /^actions\/download-artifact@[0-9a-f]{40}$/;
const uploadAction = /^actions\/upload-artifact@[0-9a-f]{40}$/;

/** download-artifact's inputs that choose artifacts by name, or from another run or repository. */
const refusedInputs: ReadonlyMap<string, string> = new Map([
  ["name", "downloads an artifact by its name, which a later upload in the same run can take over"],
  ["pattern", "downloads the artifacts whose names match a pattern, which later uploads in the same run can take over"],
  ["github-token", "downloads from another run or repository"],
  ["repository", "downloads from another repository"],
  ["run-id", "downloads from another run"],
]);

/** One output that a consuming job reads: its name, and the consuming job's matrix value for which it reads it, if it reads one per run. */
interface Read {
  output: string;
  value?: string;
}

/**
 * The outputs that `expression` reads from a job that `consumer` needs: `${{ needs.<job>.outputs.<output> }}`, or, one per run of the
 * consuming job's matrix, `${{ needs.<job>.outputs[format('{0}<suffix>', matrix.<key>)] }}`. A string says why this reader cannot follow it.
 */
function neededOutputs(expression: string, consumer: string, body: string[]): { job: string; reads: Read[] } | string {
  const plain = /^\$\{\{\s*needs\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_-]+)\s*\}\}$/.exec(expression);
  const perRun =
    /^\$\{\{\s*needs\.([A-Za-z0-9_-]+)\.outputs\[\s*format\(\s*'\{0\}([A-Za-z0-9_-]*)'\s*,\s*matrix\.([A-Za-z0-9_-]+)\s*\)\s*\]\s*\}\}$/.exec(
      expression,
    );
  const job = plain?.[1] ?? perRun?.[1];
  if (job === undefined) return `${expression} is not an output of a job it needs`;
  if (!jobNeeds(body).includes(job)) return `${expression} is an output of the job ${job}, which it does not need`;
  if (plain !== null) return { job, reads: [{ output: plain[2] ?? "" }] };
  const [, , suffix = "", key = ""] = perRun ?? [];
  const values = matrixValues(consumer, body, key);
  if (values.length === 0) return `${expression} reads matrix.${key}, which its matrix does not give`;
  return { job, reads: values.map((value) => ({ output: `${value}${suffix}`, value })) };
}

/**
 * The step of `producer` whose artifact-id output the producing job's output `read.output` passes on, or why it is not one: in a job
 * without a matrix `${{ steps.<id>.outputs.artifact-id }}`; in a matrix job, whose runs share one set of outputs, only
 * `${{ matrix.<key> == '<value>' && steps.<id>.outputs.artifact-id || '' }}`, with the consuming run's value, so that no other run sets it.
 */
function producingStep(producer: string, body: string[], read: Read): string[] | string {
  const outputs = jobKeys(body).get("outputs");
  const value = outputs === undefined ? undefined : mappingBelow(body, outputs.index).get(read.output);
  if (value === undefined) return `the job ${producer} has no output ${read.output}`;
  let id: string | undefined;
  if (matrixLines(body) === null) {
    id = /^\$\{\{\s*steps\.([A-Za-z0-9_-]+)\.outputs\.artifact-id\s*\}\}$/.exec(value)?.[1];
    if (id === undefined)
      return `the output ${read.output} of the job ${producer} is not the artifact-id output of one of its steps`;
  } else {
    const [, key = "", only = "", step] =
      /^\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*==\s*'([^']*)'\s*&&\s*steps\.([A-Za-z0-9_-]+)\.outputs\.artifact-id\s*\|\|\s*''\s*\}\}$/.exec(
        value,
      ) ?? [];
    if (step === undefined || only !== read.value || !matrixValues(producer, body, key).includes(only))
      return `the output ${read.output} of the matrix job ${producer} is not set by the run of its matrix value ${read.value ?? "(none read)"} alone`;
    id = step;
  }
  const step = jobSteps(body).find((candidate) => stepKeys(candidate).get("id")?.value === id);
  return step ?? `the job ${producer} has no step ${id}`;
}

/** Whether a script stops the job unless the variable holds a positive whole number: a `case` that ends it for `'' | 0* | *[!0-9]*`. */
function stopsUnlessNumber(script: string[], variable: string): boolean {
  const start = script.indexOf(`case "$${variable}" in`);
  const end = start < 0 ? -1 : script.indexOf(";;", start);
  return start >= 0 && script[start + 1] === "'' | 0* | *[!0-9]*)" && script.slice(start + 2, end).includes("exit 1");
}

/** Whether the first step of a job reads `expression` into a variable and stops the job unless the variable holds a number. */
function firstStepChecksNumber(body: string[], expression: string): boolean {
  const step = firstStep(body);
  const script = stepScript(step);
  return [...stepMapping(step, "env")].some(
    ([variable, value]) => value === expression && stopsUnlessNumber(script, variable),
  );
}

/**
 * What is wrong with the downloads of artifacts in a workflow, by job and step: every download-artifact step must give artifact-ids,
 * read from the output of a job it needs, that passes on the artifact-id of an upload-artifact step, and the job's first step must stop it
 * unless the ID is a number; it must not choose artifacts by name or pattern, or from another run or repository.
 */
function downloadProblems(workflow: string): Map<string, string[]> {
  const bodies = jobBodies(workflow);
  const result = new Map<string, string[]>();
  for (const [job, body] of bodies) {
    jobSteps(body).forEach((step, index) => {
      if (!downloadAction.test(stepKeys(step).get("uses")?.value ?? "")) return;
      const problems: string[] = [];
      result.set(`${job}, step ${index + 1}`, problems);
      const inputs = stepMapping(step, "with");
      for (const [input, reason] of refusedInputs) if (inputs.has(input)) problems.push(`${reason} (${input}:)`);
      const ids = inputs.get("artifact-ids");
      if (ids === undefined) {
        problems.push("gives no artifact-ids, so it downloads every artifact of the run");
        return;
      }
      const source = neededOutputs(ids, job, body);
      if (typeof source === "string") {
        problems.push(source);
        return;
      }
      for (const read of source.reads) {
        const producing = producingStep(source.job, bodies.get(source.job) ?? [], read);
        if (typeof producing === "string") problems.push(producing);
        else if (!uploadAction.test(stepKeys(producing).get("uses")?.value ?? ""))
          problems.push(
            `the output ${read.output} of the job ${source.job} does not come from actions/upload-artifact`,
          );
      }
      if (!firstStepChecksNumber(body, ids))
        problems.push(`its job's first step does not stop the job unless ${ids} is a number`);
    });
  }
  return result;
}

describe("the artifacts that jobs hand each other", () => {
  it("are downloaded, in every workflow, by the ID that the upload of a job they need reported, never by a name", () => {
    const found: string[] = [];
    for (const [name, text] of workflows()) {
      for (const [where, problems] of downloadProblems(text)) {
        found.push(`${name}: ${where}`);
        expect(problems, `${name}: ${where}`).toEqual([]);
      }
    }
    // The downloads FU-36 moved to IDs; if the reader stopped finding them, the check above would pass without checking anything.
    expect(found.sort()).toEqual([
      "ci.yml: verify, step 3",
      "ci.yml: verify, step 4",
      "codeql.yml: analyze, step 3",
      "scorecard.yml: upload, step 3",
    ]);
  });
});

const sha = "9000827ccba6bdab643e8b6fd33ac0654aef8333";
const guard = (variable: string): string => `        run: |
          case "$${variable}" in
            '' | 0* | *[!0-9]*)
              exit 1
              ;;
          esac`;

/** Downloads, good and broken: the job names say what each one shows. */
const exampleDownloadWorkflow = `name: Example
jobs:
  build:
    runs-on: ubuntu-24.04
    outputs:
      artifact-id: \${{ steps.upload.outputs.artifact-id }}
      from-run: \${{ steps.record.outputs.artifact-id }}
    steps:
      - run: echo build
      - id: upload
        uses: actions/upload-artifact@${sha} # v7.0.2
        with:
          name: package
      - id: record
        run: echo "artifact-id=1" >> "$GITHUB_OUTPUT"
  good:
    needs: build
    runs-on: ubuntu-24.04
    steps:
      - env:
          PACKAGE: \${{ needs.build.outputs.artifact-id }}
${guard("PACKAGE")}
      - uses: actions/download-artifact@${sha} # v8.0.2
        with:
          artifact-ids: \${{ needs.build.outputs.artifact-id }}
  by-name:
    needs: build
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/download-artifact@${sha} # v8.0.2
        with:
          name: package
  by-pattern-from-another-run:
    needs: build
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/download-artifact@${sha} # v8.0.2
        with:
          pattern: pack*
          run-id: "12345"
          github-token: \${{ github.token }}
  everything:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/download-artifact@${sha} # v8.0.2
        with:
          path: all
  not-needed:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/download-artifact@${sha} # v8.0.2
        with:
          artifact-ids: \${{ needs.build.outputs.artifact-id }}
  literal:
    needs: build
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/download-artifact@${sha} # v8.0.2
        with:
          artifact-ids: "4711"
  not-an-upload:
    needs: build
    runs-on: ubuntu-24.04
    steps:
      - env:
          PACKAGE: \${{ needs.build.outputs.from-run }}
${guard("PACKAGE")}
      - uses: actions/download-artifact@${sha} # v8.0.2
        with:
          artifact-ids: \${{ needs.build.outputs.from-run }}
  no-output:
    needs: build
    runs-on: ubuntu-24.04
    steps:
      - env:
          PACKAGE: \${{ needs.build.outputs.missing }}
${guard("PACKAGE")}
      - uses: actions/download-artifact@${sha} # v8.0.2
        with:
          artifact-ids: \${{ needs.build.outputs.missing }}
  unchecked:
    needs: build
    runs-on: ubuntu-24.04
    steps:
      - env:
          PACKAGE: \${{ needs.build.outputs.artifact-id }}
        run: echo "$PACKAGE"
      - uses: actions/download-artifact@${sha} # v8.0.2
        with:
          artifact-ids: \${{ needs.build.outputs.artifact-id }}
  checked-later:
    needs: build
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/download-artifact@${sha} # v8.0.2
        with:
          artifact-ids: \${{ needs.build.outputs.artifact-id }}
      - env:
          PACKAGE: \${{ needs.build.outputs.artifact-id }}
${guard("PACKAGE")}
  matrix-build:
    strategy:
      matrix:
        part: [one, two]
    runs-on: ubuntu-24.04
    outputs:
      one-artifact-id: \${{ matrix.part == 'one' && steps.upload.outputs.artifact-id || '' }}
      two-artifact-id: \${{ matrix.part == 'two' && steps.upload.outputs.artifact-id || '' }}
      three-artifact-id: \${{ matrix.part == 'one' && steps.upload.outputs.artifact-id || '' }}
      shared: \${{ steps.upload.outputs.artifact-id }}
    steps:
      - id: upload
        uses: actions/upload-artifact@${sha} # v7.0.2
        with:
          name: part-\${{ matrix.part }}
  matrix-use:
    needs: matrix-build
    strategy:
      matrix:
        part: [one, two]
    runs-on: ubuntu-24.04
    steps:
      - env:
          PART: \${{ needs.matrix-build.outputs[format('{0}-artifact-id', matrix.part)] }}
${guard("PART")}
      - uses: actions/download-artifact@${sha} # v8.0.2
        with:
          artifact-ids: \${{ needs.matrix-build.outputs[format('{0}-artifact-id', matrix.part)] }}
  matrix-other-run:
    needs: matrix-build
    strategy:
      matrix:
        part: [one, three]
    runs-on: ubuntu-24.04
    steps:
      - env:
          PART: \${{ needs.matrix-build.outputs[format('{0}-artifact-id', matrix.part)] }}
${guard("PART")}
      - uses: actions/download-artifact@${sha} # v8.0.2
        with:
          artifact-ids: \${{ needs.matrix-build.outputs[format('{0}-artifact-id', matrix.part)] }}
  matrix-shared:
    needs: matrix-build
    runs-on: ubuntu-24.04
    steps:
      - env:
          PART: \${{ needs.matrix-build.outputs.shared }}
${guard("PART")}
      - uses: actions/download-artifact@${sha} # v8.0.2
        with:
          artifact-ids: \${{ needs.matrix-build.outputs.shared }}
`;

describe("the checks of the downloads themselves, on broken examples", () => {
  it("find every download that is not by the ID of a needed job's upload, or whose ID the job does not check first", () => {
    const missing = "gives no artifact-ids, so it downloads every artifact of the run";
    const buildId = "$" + "{{ needs.build.outputs.artifact-id }}";
    expect(Object.fromEntries(downloadProblems(exampleDownloadWorkflow))).toEqual({
      "good, step 2": [],
      "by-name, step 1": [`${refusedInputs.get("name")} (name:)`, missing],
      "by-pattern-from-another-run, step 1": [
        `${refusedInputs.get("pattern")} (pattern:)`,
        `${refusedInputs.get("github-token")} (github-token:)`,
        `${refusedInputs.get("run-id")} (run-id:)`,
        missing,
      ],
      "everything, step 1": [missing],
      "not-needed, step 1": [`${buildId} is an output of the job build, which it does not need`],
      "literal, step 1": ["4711 is not an output of a job it needs"],
      "not-an-upload, step 2": ["the output from-run of the job build does not come from actions/upload-artifact"],
      "no-output, step 2": ["the job build has no output missing"],
      "unchecked, step 2": [`its job's first step does not stop the job unless ${buildId} is a number`],
      "checked-later, step 1": [`its job's first step does not stop the job unless ${buildId} is a number`],
      "matrix-use, step 2": [],
      // The run of "three" reads an output that the run of "one" sets.
      "matrix-other-run, step 2": [
        "the output three-artifact-id of the matrix job matrix-build is not set by the run of its matrix value three alone",
      ],
      // A matrix job's runs share one set of outputs: an output that every run sets belongs to none of them.
      "matrix-shared, step 2": [
        "the output shared of the matrix job matrix-build is not set by the run of its matrix value (none read) alone",
      ],
    });
  });
});
