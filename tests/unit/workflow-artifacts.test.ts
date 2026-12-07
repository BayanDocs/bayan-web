// The artifacts that one job of a workflow hands to another job of the same run (FU-36; threat T16 and residual risk 16 of the threat
// model in the docs repository). An artifact is found by its name, and a later upload in the same run, by any job that holds the run's
// runtime token, can put another artifact under that name, so every actions/download-artifact step in every workflow of this repository
// downloads by the ID that the artifact service gave the upload: upload-artifact's artifact-id output, passed through the producing job's
// outputs to the consuming job, which needs that job. A matrix job's runs share one set of outputs, so a matrix job passes each run's ID
// in an output of its own, which only the run of that matrix value sets. download-artifact downloads every artifact of the run when it is
// given an empty ID, so the consuming job's first step stops it unless the ID is a number, and nothing may skip that step, let the job go
// on after it failed or make it run something else than its script (guardStepProblems). GitHub finds an action's owner and repository
// whatever their letter case, so the actions are recognised in any letter case and with any ref, and fail on a ref that is not a full
// commit SHA; the action reads its inputs in any letter case, and so does the test (stepInputs); and a line that names download-artifact
// outside a step that the test checks, such as a uses: written as a block scalar, fails too. Every step's uses: must name an action of a
// GitHub repository in the form in which the tests recognise one, never a local action or a Docker image, inside which no check looks
// (FU-41). Each check is also tested on a broken example. The workflows are read as text (tests/unit/workflows.ts), by a reader that throws
// on what it cannot read. The shared workflows (codeql.yml and scorecard.yml) are also checked, in all five repositories, by
// .github/supply-chain/test_shared_workflows.py, with the SHA-256 of codeql.yml's SARIF files and its CodeQL caches.

import { describe, expect, it } from "vitest";
import {
  defaultShell,
  envFromExpression,
  firstStep,
  guardContinuesOnError,
  guardHasIf,
  guardHasShell,
  guardStepProblems,
  jobBodies,
  jobContinuesOnError,
  jobKeys,
  jobNeeds,
  jobSteps,
  mappingBelow,
  matrixLines,
  matrixValues,
  shellVariableSet,
  stepInputs,
  stepKeys,
  stepMapping,
  stepRanges,
  stepScript,
  topLevel,
  workflowLines,
  workflows,
} from "./workflows.ts";

/** A full commit SHA as pins write it: 40 hexadecimal digits in lower case. */
const fullSha = /^[0-9a-f]{40}$/;
const notPinned = "is not pinned to a full commit SHA (40 lower-case hexadecimal digits)";

/**
 * The ref of a step that uses an action of `repository` (an owner and repository in lower case), or undefined when it uses another one:
 * GitHub finds an action's owner and repository whatever their letter case, so they are compared without it, and any ref and any path in
 * the repository count.
 */
function actionRef(step: string[], repository: string): string | undefined {
  const match = /^([^/@]+\/[^/@]+)(?:\/[^@]*)?@(.*)$/s.exec(stepKeys(step).get("uses")?.value ?? "");
  return match?.[1]?.toLowerCase() === repository ? match[2] : undefined;
}

/** download-artifact's inputs that choose artifacts by name, or from another run or repository, in any letter case (stepInputs). */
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

/** Why the step whose artifact-id a producing job's output passes on is not an upload-artifact step pinned to a full commit SHA, if it is not. */
function uploadProblem(producer: string, output: string, step: string[]): string | undefined {
  const ref = actionRef(step, "actions/upload-artifact");
  if (ref === undefined)
    return `the output ${output} of the job ${producer} does not come from actions/upload-artifact`;
  if (!fullSha.test(ref))
    return `the output ${output} of the job ${producer} comes from an actions/upload-artifact step that ${notPinned}`;
  return undefined;
}

/**
 * What is wrong with the downloads of artifacts in a workflow, by job and step: every download-artifact step must be pinned to a full
 * commit SHA and give artifact-ids, read from the output of a job it needs, that passes on the artifact-id of an upload-artifact step
 * pinned the same way, and the job's first step must stop it unless the ID is a number, with nothing that can skip that step, let the job
 * go on after it failed or make it run something else than its script; it must not choose artifacts by name or pattern, or from another
 * run or repository.
 */
