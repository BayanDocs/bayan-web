// The workflows of .github/workflows, read as text for the unit tests that check them (ubuntu-packages-lock.test.ts and
// workflow-artifacts.test.ts), without a YAML parser: the plain layout that these workflows use, two spaces per level, `key: value`, lists
// as `[a, b]` or `- a` indented below their key, literal block scalars (`|`), `{}`, plain and quoted values, comments. The reader fails
// closed (FU-36, FU-41): it throws on every line outside a literal block scalar that is not in that layout (a quoted or explicit key, a
// space before a key's colon, a flow mapping other than `{}`, an anchor, an alias, a tag, a merge key, a value continued on the next line,
// an escape in a double-quoted value), on a folded block scalar (`>`, whose lines YAML joins into one), on a list at the indentation of the
// key whose value it is (which YAML reads as that value, and this reader would not), and, anywhere, on a character that YAML parsers may
// read as a line break or that does not show: every control character but the line feed (a tab, or a carriage return that does not end a
// line), every format character, the line and paragraph separators, and every space but ASCII's. So a workflow that it would misread
// fails a test instead of passing unchecked, and a test that uses it also checks that it still finds what it must. Names that GitHub
// reads in any letter case are compared without it: the inputs of a step (stepInputs) and the variables that change how a guard runs
// (guardStepProblems).

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const workflowFolder = join(import.meta.dirname, "../../.github/workflows");

/** A YAML scalar without its trailing comment, and a quoted one without its quotes. */
export function stripComment(value: string): string {
  const text = value.trim();
  const quote = text[0];
  if (quote === "'" || quote === '"') {
    let end = 1;
    for (;;) {
      end = text.indexOf(quote, end);
      if (end < 0) return text;
      if (quote === "'" && text[end + 1] === "'") end += 2;
      else break;
    }
    const inner = text.slice(1, end);
    return quote === "'" ? inner.replaceAll("''", "'") : inner;
  }
  return text.replace(/(?:^|\s+)#.*$/, "").trim();
}

export const indentOf = (line: string): number => line.length - line.trimStart().length;

/** A key of a mapping, possibly the first key of a list item, as this reader reads it: a plain name followed directly by its colon. */
const keyLine = /^( *)(- )?([A-Za-z0-9_-]+):(?: +(.*))?$/;

/** A line that is a key of a mapping, possibly the first key of a list item: its indent (of the key), its name and its value. */
export function keyOf(line: string): { indent: number; key: string; value: string } | undefined {
  const match = keyLine.exec(line);
  if (match === null) return undefined;
  const [, spaces = "", dash = "", key = "", value = ""] = match;
  return { indent: spaces.length + dash.length, key, value: stripComment(value) };
}

/**
 * A character that YAML parsers may read as a line break (U+0085, U+2028, U+2029, a carriage return) or that does not show: every control
 * character but the line feed, every format character (such as U+200B or the bidirectional controls), the line and paragraph separators,
 * and every space but ASCII's.
 */
const refusedCharacter = /(?![\n ])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}]/u;

/** A literal block scalar's indicator, `|` with or without `-` or `+`: this reader reads no indentation indicator and no comment after it. */
const blockScalar = /^\|[-+]?$/;

/**
 * A folded block scalar's indicator, `>` with or without `-`, `+` or an indentation indicator, which this reader refuses: YAML joins the
 * lines of a folded block scalar into one, while this reader would read them one by one, so a guard whose first line is a comment would
 * read as a check here and run as one comment (the security review of bayan-desktop#27; FU-41).
 */
const foldedScalar = /^>/;

