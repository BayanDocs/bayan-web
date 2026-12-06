// The workflows of .github/workflows, read as text for the unit tests that check them (ubuntu-packages-lock.test.ts), without a YAML
// parser: enough for the plain layout that these workflows use (two spaces per level, `key: value`, lists as `[a, b]` or `- a`). A reader
// that cannot tell something throws, or a test that uses it checks that it still finds what it must, so that a workflow it misreads fails
// a test instead of passing unchecked.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const workflowFolder = join(import.meta.dirname, "../../.github/workflows");

/** A YAML scalar without its trailing comment and quotes (enough for the plain values these workflows use). */
export function stripComment(value: string): string {
  return value
    .replace(/\s+#.*$/, "")
    .trim()
    .replace(/^['"]+|['"]+$/g, "");
}

export const indentOf = (line: string): number => line.length - line.trimStart().length;

/** A line that is a key of a mapping, possibly the first key of a list item: its indent (of the key), its name and its value. */
export function keyOf(line: string): { indent: number; key: string; value: string } | undefined {
  const match = /^(\s*)(- )?([A-Za-z0-9_-]+):(?:\s+(.*))?$/.exec(line);
  if (match === null) return undefined;
  const [, spaces = "", dash = "", key = "", value = ""] = match;
  return { indent: spaces.length + dash.length, key, value: stripComment(value) };
}

/** The jobs of a workflow, each with the lines of its body; blank lines and comment lines are left out. */
export function jobBodies(workflow: string): Map<string, string[]> {
  const jobs = new Map<string, string[]>();
  let inJobs = false;
  let jobIndent: number | undefined;
  let current: string[] | undefined;
  for (const line of workflow.split("\n")) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const indent = indentOf(line);
    if (indent === 0) {
      inJobs = line.trimEnd() === "jobs:";
      current = undefined;
      continue;
    }
    if (!inJobs) continue;
    jobIndent ??= indent;
    if (indent === jobIndent) {
      const job = keyOf(line);
      current = job === undefined ? undefined : [];
      if (job !== undefined && current !== undefined) jobs.set(job.key, current);
      continue;
    }
    current?.push(line);
  }
  return jobs;
}

/** The lines below line `index` that are indented deeper than its key: the value of a key whose value is a mapping or a list. */
export function linesBelow(lines: string[], index: number): string[] {
  const keyIndent = keyOf(lines[index] ?? "")?.indent ?? indentOf(lines[index] ?? "");
  const end = lines.findIndex((line, lineIndex) => lineIndex > index && indentOf(line) <= keyIndent);
  return lines.slice(index + 1, end < 0 ? lines.length : end);
}

/** The keys of a job's own mapping, each with the index of its line in the body and its value without comment or quotes. */
export function jobKeys(body: string[]): Map<string, { index: number; value: string }> {
  const keys = new Map<string, { index: number; value: string }>();
  body.forEach((line, index) => {
    const entry = keyOf(line);
    if (entry !== undefined && indentOf(line) === indentOf(body[0] ?? "") && !keys.has(entry.key))
      keys.set(entry.key, { index, value: entry.value });
  });
  return keys;
}

/** The items of a list, as `[a, b]` on the key's line (`value`) or as lines `- a` below it (`below`), each without comment or quotes. */
export function listItems(value: string, below: string[]): string[] {
  if (value.startsWith("["))
    return value
      .replace(/^\[|\]$/g, "")
      .split(",")
      .map(stripComment)
      .filter(Boolean);
  if (value !== "") return [value];
  const itemIndent = indentOf(below[0] ?? "");
  return below
    .filter((line) => indentOf(line) === itemIndent && line.trimStart().startsWith("- "))
    .map((line) => stripComment(line.trimStart().slice(2)));
}

/** The jobs that a job needs: `needs: <job>`, `needs: [<job>, ...]` or a list below `needs:`. */
export function jobNeeds(body: string[]): string[] {
  const needs = jobKeys(body).get("needs");
  return needs === undefined ? [] : listItems(needs.value, linesBelow(body, needs.index));
}

/** The lines of a job's matrix (below `strategy:` and its `matrix:`), or null when the job has none. */
export function matrixLines(body: string[]): string[] | null {
  const strategy = jobKeys(body).get("strategy");
  if (strategy === undefined) return null;
  const lines = linesBelow(body, strategy.index);
  const index = lines.findIndex((line) => indentOf(line) === indentOf(lines[0] ?? "") && keyOf(line)?.key === "matrix");
  return index < 0 ? null : linesBelow(lines, index);
}

/**
 * Every value that a job's matrix gives `key`, in its own list (`key: [a, b]` or a list below `key:`) and in its `include` entries. It
 * reads more values than runs may have (an `exclude` entry, for example, is read as more values), which only makes the checks that use
 * them stricter. Throws for a value from an expression, which a reader of the text cannot know.
 */
export function matrixValues(job: string, body: string[], key: string): string[] {
  const lines = matrixLines(body) ?? [];
  const values = new Set<string>();
  lines.forEach((line, index) => {
    const entry = keyOf(line);
    if (entry?.key !== key) return;
    if (entry.value.startsWith("${{"))
      throw new Error(`job ${job}: its matrix gives ${key} the value of an expression`);
    for (const value of listItems(entry.value, linesBelow(lines, index))) values.add(value);
  });
  return [...values];
}

/**
 * The names under which GitHub reports a job's runs, which are the names that a ruleset requires: its `name:` (or its key, without one),
 * with each `${{ matrix.<key> }}` replaced by every value that the job's matrix gives that key. Throws for a name with any other
 * expression, and for a job with a matrix whose name uses none of its values (GitHub then adds each run's values in parentheses), which
 * this reader does not model, so that a job it cannot name fails the test instead of passing unchecked.
 */
export function checkNames(job: string, body: string[]): string[] {
  const name = jobKeys(body).get("name")?.value ?? job;
  const expressions = [...name.matchAll(/\$\{\{(.*?)\}\}/g)];
  if (expressions.length === 0 && matrixLines(body) !== null)
    throw new Error(`job ${job} has a matrix, but its name ${name} uses none of its values`);
  let names = [name];
  for (const [expression, inner = ""] of expressions) {
    const key = /^\s*matrix\.([A-Za-z0-9_-]+)\s*$/.exec(inner)?.[1];
    if (key === undefined)
      throw new Error(`job ${job}: its name ${name} has an expression other than a value of its matrix`);
    const values = matrixValues(job, body, key);
    if (values.length === 0) throw new Error(`job ${job}: its name uses matrix.${key}, which its matrix does not give`);
    names = names.flatMap((partial) => values.map((value) => partial.replace(expression, () => value)));
  }
  return names;
}

/** The lines of a job's first step: the first list item below `steps:`, up to the next item. */
export function firstStep(body: string[]): string[] {
  const steps = jobKeys(body).get("steps");
  if (steps === undefined) return [];
  const lines = linesBelow(body, steps.index);
  const itemIndent = indentOf(lines[0] ?? "");
  const next = lines.findIndex(
    (line, index) => index > 0 && indentOf(line) === itemIndent && line.trimStart().startsWith("-"),
  );
  return lines.slice(0, next < 0 ? lines.length : next);
}

/** `if: ${{ !cancelled() }}`, with or without the expression's braces, in any spacing. */
export const notCancelled = /^(?:\$\{\{\s*!\s*cancelled\(\s*\)\s*\}\}|!\s*cancelled\(\s*\))$/;

/** A step's own keys (name, id, if, uses, with, env, run, ...), each with the index of its line in the step and its value. */
export function stepKeys(step: string[]): Map<string, { index: number; value: string }> {
  const keyIndent = keyOf(step[0] ?? "")?.indent;
  const keys = new Map<string, { index: number; value: string }>();
  step.forEach((line, index) => {
    const entry = keyOf(line);
    if (entry !== undefined && entry.indent === keyIndent && !keys.has(entry.key))
      keys.set(entry.key, { index, value: entry.value });
  });
  return keys;
}

export const skippedWhenNeedsFail = `it does not run with if: \${{ !cancelled() }}, so GitHub skips it when a job it needs failed`;
export const jobContinuesOnError = "it has continue-on-error:, with which a run can pass although the job failed";
export const guardHasIf = "its first step has an if: of its own, which can skip it";
export const guardContinuesOnError =
  "its first step has continue-on-error:, with which the job goes on after the step failed";

/**
 * What keeps a job's first step, its guard, from failing the job when a job it needs failed: GitHub skips a job whose needs failed,
 * unless the job runs with `if: ${{ !cancelled() }}`; a job with `continue-on-error:` can let its run pass although it failed; and a
 * first step with an `if:` of its own can be skipped, or with `continue-on-error:` let the job go on after it failed.
 */
export function guardShapeProblems(body: string[]): string[] {
  const problems: string[] = [];
  const keys = jobKeys(body);
  if (!notCancelled.test(keys.get("if")?.value ?? "")) problems.push(skippedWhenNeedsFail);
  if (keys.has("continue-on-error")) problems.push(jobContinuesOnError);
  const step = stepKeys(firstStep(body));
  if (step.has("if")) problems.push(guardHasIf);
  if (step.has("continue-on-error")) problems.push(guardContinuesOnError);
  return problems;
}

/** The workflows in `folder` (by default .github/workflows), by file name: GitHub runs those named *.yml and *.yaml. */
export function workflows(folder = workflowFolder): Map<string, string> {
  const names = readdirSync(folder).filter((name) => /\.ya?ml$/i.test(name));
  return new Map(names.sort().map((name) => [name, readFileSync(join(folder, name), "utf8")]));
}

/** The steps of a job: each list item below `steps:`, with its lines. */
export function jobSteps(body: string[]): string[][] {
  const steps = jobKeys(body).get("steps");
  if (steps === undefined) return [];
  const lines = linesBelow(body, steps.index);
  const itemIndent = indentOf(lines[0] ?? "");
  const result: string[][] = [];
  for (const line of lines) {
    if (indentOf(line) === itemIndent && line.trimStart().startsWith("-")) result.push([line]);
    else result[result.length - 1]?.push(line);
  }
  return result;
}

/** The keys and values of the mapping below the key on line `index` (a job's outputs:, a step's with: or env:), without comment or quotes. */
export function mappingBelow(lines: string[], index: number): Map<string, string> {
  const below = linesBelow(lines, index);
  const keyIndent = indentOf(below[0] ?? "");
  const mapping = new Map<string, string>();
  for (const line of below) {
    const entry = keyOf(line);
    if (entry !== undefined && indentOf(line) === keyIndent && !mapping.has(entry.key))
      mapping.set(entry.key, entry.value);
  }
  return mapping;
}

/** The mapping below the step's own key `key` (with: or env:), empty when the step has none. */
export function stepMapping(step: string[], key: string): Map<string, string> {
  const entry = stepKeys(step).get(key);
  return entry === undefined ? new Map() : mappingBelow(step, entry.index);
}

/** A step's script: the value of its run: key, or the lines of the block below it, each trimmed; comment lines are left out. */
export function stepScript(step: string[]): string[] {
  const run = stepKeys(step).get("run");
  if (run === undefined) return [];
  if (!/^[|>][-+]?$/.test(run.value)) return [run.value];
  return linesBelow(step, run.index).map((line) => line.trim());
}