function downloadProblems(workflow: string): Map<string, string[]> {
  const bodies = jobBodies(workflow);
  const result = new Map<string, string[]>();
  for (const [job, body] of bodies) {
    jobSteps(body).forEach((step, index) => {
      const ref = actionRef(step, "actions/download-artifact");
      if (ref === undefined) return;
      const problems: string[] = [];
      result.set(`${job}, step ${index + 1}`, problems);
      if (!fullSha.test(ref)) problems.push(notPinned);
      const inputs = stepInputs(step);
      for (const [input, reason] of refusedInputs) if (inputs.has(input)) problems.push(`${reason} (${input}:)`);
      const ids = inputs.get("artifact-ids");
      const source = ids === undefined ? undefined : neededOutputs(ids, job, body);
      if (source === undefined) problems.push("gives no artifact-ids, so it downloads every artifact of the run");
      else if (typeof source === "string") problems.push(source);
      else {
        for (const read of source.reads) {
          const producing = producingStep(source.job, bodies.get(source.job) ?? [], read);
          const problem = typeof producing === "string" ? producing : uploadProblem(source.job, read.output, producing);
          if (problem !== undefined) problems.push(problem);
        }
        if (!firstStepChecksNumber(body, ids ?? ""))
          problems.push(`its job's first step does not stop the job unless ${ids} is a number`);
      }
      problems.push(...guardStepProblems(workflow, body));
    });
  }
  return result;
}

/** download-artifact, named in any letter case. */
const namesDownload = /download-artifact/i;

/**
 * The lines of a workflow, comments aside, that name download-artifact, in any letter case, outside a step that downloadProblems checks:
 * a step that uses it in a form that the reader does not take as the action, such as a uses: written as a block scalar, would download
 * unchecked.
 */
function uncheckedDownloadLines(workflow: string): string[] {
  const found: string[] = [];
  for (const [key, { value, below }] of topLevel(workflow))
    if (key !== "jobs")
      for (const line of [`${key}: ${value}`, ...below]) if (namesDownload.test(line)) found.push(line.trim());
  for (const [job, body] of jobBodies(workflow)) {
    const checked = new Set<number>();
    for (const [start, end] of stepRanges(body))
      if (actionRef(body.slice(start, end), "actions/download-artifact") !== undefined)
        for (let index = start; index < end; index++) checked.add(index);
    body.forEach((line, index) => {
      if (!checked.has(index) && namesDownload.test(line)) found.push(`${job}: ${line.trim()}`);
    });
  }
  return found;
}

/**
 * Why a step's `uses:` is not an action of a GitHub repository written as `<owner>/<repository>[/<path>]@<ref>`, with one `/` between its
 * parts and none of them empty, if it is not (FU-41; docs/AGENTS.md §6 allows only GitHub's own actions, pinned). The checks of this test
 * and of ubuntu-packages-lock.test.ts recognise the actions they check only in that form. GitHub runs a local action (`./…` or `.\…` from
 * the checked-out files, `$/…` from the workflow's own repository) and a Docker image (`docker://…`) without any of the checks looking
 * inside, so either could download an artifact by its name; and by the runner's source it takes `\` for `/` and leaves empty parts out
 * (actions/runner, src/Sdk/WorkflowParser/Conversion/WorkflowTemplateConverter.cs), so `actions\download-artifact@…` runs
 * download-artifact in a spelling that the checks would not recognise. A repository whose name ends in `.git` is refused too: the checks do
 * not take it for the repository, and nobody has shown how GitHub resolves such a name. The checks here match any path in a repository, so
 * a path part that is `.` or `..`, which the shared test refuses for the paths of CodeQL's actions, changes nothing for them.
 */
function usesProblem(uses: string): string | undefined {
  if (/^(?:\.[/\\]|\$\/)/.test(uses)) return "a local action, inside which no check looks";
  if (/^docker:\/\//i.test(uses)) return "a Docker image, inside which no check looks";
  const name = /^([A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_.-]+)+)@[^\s@]+$/.exec(uses)?.[1];
  if (name === undefined)
    return "not <owner>/<repository>[/<path>]@<ref> with one / between its parts, the form in which the checks recognise an action";
  if (/\.git$/i.test(name.split("/")[1] ?? ""))
    return "a repository whose name ends in .git, which the checks do not take for the repository";
  return undefined;
}