/** A comment after a value, or nothing. */
const commentOrNothing = /^(?: +#.*)?$/;

/** Throws unless `text`, a value or a list item, is a plain or quoted value that YAML reads as this reader does. */
function checkScalar(text: string, where: string): void {
  const quote = text[0];
  if (quote === "'" || quote === '"') {
    let end = 1;
    for (;;) {
      end = text.indexOf(quote, end);
      if (end < 0) throw new Error(`${where}: a quoted value that does not end on its line: ${text}`);
      if (quote === "'" && text[end + 1] === "'") end += 2;
      else break;
    }
    if (!commentOrNothing.test(text.slice(end + 1))) throw new Error(`${where}: text after a quoted value: ${text}`);
    if (quote === '"' && text.slice(1, end).includes("\\"))
      throw new Error(`${where}: an escape in a double-quoted value: ${text}`);
    return;
  }
  // An anchor, an alias, a tag, a directive, a reserved character, a flow collection, a block scalar with a comment, a nested list item, an
  // explicit key or an empty value; and a colon that YAML reads as a key's.
  if (text === "" || /^[&*!%@`{}[\]|>,#]/.test(text) || /^[-?:](?: |$)/.test(text))
    throw new Error(`${where}: a value this reader cannot read: ${text}`);
  if (/: |:$/.test(text.replace(/ #.*$/, "")))
    throw new Error(`${where}: a value with a colon that YAML reads as a key's: ${text}`);
}

/** Throws unless `value`, a key's value on its line or a list item, is `{}`, a list on one line (`[a, b]`) or a plain or quoted value. */
function checkValue(value: string, where: string): void {
  const text = value.trimEnd();
  if (/^\{\}/.test(text) && commentOrNothing.test(text.slice(2))) return;
  if (text.startsWith("[")) {
    const end = text.indexOf("]");
    const inner = end < 0 ? undefined : text.slice(1, end);
    if (inner === undefined || /[[{}]/.test(inner) || !commentOrNothing.test(text.slice(end + 1)))
      throw new Error(`${where}: a list this reader cannot read: ${text}`);
    for (const item of inner.split(",")) if (item.trim() !== "") checkScalar(item.trim(), where);
    return;
  }
  checkScalar(text, where);
}

/**
 * The lines of a workflow, a carriage return before a line feed removed, after checking that this reader reads every one of them as YAML
 * does: throws, naming the line, on a character that YAML parsers may read as a line break or that does not show, on a folded block
 * scalar, on a list item at the indentation of the key whose value it is, and on a line outside a literal block scalar that is not blank,
 * a comment, a key with a value that this reader reads, or a list item.
 */
export function workflowLines(workflow: string): string[] {
  const lines = workflow.replace(/\r\n/g, "\n").split("\n");
  // The indent of the key whose block scalar the lines below belong to, while they do.
  let scalarOf: number | undefined;
  // The indent of the last key whose value is below it (nothing but a comment after its colon), until the next line with content.
  let parent: number | undefined;
  lines.forEach((line, index) => {
    const where = `line ${index + 1}`;
    const refused = refusedCharacter.exec(line)?.[0];
    if (refused !== undefined)
      throw new Error(
        `${where}: the character U+${(refused.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}, which YAML parsers may read as a line break, or which does not show`,
      );
    const indent = indentOf(line);
    if (scalarOf !== undefined) {
      if (line.trim() === "" || indent > scalarOf) return;
      scalarOf = undefined;
    }
    const rest = line.slice(indent);
    if (rest === "" || rest.startsWith("#")) return;
    // YAML reads a list at the indentation of the key above it as that key's value (`needs:` with `- engine` below it, at its indent),
    // while this reader takes the value of a key from the lines indented deeper than it, and would read no value at all.
    if (parent !== undefined && indent === parent && rest.startsWith("- "))
      throw new Error(
        `${where}: a list at the indentation of its key, which this reader does not read as its value: ${rest}`,
      );
    parent = undefined;
    const match = keyLine.exec(line);
    if (match === null) {
      if (!rest.startsWith("- ")) throw new Error(`${where}: a line this reader cannot read: ${rest}`);
      checkValue(rest.slice(2), where);
      return;
    }
    const [, spaces = "", dash = "", , value = ""] = match;
    if (foldedScalar.test(value))
      throw new Error(
        `${where}: a folded block scalar (${value.trim()}), whose lines YAML joins into one; write a literal one (|)`,
      );
    if (blockScalar.test(value.trimEnd())) scalarOf = spaces.length + dash.length;
    else if (value.trim() !== "" && !value.startsWith("#")) checkValue(value, where);
    else parent = spaces.length + dash.length;
  });
  return lines;
}

/** The keys of a workflow's top level, each with its value on its line and the lines below it; blank lines and comment lines are left out. */
export function topLevel(workflow: string): Map<string, { value: string; below: string[] }> {
  const keys = new Map<string, { value: string; below: string[] }>();
  let below: string[] | undefined;
  for (const line of workflowLines(workflow)) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (indentOf(line) === 0) {
      const entry = keyOf(line);
      below = entry === undefined || keys.has(entry.key) ? undefined : [];
      if (entry !== undefined && below !== undefined) keys.set(entry.key, { value: entry.value, below });
      continue;
    }
    below?.push(line);
  }
  return keys;
}

/** The jobs of a workflow, each with the lines of its body; blank lines and comment lines are left out. */
export function jobBodies(workflow: string): Map<string, string[]> {
  const jobs = new Map<string, string[]>();
  let inJobs = false;
  let jobIndent: number | undefined;
  let current: string[] | undefined;
  for (const line of workflowLines(workflow)) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const indent = indentOf(line);
    if (indent === 0) {
      inJobs = keyOf(line)?.key === "jobs";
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

/** The steps of a job, each as the range of its lines in the body (from its `-` line up to the next step's): the list items below `steps:`. */
export function stepRanges(body: string[]): Array<[number, number]> {
  const steps = jobKeys(body).get("steps");
  if (steps === undefined) return [];
  const start = steps.index + 1;
  const end = start + linesBelow(body, steps.index).length;
  const itemIndent = indentOf(body[start] ?? "");
  const ranges: Array<[number, number]> = [];
  for (let index = start; index < end; index++) {
    const line = body[index] ?? "";
    if (indentOf(line) !== itemIndent || !line.trimStart().startsWith("-")) continue;
    const previous = ranges[ranges.length - 1];
    if (previous !== undefined) previous[1] = index;
    ranges.push([index, end]);
  }
  return ranges;
}

/** The steps of a job: each list item below `steps:`, with its lines. */
export function jobSteps(body: string[]): string[][] {
  return stepRanges(body).map(([start, end]) => body.slice(start, end));
}

/** The lines of a job's first step: the first list item below `steps:`, up to the next item. */
export function firstStep(body: string[]): string[] {
  return jobSteps(body)[0] ?? [];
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
export const guardHasShell = "its first step has a shell: of its own, which can run something else than its script";
export const defaultShell = (where: "the job" | "the workflow"): string =>
  `${where} sets defaults: run: shell:, which can run something else than the first step's script`;
/**
 * The variables with which bash runs other code before a script, or reads it without running it, found in any letter case (setsKey). No
 * guard of these workflows runs Node.js, so NODE_OPTIONS, which bayan-core's Node.js guards refuse, is not among them.
 */
export const shellVariables: ReadonlyMap<string, string> = new Map([
  ["BASH_ENV", "runs the file that it names before the script"],
  ["SHELLOPTS", "reads the script without running it (noexec)"],
]);
export const shellVariableSet = (variable: string): string =>
  `${variable} is set in an env: that reaches its first step, with which bash ${shellVariables.get(variable) ?? ""}`;
export const envFromExpression =
  "an env: that reaches its first step comes from an expression, whose variables this reader cannot see";

/**
 * Whether any of `lines` is a key `key`, in any letter case, at any depth. Windows reads the names of environment variables in any letter
 * case (actions/runner, src/Runner.Common/Util/VarUtil.cs, EnvironmentVariableKeyComparer), so there `bash_env:` sets BASH_ENV; on Linux
 * and macOS, and for `shell`, a keyword that GitHub reads only as written, another letter case only refuses more.
 */
const setsKey = (lines: string[], key: string): boolean =>
  lines.some((line) => keyOf(line)?.key.toUpperCase() === key.toUpperCase());

/** The lines of a job's body apart from the inputs that a step gives its action (below `with:`), which reach no shell, and block scalars. */
function settingLines(body: string[]): string[] {
  const left = new Set<number>();
  body.forEach((line, index) => {
    const entry = keyOf(line);
    if (left.has(index) || entry === undefined || (entry.key !== "with" && !blockScalar.test(entry.value))) return;
    for (let below = linesBelow(body, index).length; below > 0; below--) left.add(index + below);
  });
  return body.filter((_, index) => !left.has(index));
}

/**
 * What can keep a job's first step, its guard, from stopping the job, apart from GitHub skipping the job: `continue-on-error:` on the job
 * lets a run pass although the job failed; an `if:` of the step's own can skip it, and its `continue-on-error:` lets the job go on after it
 * failed; a `shell:` of its own, or the job's or the workflow's `defaults: run: shell:`, can run something else than its script; and
 * BASH_ENV or SHELLOPTS, in any letter case, in an `env:` that reaches it (the workflow's, or any in the job but an action's inputs: its
 * own, its steps', its container's) makes bash run other code first, or read the script without running it. An `env:` that reaches it
 * and comes from an expression (the workflow's, the job's, the step's or the container's) hides its variables from this reader.
 */
export function guardStepProblems(workflow: string, body: string[]): string[] {
  const problems: string[] = [];
  const keys = jobKeys(body);
  if (keys.has("continue-on-error")) problems.push(jobContinuesOnError);
  const step = stepKeys(firstStep(body));
  if (step.has("if")) problems.push(guardHasIf);
  if (step.has("continue-on-error")) problems.push(guardContinuesOnError);
  if (step.has("shell")) problems.push(guardHasShell);
  const defaults = keys.get("defaults");
  if (defaults !== undefined && setsKey(linesBelow(body, defaults.index), "shell"))
    problems.push(defaultShell("the job"));
  const top = topLevel(workflow);
  if (setsKey(top.get("defaults")?.below ?? [], "shell")) problems.push(defaultShell("the workflow"));
  const env = top.get("env");
  const workflowEnv = env?.below.filter((line) => indentOf(line) === indentOf(env.below[0] ?? "")) ?? [];
  const settings = settingLines(body);
  for (const variable of shellVariables.keys())
    if (setsKey(workflowEnv, variable) || setsKey(settings, variable)) problems.push(shellVariableSet(variable));
  const container = keys.get("container");
  const envs = [
    env?.value,
    keys.get("env")?.value,
    step.get("env")?.value,
    container?.value === "" ? mappingBelow(body, container.index).get("env") : undefined,
  ];
  if (envs.some((value) => value !== undefined && value !== "" && value !== "{}")) problems.push(envFromExpression);
  return problems;
}

/**
 * What keeps a job's first step, its guard, from failing the job when a job it needs failed: GitHub skips a job whose needs failed, unless
 * the job runs with `if: ${{ !cancelled() }}`, and whatever else can keep the step from stopping the job (guardStepProblems).
 */
export function guardShapeProblems(workflow: string, body: string[]): string[] {
  const skipped = notCancelled.test(jobKeys(body).get("if")?.value ?? "") ? [] : [skippedWhenNeedsFail];
  return [...skipped, ...guardStepProblems(workflow, body)];
}

/**
 * The workflows in `folder` (by default .github/workflows), by file name: GitHub runs those named *.yml and *.yaml. Throws, naming the
 * file and the line, for a workflow that this reader cannot read.
 */
export function workflows(folder = workflowFolder): Map<string, string> {
  const names = readdirSync(folder).filter((name) => /\.ya?ml$/i.test(name));
  return new Map(
    names.sort().map((name) => {
      const text = readFileSync(join(folder, name), "utf8");
      try {
        workflowLines(text);
      } catch (error) {
        throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
      return [name, text];
    }),
  );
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

/**
 * The inputs that a step gives its action (below `with:`), by their names in lower case: the runner hands each input to the action as the
 * environment variable INPUT_<NAME>, the name in upper case (actions/runner, src/Runner.Worker/Handlers/Handler.cs,
 * AddInputsToEnvironment), so the action reads `Name:` as `name:`. GitHub refuses two keys of a mapping that differ only in letter case
 * (TemplateReader.cs, "already defined"), so a workflow that it runs has at most one input of each name.
 */
export function stepInputs(step: string[]): Map<string, string> {
  return new Map([...stepMapping(step, "with")].map(([name, value]) => [name.toLowerCase(), value]));
}

/**
 * A step's script: the value of its run: key, or the lines of the literal block scalar below it, each trimmed; comment lines are left out.
 * Throws for a folded block scalar, whose lines YAML joins into one, which workflowLines refuses too.
 */
export function stepScript(step: string[]): string[] {
  const run = stepKeys(step).get("run");
  if (run === undefined) return [];
  if (foldedScalar.test(run.value))
    throw new Error(`a run: script as a folded block scalar, whose lines YAML joins into one: ${run.value}`);
  if (!blockScalar.test(run.value)) return [run.value];
  return linesBelow(step, run.index).map((line) => line.trim());
}