/** Each step of a workflow whose uses: usesProblem refuses, by job and step, and how many steps with a uses: it read. */
function usesProblems(workflow: string): { problems: string[]; read: number } {
  const problems: string[] = [];
  let read = 0;
  for (const [job, body] of jobBodies(workflow))
    jobSteps(body).forEach((step, index) => {
      const uses = stepKeys(step).get("uses");
      if (uses === undefined) return;
      read++;
      const problem = usesProblem(uses.value);
      if (problem !== undefined) problems.push(`${job}, step ${index + 1}: ${uses.value}: ${problem}`);
    });
  return { problems, read };
}

describe("the actions that the workflows use", () => {
  it("are, in every step, actions of GitHub repositories in the form the checks recognise, never local actions or Docker images", () => {
    for (const [name, text] of workflows()) {
      const { problems, read } = usesProblems(text);
      expect(problems, name).toEqual([]);
      // Every uses: of the workflow is a step's that the check read: one that it did not read, such as a job's, which calls a reusable
      // workflow, fails here instead of passing unchecked.
      const lines = workflowLines(text).filter((line) => /^ *(?:- )?uses:/.test(line)).length;
      expect(read, `${name}: the steps whose uses: the check read, of ${lines} lines with a uses:`).toBe(lines);
    }
  });
});

describe("the artifacts that jobs hand each other", () => {
  it("are downloaded, in every workflow, by the ID that the upload of a job they need reported, never by a name", () => {
    const found: string[] = [];
    for (const [name, text] of workflows()) {
      for (const [where, problems] of downloadProblems(text)) {
        found.push(`${name}: ${where}`);
        expect(problems, `${name}: ${where}`).toEqual([]);
      }
      expect(
        uncheckedDownloadLines(text),
        `${name}: lines that name download-artifact outside the steps checked`,
      ).toEqual([]);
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
          repository: someone/else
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
        `${refusedInputs.get("repository")} (repository:)`,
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

/** A job that downloads by the ID of a needed job's upload, behind a guard that stops it unless the ID is a number. */
const guardedDownload = `name: Example
jobs:
  build:
    runs-on: ubuntu-24.04
    outputs:
      artifact-id: \${{ steps.upload.outputs.artifact-id }}
    steps:
      - id: upload
        uses: actions/upload-artifact@${sha} # v7.0.2
  use:
    needs: build
    runs-on: ubuntu-24.04
    steps:
      - name: Stop unless the ID is a number
        env:
          ID: \${{ needs.build.outputs.artifact-id }}
${guard("ID")}
      - uses: actions/download-artifact@${sha} # v8.0.2
        with:
          artifact-ids: \${{ needs.build.outputs.artifact-id }}
`;
const guardLine = "      - name: Stop unless the ID is a number\n";
/** Where lines go into guardedDownload: after the workflow's name, among the consuming job's keys, among its guard's keys, into its env:. */
const places = {
  workflow: "name: Example\n",
  job: "    needs: build\n",
  step: guardLine,
  env: `${guardLine}        env:\n`,
} as const;

/** `text` with `lines` inserted after the one occurrence of `after`. */
function inserted(text: string, after: string, lines: string): string {
  expect(text.split(after), `exactly one ${JSON.stringify(after)}`).toHaveLength(2);
  return text.replace(after, () => after + lines);
}

describe("the checks of the downloads themselves, on actions named in other ways", () => {
  const download = `      - uses: actions/download-artifact@${sha} # v8.0.2\n        with:\n`;
  const byName = `${refusedInputs.get("name")} (name:)`;

  it("recognise download-artifact and upload-artifact in any letter case and with any ref, and fail on a ref that is not a commit", () => {
    expect(Object.fromEntries(downloadProblems(guardedDownload))).toEqual({ "use, step 2": [] });
    const spellings: Array<[string, string[]]> = [
      [`Actions/Download-Artifact@${sha}`, [byName]],
      [`ACTIONS/download-artifact/sub/@${sha}`, [byName]],
      ["actions/download-artifact@v8.0.2", [notPinned, byName]],
      [`actions/download-artifact@${sha.toUpperCase()}`, [notPinned, byName]],
    ];
    for (const [spelling, expected] of spellings) {
      const text = guardedDownload.replace(
        download,
        `      - uses: ${spelling}\n        with:\n          name: package\n`,
      );
      expect(Object.fromEntries(downloadProblems(text)), spelling).toEqual({ "use, step 2": expected });
    }
    const uploads: Array<[string, string[]]> = [
      [`Actions/Upload-Artifact@${sha}`, []],
      [
        "actions/upload-artifact@main",
        [`the output artifact-id of the job build comes from an actions/upload-artifact step that ${notPinned}`],
      ],
    ];
    for (const [spelling, expected] of uploads) {
      const text = guardedDownload.replace(`actions/upload-artifact@${sha}`, spelling);
      expect(Object.fromEntries(downloadProblems(text)), spelling).toEqual({ "use, step 2": expected });
    }
  });

  it("read the inputs of download-artifact in any letter case, as the action does", () => {
    // The runner hands each input to the action as INPUT_<NAME>, the name in upper case: download-artifact reads these as its own.
    for (const [spelling, input] of [
      ["Name", "name"],
      ["PATTERN", "pattern"],
      ["GitHub-Token", "github-token"],
      ["Repository", "repository"],
      ["Run-ID", "run-id"],
    ] as const) {
      const text = inserted(guardedDownload, download, `          ${spelling}: x\n`);
      expect(Object.fromEntries(downloadProblems(text)), spelling).toEqual({
        "use, step 2": [`${refusedInputs.get(input)} (${input}:)`],
      });
    }
    const ids = guardedDownload.replace("          artifact-ids: ", () => "          Artifact-IDs: ");
    expect(ids).not.toBe(guardedDownload);
    expect(Object.fromEntries(downloadProblems(ids))).toEqual({ "use, step 2": [] });
  });

  it("find a line that names download-artifact outside a step they check", () => {
    expect(uncheckedDownloadLines(guardedDownload)).toEqual([]);
    // A uses: written as a block scalar, which the reader does not take as the action, while GitHub runs it as one.
    const block = guardedDownload.replace(
      download,
      `      - uses: |-\n          actions/download-artifact@${sha}\n        with:\n          name: package\n`,
    );
    expect(Object.fromEntries(downloadProblems(block))).toEqual({});
    expect(uncheckedDownloadLines(block)).toEqual([`use: actions/download-artifact@${sha}`]);
    // Anywhere else but in a comment, in the workflow or in a job.
    const elsewhere = inserted(
      inserted(guardedDownload, places.workflow, "env:\n  STEP: Actions/Download-Artifact # the one to use\n"),
      places.job,
      "    env:\n      STEP: actions/DOWNLOAD-ARTIFACT\n    # actions/download-artifact in a comment\n",
    );
    expect(uncheckedDownloadLines(elsewhere)).toEqual([
      "STEP: Actions/Download-Artifact # the one to use",
      "use: STEP: actions/DOWNLOAD-ARTIFACT",
    ]);
  });
});

describe("the checks of the guards themselves, on broken examples", () => {
  // Each way to keep a guard from stopping its job: where its lines go, the lines, and the problem that the checks report. The variables
  // count in any letter case, because Windows reads their names so.
  const breaks: Array<[keyof typeof places, string, string]> = [
    ["step", `        if: \${{ github.event_name == 'push' }}\n`, guardHasIf],
    ["step", "        continue-on-error: true\n", guardContinuesOnError],
    ["job", `    continue-on-error: \${{ github.event_name != 'push' }}\n`, jobContinuesOnError],
    ["step", "        shell: true {0}\n", guardHasShell],
    ["job", "    defaults:\n      run:\n        shell: true {0}\n", defaultShell("the job")],
    ["workflow", "defaults:\n  run:\n    shell: true {0}\n", defaultShell("the workflow")],
    ["workflow", "env:\n  BASH_ENV: /etc/hostname\n", shellVariableSet("BASH_ENV")],
    ["job", "    env:\n      BASH_ENV: /etc/hostname\n", shellVariableSet("BASH_ENV")],
    ["env", "          SHELLOPTS: noexec\n", shellVariableSet("SHELLOPTS")],
    [
      "job",
      "    container:\n      image: ubuntu:24.04\n      env:\n        SHELLOPTS: noexec\n",
      shellVariableSet("SHELLOPTS"),
    ],
    ["job", `    env: \${{ fromJSON(vars.ENVIRONMENT) }}\n`, envFromExpression],
    ["workflow", "env:\n  bash_env: /etc/hostname\n", shellVariableSet("BASH_ENV")],
    ["job", "    env:\n      Shellopts: noexec\n", shellVariableSet("SHELLOPTS")],
    ["env", "          Bash_Env: /etc/hostname\n", shellVariableSet("BASH_ENV")],
    [
      "job",
      "    container:\n      image: ubuntu:24.04\n      env:\n        shellopts: noexec\n",
      shellVariableSet("SHELLOPTS"),
    ],
  ];

  it("find every way to keep a download's guard from stopping its job", () => {
    for (const [place, lines, expected] of breaks) {
      const text = inserted(guardedDownload, places[place], lines);
      expect(Object.fromEntries(downloadProblems(text)), lines).toEqual({ "use, step 2": [expected] });
    }
    // Settings that change nothing in how the guard runs.
    // Settings that change nothing in how the guard runs: other variables and defaults, and an action's inputs, which reach no shell.
    const harmless = [
      [places.workflow, "env:\n  OTHER: value\ndefaults:\n  run:\n    working-directory: src\n"],
      [places.job, "    env:\n      OTHER: value\n"],
      ["        with:\n", "          env: production\n          BASH_ENV: an input of the action\n"],
    ].reduce((text, [after = "", lines = ""]) => inserted(text, after, lines), guardedDownload);
    expect(Object.fromEntries(downloadProblems(harmless))).toEqual({ "use, step 2": [] });
  });
});

describe("the workflow reader, on what it cannot read", () => {
  const guardEnd = "              exit 1\n              ;;\n          esac\n";
  const guardRun = "        run: |\n";
  const steps = guardedDownload.split("\n");
  const useSteps = steps.lastIndexOf("    steps:");
  // Each one is read by YAML parsers otherwise than by this reader, or shows otherwise than it is read; the reader must throw.
  const unreadable: Array<[string, string]> = [
    // YAML joins the lines of a folded block scalar into one: a guard whose first line is a comment runs as one comment, and exits 0.
    ...[">", ">-", ">+", ">2", ">-2", ">2+"].map((indicator): [string, string] => [
      `a folded block scalar (${indicator})`,
      guardedDownload.replace(guardRun, () => `        run: ${indicator}\n`),
    ]),
    [
      "a folded guard whose first line is a comment",
      guardedDownload.replace(guardRun, () => "        run: >\n          # stop unless the ID is a number\n"),
    ],
    [
      "a uses: as a folded block scalar",
      guardedDownload.replace(
        `      - uses: actions/download-artifact@${sha} # v8.0.2\n`,
        () => `      - uses: >-\n          actions/download-artifact@${sha}\n`,
      ),
    ],
    [
      "a list item as a folded block scalar",
      guardedDownload.replace("    needs: build\n", "    needs:\n      - >-\n        build\n"),
    ],
    // YAML reads a list at the indentation of its key as that key's value; this reader would read no value.
    [
      "a list at the indentation of its key (needs:)",
      guardedDownload.replace("    needs: build\n", "    needs:\n    - build\n"),
    ],
    [
      "a list at the indentation of its key (steps:)",
      [...steps.slice(0, useSteps + 1), ...steps.slice(useSteps + 1).map((line) => line.replace(/^ {2}/, ""))].join(
        "\n",
      ),
    ],
    ["a quoted key", inserted(guardedDownload, places.step, `        "if": \${{ false }}\n`)],
    ["an explicit key", inserted(guardedDownload, places.step, `        ? if\n        : \${{ false }}\n`)],
    ["a space before a key's colon", inserted(guardedDownload, places.job, "    continue-on-error : true\n")],
    ...["\r", "\u0085", "\u2028", "\u2029"].map((separator): [string, string] => [
      `a key after U+${separator.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")} at the end of the guard's last line`,
      guardedDownload.replace(guardEnd, `${guardEnd.slice(0, -1)}${separator}        if: \${{ false }}\n`),
    ]),
    [
      "a step as a flow mapping",
      guardedDownload.replace(
        `      - uses: actions/download-artifact@${sha} # v8.0.2\n        with:\n          artifact-ids: \${{ needs.build.outputs.artifact-id }}\n`,
        `      - {uses: actions/download-artifact@${sha}, with: {name: package}}\n`,
      ),
    ],
    ["a flow mapping other than {}", inserted(guardedDownload, places.job, "    permissions: {contents: write}\n")],
    ["an anchor", inserted(guardedDownload, places.workflow, "env: &environment\n  OTHER: value\n")],
    ["an alias", inserted(guardedDownload, places.job, "    timeout-minutes: *minutes\n")],
    ["a tag", inserted(guardedDownload, places.job, "    timeout-minutes: !!int 5\n")],
    ["a merge key", inserted(guardedDownload, places.job, "    <<: *defaults\n")],
    ["a tab", inserted(guardedDownload, places.job, "    timeout-minutes:\t5\n")],
    ["a control character", inserted(guardedDownload, places.job, "    name: a \u001b[8mb\n")],
    ["a format character (zero width space)", inserted(guardedDownload, places.job, "    time\u200bout-minutes: 5\n")],
    ["a format character (right-to-left override)", inserted(guardedDownload, places.job, "    # a \u202eb\n")],
    ["a format character (byte order mark)", `\ufeff${guardedDownload}`],
    ["a space other than ASCII's (no-break space)", inserted(guardedDownload, places.job, "    name:\u00a0a\n")],
    ["a space other than ASCII's (ideographic space)", inserted(guardedDownload, places.job, "  \u3000name: a\n")],
    ["an escape in a double-quoted value", inserted(guardedDownload, places.job, '    name: "a\\x62"\n')],
    ["a value continued on the next line", inserted(guardedDownload, places.job, "    name: a\n      b\n")],
    [
      "a list continued on the next line",
      guardedDownload.replace("    needs: build\n", "    needs: [build,\n      other]\n"),
    ],
    ["a colon that YAML reads as a key's", inserted(guardedDownload, places.job, "    name: a: b\n")],
  ];

  it("throws on what YAML parsers read otherwise", () => {
    for (const [what, text] of unreadable) {
      expect(text, what).not.toBe(guardedDownload);
      expect(() => workflowLines(text), what).toThrow(/^line \d+: /);
      expect(() => downloadProblems(text), what).toThrow();
    }
  });

  it("reads line ends of a carriage return and a line feed as line feeds", () => {
    const crlf = guardedDownload.replace(/\n/g, "\r\n");
    expect(workflowLines(crlf)).toEqual(workflowLines(guardedDownload));
    expect(Object.fromEntries(downloadProblems(crlf))).toEqual({ "use, step 2": [] });
  });
});

describe("the check of the actions that steps use, on broken examples", () => {
  const download = `      - uses: actions/download-artifact@${sha} # v8.0.2\n`;
  const local = "a local action, inside which no check looks";
  const docker = "a Docker image, inside which no check looks";
  const form =
    "not <owner>/<repository>[/<path>]@<ref> with one / between its parts, the form in which the checks recognise an action";
  const dotGit = "a repository whose name ends in .git, which the checks do not take for the repository";

  it("find a local action, a Docker image, and an action in a spelling that the checks would not recognise", () => {
    expect(usesProblems(guardedDownload)).toEqual({ problems: [], read: 2 });
    // GitHub finds an action's owner and repository in any letter case, and so do the checks.
    const spelled = guardedDownload.replace(download, () => `      - uses: Actions/Download-Artifact@${sha}\n`);
    expect(usesProblems(spelled)).toEqual({ problems: [], read: 2 });
    const cases: Array<[string, string]> = [
      ["./.github/actions/download", local],
      [".\\.github\\actions\\download", local],
      ["$/.github/actions/download", local],
      ["docker://docker.io/library/alpine:3.22", docker],
      ["DOCKER://docker.io/library/alpine:3.22", docker],
      // By the runner's source, GitHub takes \ for / and leaves empty parts out, so each of these is download-artifact.
      [`actions\\download-artifact@${sha}`, form],
      [`actions//download-artifact@${sha}`, form],
      [`/actions/download-artifact@${sha}`, form],
      [`actions/download-artifact/@${sha}`, form],
      ["actions/download-artifact", form],
      // A repository whose name ends in .git, which the checks do not take for the repository.
      [`actions/download-artifact.git@${sha}`, dotGit],
      [`actions/download-artifact.GIT@${sha}`, dotGit],
    ];
    for (const [uses, problem] of cases) {
      const text = guardedDownload.replace(download, () => `      - uses: ${uses}\n`);
      expect(text, uses).not.toBe(guardedDownload);
      expect(usesProblems(text), uses).toEqual({ problems: [`use, step 2: ${uses}: ${problem}`], read: 2 });
    }
    // A uses: written as a literal block scalar, which GitHub reads as the action on its line.
    const block = guardedDownload.replace(
      download,
      () => `      - uses: |-\n          actions/download-artifact@${sha}\n`,
    );
    expect(usesProblems(block)).toEqual({ problems: [`use, step 2: |-: ${form}`], read: 2 });
  });
});
