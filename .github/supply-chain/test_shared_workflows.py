#!/usr/bin/env python3
# Tests of the two workflows that every BayanDocs repository shares and that hand artifacts between their jobs, codeql.yml and scorecard.yml (FU-36; threat T16 in the docs repository's specs/threat-model.md). The supply-chain workflow runs them: python3 -m unittest discover --start-directory .github/supply-chain --pattern 'test_shared_workflows.py'
#
# What they check, in this repository's copies of the two workflows:
#   - Every github/codeql-action/init step turns off every cache that the pinned action restores or saves (trap-caching: false and dependency-caching: false in its with:, CODEQL_OVERLAY_DATABASE_MODE: none in its env:), so that no cache entry, which a job of an earlier run on main could have planted, reaches an analysis, and no analysis saves one. Check the list again whenever the pin of github/codeql-action moves (the docs repository's developer/dependency-update-runbook.md).
#   - Every actions/download-artifact step downloads by the ID that the upload of a job it needs reported (artifact-ids, from that job's output, which passes on the artifact-id output of an actions/upload-artifact step), never by a name or a pattern, and not from another run or repository, because a later upload in the same run, by any job, can put another artifact under a name. A matrix job's runs share one set of outputs, so a matrix job passes each run's ID in an output of its own, which only the run of that matrix value sets. download-artifact downloads every artifact of the run when it is given an empty ID, so the job's first step stops it unless the ID is a number.
#   - In codeql.yml, every github/codeql-action/upload-sarif step uploads only a file that the step just before it checked (sha256sum --check --strict) against the SHA-256 that the job it needs recorded, in the step just before that job uploaded the file as an artifact; the job's first step stops it unless that SHA-256 is well formed; and the job, a required check, runs even when its analysis failed (if: ${{ !cancelled() }}), with neither the job nor its first step able to go on after a failure (no continue-on-error:, no if: on the first step).
# The workflows are read as text by a small reader of the plain layout that these workflows use, not by a YAML library (the checks use Python's standard library only); a workflow that it cannot read fails the tests. Each rule is also tested on broken examples.
#
# Needs Python 3.9 or later, nothing else. This folder is identical in all five BayanDocs repositories: change it in all of them together.

from __future__ import annotations

import re
import unittest
from pathlib import Path
from typing import Callable, Dict, List, Optional, Sequence, Tuple, Union

WORKFLOWS = Path(__file__).resolve().parents[1] / "workflows"
# The shared workflows that these tests check, and the one of them whose SARIF files must be checked against their analysis's SHA-256.
SHARED = ("codeql.yml", "scorecard.yml")
SARIF_CHECKED = "codeql.yml"

CODEQL_INIT = re.compile(r"github/codeql-action/init@[0-9a-f]{40}")
DOWNLOAD = re.compile(r"actions/download-artifact@[0-9a-f]{40}")
UPLOAD = re.compile(r"actions/upload-artifact@[0-9a-f]{40}")
UPLOAD_SARIF = re.compile(r"github/codeql-action/upload-sarif@[0-9a-f]{40}")
# What a CodeQL init step must set so that the action restores and saves no cache (github/codeql-action 4.39.3: TRAP caching, on by default on GitHub's runners; dependency caching, off by default; overlay-base databases and their status, which GitHub's feature flags can switch on).
NO_CACHE = ((("with", "trap-caching"), "false"), (("with", "dependency-caching"), "false"), (("env", "CODEQL_OVERLAY_DATABASE_MODE"), "none"))
# download-artifact's inputs that choose artifacts by name, or from another run or repository.
REFUSED_INPUTS = (("name", "downloads an artifact by its name"), ("pattern", "downloads the artifacts whose names match a pattern"), ("github-token", "downloads from another run or repository"), ("repository", "downloads from another repository"), ("run-id", "downloads from another run"))
NOT_CANCELLED = re.compile(r"(?:\$\{\{\s*!\s*cancelled\(\s*\)\s*\}\}|!\s*cancelled\(\s*\))")

Node = Union[str, List["Node"], Dict[str, "Node"]]


class ReadError(Exception):
    """A workflow that the reader cannot read."""


# The reader: mappings ("key: value", "key:" with a block below), lists ("- item", "[a, b]"), block scalars ("|" and ">"), "{}", quoted and plain scalars, comments; two spaces per level.

LINE = re.compile(r"(?P<indent> *)(?P<dash>- )?(?P<rest>.*)")
KEY = re.compile(r"(?P<key>[A-Za-z0-9_.-]+):(?: +(?P<value>.*))?")


def scalar(text: str, number: int) -> str:
    """A scalar without its quotes or trailing comment."""
    text = text.strip()
    if text[:1] in ("'", '"'):
        quote = text[0]
        end = 1
        while True:
            end = text.find(quote, end)
            if end < 0:
                raise ReadError(f"line {number}: unterminated quoted value")
            if quote == "'" and text[end + 1 : end + 2] == "'":
                end += 2
                continue
            break
        rest = text[end + 1 :].strip()
        if rest and not rest.startswith("#"):
            raise ReadError(f"line {number}: text after a quoted value")
        inner = text[1:end]
        if quote == '"' and "\\" in inner:
            raise ReadError(f"line {number}: an escape in a double-quoted value")
        return inner.replace("''", "'") if quote == "'" else inner
    if text[:1] in ("&", "*", "!", "%", "@", "`", "{", ">", "|"):
        raise ReadError(f"line {number}: a value this reader does not read: {text}")
    return re.split(r"\s#", text, maxsplit=1)[0].strip() if not text.startswith("#") else ""


class Reader:
    def __init__(self, text: str) -> None:
        if "\t" in text:
            raise ReadError("a tab character")
        self.lines = text.split("\n")
        self.index = 0

    def content(self) -> Optional[Tuple[int, int, str]]:
        """The next line with content (number, indent, text), skipping blank and comment lines, without consuming it."""
        while self.index < len(self.lines):
            line = self.lines[self.index].rstrip()
            stripped = line.lstrip(" ")
            if stripped and not stripped.startswith("#"):
                return self.index + 1, len(line) - len(stripped), stripped
            self.index += 1
        return None

    def block(self, indent: int) -> Node:
        """The mapping or list whose lines are indented by `indent`."""
        first = self.content()
        if first is None or first[1] != indent:
            raise ReadError(f"line {first[0] if first else len(self.lines)}: expected a block indented by {indent}")
        return self.sequence(indent) if first[2].startswith("- ") or first[2] == "-" else self.mapping(indent, first[2], False)

    def sequence(self, indent: int) -> List[Node]:
        items: List[Node] = []
        while True:
            line = self.content()
            if line is None or line[1] < indent:
                return items
            number, at, text = line
            if at != indent or not text.startswith("- "):
                raise ReadError(f"line {number}: expected a list item indented by {indent}")
            rest = text[2:]
            if KEY.fullmatch(rest):
                items.append(self.mapping(indent + 2, rest, True))
            else:
                self.index += 1
                items.append(scalar(rest, number))

    def mapping(self, indent: int, first: str, after_dash: bool) -> Dict[str, Node]:
        result: Dict[str, Node] = {}
        started = False
        while True:
            line = self.content()
            if line is None:
                return result
            number, at, text = line
            if started or not after_dash:
                if at < indent:
                    return result
                if at != indent:
                    raise ReadError(f"line {number}: unexpected indentation")
            else:
                text = first
            started = True
            match = KEY.fullmatch(text)
            if match is None:
                if at == indent - 2 and text.startswith("- "):
                    return result
                raise ReadError(f"line {number}: expected key: value, found {text}")
            key, value = match.group("key"), (match.group("value") or "").strip()
            if key in result:
                raise ReadError(f"line {number}: the key {key} twice")
            self.index += 1
            if value in ("", "#") or value.startswith("# "):
                below = self.content()
                result[key] = self.block(below[1]) if below is not None and below[1] > indent else ""
            elif re.fullmatch(r"[|>][-+]?", value):
                result[key] = self.block_scalar(indent)
            elif value.startswith("["):
                inner = value[1 : value.index("]")] if "]" in value else None
                if inner is None or "[" in inner:
                    raise ReadError(f"line {number}: a list this reader does not read: {value}")
                result[key] = [scalar(item, number) for item in inner.split(",") if item.strip()]
            elif re.fullmatch(r"\{\}(\s+#.*)?", value):
                result[key] = {}
            else:
                result[key] = scalar(value, number)

    def block_scalar(self, indent: int) -> str:
        lines: List[str] = []
        while self.index < len(self.lines):
            line = self.lines[self.index].rstrip()
            if line.strip() and len(line) - len(line.lstrip(" ")) <= indent:
                break
            lines.append(line)
            self.index += 1
        while lines and not lines[-1].strip():
            lines.pop()
        margin = min((len(line) - len(line.lstrip(" ")) for line in lines if line.strip()), default=0)
        return "\n".join(line[margin:] for line in lines)


def read(text: str) -> Dict[str, Node]:
    reader = Reader(text)
    workflow = reader.block(0)
    rest = reader.content()
    if rest is not None:
        raise ReadError(f"line {rest[0]}: text this reader does not read")
    if not isinstance(workflow, dict):
        raise ReadError("a workflow is a mapping")
    return workflow


# Accessors that give an empty value of the expected type where a key is missing, and refuse a value of another type.


def mapping(node: Optional[Node], what: str) -> Dict[str, Node]:
    if node is None or node == "":
        return {}
    if not isinstance(node, dict):
        raise ReadError(f"{what} is not a mapping")
    return node


def text(node: Optional[Node], what: str) -> str:
    if node is None:
        return ""
    if not isinstance(node, str):
        raise ReadError(f"{what} is not a single value")
    return node


def jobs(workflow: Dict[str, Node]) -> Dict[str, Dict[str, Node]]:
    return {name: mapping(job, f"job {name}") for name, job in mapping(workflow.get("jobs"), "jobs").items()}


def steps(job: Dict[str, Node], name: str) -> List[Dict[str, Node]]:
    listed = job.get("steps", [])
    if not isinstance(listed, list):
        raise ReadError(f"the steps of job {name} are not a list")
    return [mapping(step, f"a step of job {name}") for step in listed]


def needs(job: Dict[str, Node]) -> List[str]:
    value = job.get("needs", [])
    return [value] if isinstance(value, str) else [text(item, "needs") for item in value] if isinstance(value, list) else []


def matrix_values(job: Dict[str, Node], name: str, key: str) -> List[str]:
    """Every value that a job's matrix gives `key`, in its own list and in its include entries; refuses a value from an expression."""
    matrix = mapping(mapping(job.get("strategy"), f"the strategy of job {name}").get("matrix"), f"the matrix of job {name}")
    values: List[str] = []
    own = matrix.get(key)
    entries = [own] if isinstance(own, str) else list(own) if isinstance(own, list) else []
    entries += [mapping(item, "an include entry").get(key) for item in matrix.get("include", []) or []]  # type: ignore[union-attr]
    for entry in entries:
        if entry is None:
            continue
        value = text(entry, f"matrix.{key} of job {name}")
        if "${{" in value:
            raise ReadError(f"job {name}: its matrix gives {key} the value of an expression")
        if value not in values:
            values.append(value)
    return values


def script(step: Dict[str, Node]) -> List[str]:
    """A step's script, line by line, each without the indentation."""
    return [line.strip() for line in text(step.get("run"), "a run: script").split("\n")]


# The rules.


def cache_problems(workflow: Dict[str, Node]) -> List[str]:
    """Each CodeQL init step that leaves a cache of CodeQL on."""
    problems = []
    for name, job in jobs(workflow).items():
        for number, step in enumerate(steps(job, name), start=1):
            if not CODEQL_INIT.fullmatch(text(step.get("uses"), "uses")):
                continue
            for (section, key), value in NO_CACHE:
                if text(mapping(step.get(section), section).get(key), key) != value:
                    problems.append(f"job {name}, step {number}: its CodeQL init step does not set {key}: {value} in its {section}:")
    return problems


Read = Tuple[str, Optional[str]]  # an output that a consuming job reads, and the matrix value of the run that reads it, if it reads one per run


def needed_outputs(expression: str, name: str, job: Dict[str, Node]) -> Union[Tuple[str, List[Read]], str]:
    """The job that `expression` reads from and the outputs it reads (one per run of the consuming job's matrix for an index by matrix value), or why it is not an output of a job that the consuming job needs."""
    plain = re.fullmatch(r"\$\{\{\s*needs\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_-]+)\s*\}\}", expression)
    per_run = re.fullmatch(r"\$\{\{\s*needs\.([A-Za-z0-9_-]+)\.outputs\[\s*format\(\s*'\{0\}([A-Za-z0-9_-]*)'\s*,\s*matrix\.([A-Za-z0-9_-]+)\s*\)\s*\]\s*\}\}", expression)
    match = plain or per_run
    if match is None:
        return f"{expression} is not an output of a job it needs"
    if match.group(1) not in needs(job):
        return f"{expression} is an output of the job {match.group(1)}, which it does not need"
    if plain is not None:
        return plain.group(1), [(plain.group(2), None)]
    values = matrix_values(job, name, per_run.group(3))
    if not values:
        return f"{expression} reads matrix.{per_run.group(3)}, which its matrix does not give"
    return per_run.group(1), [(f"{value}{per_run.group(2)}", value) for value in values]


def producing_step(producer: str, job: Dict[str, Node], read: Read, field: str) -> Union[Tuple[int, Dict[str, Node]], str]:
    """The step (with its index) whose output `field` the producing job's output passes on: `${{ steps.<id>.outputs.<field> }}` in a job without a matrix, and in a matrix job only `${{ matrix.<key> == '<value>' && steps.<id>.outputs.<field> || '' }}`, with the reading run's value, so that no other run sets it."""
    output, value = read
    expression = text(mapping(job.get("outputs"), f"the outputs of job {producer}").get(output), output)
    if not expression:
        return f"the job {producer} has no output {output}"
    if "matrix" not in mapping(job.get("strategy"), "strategy"):
        match = re.fullmatch(rf"\$\{{\{{\s*steps\.([A-Za-z0-9_-]+)\.outputs\.{field}\s*\}}\}}", expression)
        if match is None:
            return f"the output {output} of the job {producer} is not the {field} output of one of its steps"
        step_id = match.group(1)
    else:
        match = re.fullmatch(rf"\$\{{\{{\s*matrix\.([A-Za-z0-9_-]+)\s*==\s*'([^']*)'\s*&&\s*steps\.([A-Za-z0-9_-]+)\.outputs\.{field}\s*\|\|\s*''\s*\}}\}}", expression)
        if match is None or match.group(2) != value or value not in matrix_values(job, producer, match.group(1)):
            return f"the output {output} of the matrix job {producer} is not set by the run of its matrix value {value or '(none read)'} alone"
        step_id = match.group(3)
    for index, step in enumerate(steps(job, producer)):
        if text(step.get("id"), "id") == step_id:
            return index, step
    return f"the job {producer} has no step {step_id}"


def stops_unless_number(lines: Sequence[str], variable: str) -> bool:
    """Whether a script ends the job unless the variable holds a positive whole number: a case that exits for '' | 0* | *[!0-9]*."""
    start = list(lines).index(f'case "${variable}" in') if f'case "${variable}" in' in lines else -1
    if start < 0 or start + 1 >= len(lines) or lines[start + 1] != "'' | 0* | *[!0-9]*)":
        return False
    end = list(lines).index(";;", start) if ";;" in lines[start:] else len(lines)
    return "exit 1" in lines[start + 2 : end]


def stops_unless_sha256(lines: Sequence[str], variable: str) -> bool:
    """Whether a script ends the job unless the variable holds a SHA-256 in lowercase hexadecimal."""
    test = f'if ! [[ "${variable}" =~ ^[0-9a-f]{{64}}$ ]]; then'
    if test not in lines:
        return False
    start = list(lines).index(test)
    end = list(lines).index("fi", start) if "fi" in lines[start:] else len(lines)
    return "exit 1" in lines[start + 1 : end]


def first_step_checks(job: Dict[str, Node], name: str, expression: str, stops: Callable[[Sequence[str], str], bool]) -> bool:
    """Whether the job's first step reads `expression` into a variable of its env: and ends the job unless `stops` says the value is good."""
    listed = steps(job, name)
    if not listed:
        return False
    first = listed[0]
    return any(text(value, variable) == expression and stops(script(first), variable) for variable, value in mapping(first.get("env"), "env").items())


def download_problems(workflow: Dict[str, Node]) -> Dict[str, List[str]]:
    """What is wrong with each download-artifact step, by job and step."""
    every = jobs(workflow)
    result: Dict[str, List[str]] = {}
    for name, job in every.items():
        for number, step in enumerate(steps(job, name), start=1):
            if not DOWNLOAD.fullmatch(text(step.get("uses"), "uses")):
                continue
            problems = result.setdefault(f"{name}, step {number}", [])
            inputs = mapping(step.get("with"), "with")
            problems += [f"{reason} ({key}:)" for key, reason in REFUSED_INPUTS if key in inputs]
            ids = text(inputs.get("artifact-ids"), "artifact-ids")
            if not ids:
                problems.append("gives no artifact-ids, so it downloads every artifact of the run")
                continue
            source = needed_outputs(ids, name, job)
            if isinstance(source, str):
                problems.append(source)
                continue
            producer, reads = source
            for read in reads:
                found = producing_step(producer, every.get(producer, {}), read, "artifact-id")
                if isinstance(found, str):
                    problems.append(found)
                elif not UPLOAD.fullmatch(text(found[1].get("uses"), "uses")):
                    problems.append(f"the output {read[0]} of the job {producer} does not come from actions/upload-artifact")
            if not first_step_checks(job, name, ids, stops_unless_number):
                problems.append(f"its job's first step does not stop the job unless {ids} is a number")
    return result


def as_in_script(path: str) -> str:
    """A path as a step's input gives it and as a script names it."""
    return re.sub(r"^\$\{\{\s*runner\.temp\s*\}\}", "$RUNNER_TEMP", path)


def sarif_problems(workflow: Dict[str, Node]) -> Dict[str, List[str]]:
    """What is wrong with each job that uploads a SARIF file to code scanning."""
    every = jobs(workflow)
    result: Dict[str, List[str]] = {}
    for name, job in every.items():
        listed = steps(job, name)
        uploads = [index for index, step in enumerate(listed) if UPLOAD_SARIF.fullmatch(text(step.get("uses"), "uses"))]
        if not uploads:
            continue
        problems = result.setdefault(name, [])
        if not NOT_CANCELLED.fullmatch(text(job.get("if"), "if")):
            problems.append("it does not run with if: ${{ !cancelled() }}, so GitHub skips it when its analysis failed")
        if "continue-on-error" in job:
            problems.append("it has continue-on-error:, with which a run can pass although the job failed")
        if listed and ("if" in listed[0] or "continue-on-error" in listed[0]):
            problems.append("its first step has an if: or a continue-on-error: of its own")
        for at in uploads:
            sarif = as_in_script(text(mapping(listed[at].get("with"), "with").get("sarif_file"), "sarif_file"))
            check = listed[at - 1] if at > 0 else {}
            env = list(mapping(check.get("env"), "env").items())
            if len(env) != 1 or text(check.get("run"), "run") != f'echo "${env[0][0]}  {sarif}" | sha256sum --check --strict':
                problems.append(f"the step before its upload does not check {sarif} with sha256sum --check --strict")
                continue
            variable, expression = env[0][0], text(env[0][1], "env")
            if "if" in check or "continue-on-error" in check:
                problems.append("the step that checks the SHA-256 has an if: or a continue-on-error: of its own")
            if not first_step_checks(job, name, expression, stops_unless_sha256):
                problems.append(f"its first step does not stop the job unless {expression} is a SHA-256")
            source = needed_outputs(expression, name, job)
            if isinstance(source, str):
                problems.append(source)
                continue
            producer, reads = source
            producer_steps = steps(every.get(producer, {}), producer)
            for read in reads:
                found = producing_step(producer, every.get(producer, {}), read, "sha256")
                if isinstance(found, str):
                    problems.append(found)
                    continue
                index, hashing = found
                upload = producer_steps[index + 1] if index + 1 < len(producer_steps) else {}
                uploaded = as_in_script(text(mapping(upload.get("with"), "with").get("path"), "path"))
                lines = script(hashing)
                if not (UPLOAD.fullmatch(text(upload.get("uses"), "uses")) and any(f'sha256sum "{uploaded}"' in line for line in lines) and any('"sha256=' in line and '>> "$GITHUB_OUTPUT"' in line for line in lines)):
                    problems.append(f"the output {read[0]} of the job {producer} is not the SHA-256 of the file that its next step uploads")
    return result


class SharedWorkflowTests(unittest.TestCase):
    def test_the_shared_workflows_restore_no_codeql_cache_and_pass_artifacts_only_by_id_and_sarif_files_only_checked(self) -> None:
        found = []
        for file in SHARED:
            workflow = read((WORKFLOWS / file).read_text(encoding="utf-8"))
            with self.subTest(workflow=file):
                self.assertEqual(cache_problems(workflow), [])
                downloads = download_problems(workflow)
                self.assertEqual({where: problems for where, problems in downloads.items() if problems}, {})
                found += [f"{file}: {where}" for where in downloads]
                if file == SARIF_CHECKED:
                    uploads = sarif_problems(workflow)
                    self.assertEqual({job: problems for job, problems in uploads.items() if problems}, {})
                    self.assertTrue(uploads, "codeql.yml uploads no SARIF file that this reader finds")
                    self.assertTrue(any(CODEQL_INIT.fullmatch(text(step.get("uses"), "uses")) for name, job in jobs(workflow).items() for step in steps(job, name)), "codeql.yml has no CodeQL init step that this reader finds")
        # Both workflows hand on artifacts; if the reader stopped finding their downloads, the checks above would pass without checking anything.
        self.assertTrue(any(where.startswith("codeql.yml: ") for where in found), found)
        self.assertTrue(any(where.startswith("scorecard.yml: ") for where in found), found)


SHA = "9000827ccba6bdab643e8b6fd33ac0654aef8333"
NUMBER_GUARD = """        run: |
          case "${variable}" in
            '' | 0* | *[!0-9]*)
              exit 1
              ;;
          esac"""

EXAMPLE_INIT = f"""name: Example
jobs:
  analysis:
    runs-on: ubuntu-24.04
    steps:
      - name: Initialize CodeQL
        uses: github/codeql-action/init@{SHA} # v4.39.3
        env:
          CODEQL_OVERLAY_DATABASE_MODE: none
        with:
          languages: python
          trap-caching: false
          dependency-caching: "false" # quoted: the same text for the action
      - uses: github/codeql-action/init@{SHA}
        env:
          CODEQL_OVERLAY_DATABASE_MODE: overlay
        with:
          trap-caching: true
      - uses: github/codeql-action/analyze@{SHA}
"""


def example_downloads() -> str:
    guard = lambda variable: NUMBER_GUARD.replace("{variable}", variable)  # noqa: E731
    return f"""name: Example
jobs:
  build:
    runs-on: ubuntu-24.04
    outputs:
      artifact-id: ${{{{ steps.upload.outputs.artifact-id }}}}
      from-run: ${{{{ steps.record.outputs.artifact-id }}}}
    steps:
      - id: upload
        uses: actions/upload-artifact@{SHA} # v7.0.2
      - id: record
        run: echo "artifact-id=1" >> "$GITHUB_OUTPUT"
  good:
    needs: build
    runs-on: ubuntu-24.04
    steps:
      - env:
          ID: ${{{{ needs.build.outputs.artifact-id }}}}
{guard("ID")}
      - uses: actions/download-artifact@{SHA} # v8.0.2
        with:
          artifact-ids: ${{{{ needs.build.outputs.artifact-id }}}}
  by-name:
    needs: [build]
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/download-artifact@{SHA}
        with:
          name: package
          pattern: pack*
          repository: someone/else
          run-id: "1"
  not-needed:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/download-artifact@{SHA}
        with:
          artifact-ids: ${{{{ needs.build.outputs.artifact-id }}}}
  not-an-upload:
    needs:
      - build
    runs-on: ubuntu-24.04
    steps:
      - env:
          ID: ${{{{ needs.build.outputs.from-run }}}}
{guard("ID")}
      - uses: actions/download-artifact@{SHA}
        with:
          artifact-ids: ${{{{ needs.build.outputs.from-run }}}}
  unchecked:
    needs: build
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@{SHA}
      - uses: actions/download-artifact@{SHA}
        with:
          artifact-ids: ${{{{ needs.build.outputs.artifact-id }}}}
  matrix-build:
    strategy:
      matrix:
        part: [one, two]
        include:
          - part: three
    runs-on: ubuntu-24.04
    outputs:
      one-artifact-id: ${{{{ matrix.part == 'one' && steps.upload.outputs.artifact-id || '' }}}}
      two-artifact-id: ${{{{ matrix.part == 'one' && steps.upload.outputs.artifact-id || '' }}}}
      three-artifact-id: ${{{{ matrix.part == 'three' && steps.upload.outputs.artifact-id || '' }}}}
      shared: ${{{{ steps.upload.outputs.artifact-id }}}}
    steps:
      - id: upload
        uses: actions/upload-artifact@{SHA}
  matrix-use:
    needs: matrix-build
    strategy:
      matrix:
        part: [one, two, three]
    runs-on: ubuntu-24.04
    steps:
      - env:
          ID: ${{{{ needs.matrix-build.outputs[format('{{0}}-artifact-id', matrix.part)] }}}}
{guard("ID")}
      - uses: actions/download-artifact@{SHA}
        with:
          artifact-ids: ${{{{ needs.matrix-build.outputs[format('{{0}}-artifact-id', matrix.part)] }}}}
  matrix-shared:
    needs: matrix-build
    runs-on: ubuntu-24.04
    steps:
      - env:
          ID: ${{{{ needs.matrix-build.outputs.shared }}}}
{guard("ID")}
      - uses: actions/download-artifact@{SHA}
        with:
          artifact-ids: ${{{{ needs.matrix-build.outputs.shared }}}}
"""


EXAMPLE_SARIF = f"""name: Example
jobs:
  analysis:
    strategy:
      matrix:
        language: [actions, python]
    runs-on: ubuntu-24.04
    outputs:
      actions-artifact-id: ${{{{ matrix.language == 'actions' && steps.upload.outputs.artifact-id || '' }}}}
      actions-sha256: ${{{{ matrix.language == 'actions' && steps.sarif.outputs.sha256 || '' }}}}
      python-artifact-id: ${{{{ matrix.language == 'python' && steps.upload.outputs.artifact-id || '' }}}}
      python-sha256: ${{{{ matrix.language == 'python' && steps.sarif.outputs.sha256 || '' }}}}
    steps:
      - name: Record the SHA-256 of the results
        id: sarif
        run: |
          sha256=$(sha256sum "$RUNNER_TEMP/codeql-sarif/upload.sarif" | cut -d ' ' -f 1)
          echo "sha256=$sha256" >> "$GITHUB_OUTPUT"
      - id: upload
        uses: actions/upload-artifact@{SHA}
        with:
          path: ${{{{ runner.temp }}}}/codeql-sarif/upload.sarif
  analyze:
    needs: analysis
    if: ${{{{ !cancelled() }}}}
    strategy:
      matrix:
        language: [actions, python]
    runs-on: ubuntu-24.04
    steps:
      - name: Stop unless the analysis of this language succeeded
        env:
          ARTIFACT_ID: ${{{{ needs.analysis.outputs[format('{{0}}-artifact-id', matrix.language)] }}}}
          SHA256: ${{{{ needs.analysis.outputs[format('{{0}}-sha256', matrix.language)] }}}}
        run: |
          case "$ARTIFACT_ID" in
            '' | 0* | *[!0-9]*)
              echo "::error::no artifact ID"
              exit 1
              ;;
          esac
          if ! [[ "$SHA256" =~ ^[0-9a-f]{{64}}$ ]]; then
            echo "::error::no SHA-256"
            exit 1
          fi
      - uses: actions/download-artifact@{SHA}
        with:
          artifact-ids: ${{{{ needs.analysis.outputs[format('{{0}}-artifact-id', matrix.language)] }}}}
          path: ${{{{ runner.temp }}}}/codeql-sarif
      - name: Check the results against the SHA-256 that their analysis recorded
        env:
          SHA256: ${{{{ needs.analysis.outputs[format('{{0}}-sha256', matrix.language)] }}}}
        run: echo "$SHA256  $RUNNER_TEMP/codeql-sarif/upload.sarif" | sha256sum --check --strict
      - uses: github/codeql-action/upload-sarif@{SHA}
        with:
          sarif_file: ${{{{ runner.temp }}}}/codeql-sarif/upload.sarif
"""
CHECK_STEP = """      - name: Check the results against the SHA-256 that their analysis recorded
        env:
          SHA256: ${{ needs.analysis.outputs[format('{0}-sha256', matrix.language)] }}
        run: echo "$SHA256  $RUNNER_TEMP/codeql-sarif/upload.sarif" | sha256sum --check --strict
"""


class RuleTests(unittest.TestCase):
    def test_find_a_codeql_init_step_that_leaves_a_cache_on(self) -> None:
        self.assertEqual(
            cache_problems(read(EXAMPLE_INIT)),
            [
                "job analysis, step 2: its CodeQL init step does not set trap-caching: false in its with:",
                "job analysis, step 2: its CodeQL init step does not set dependency-caching: false in its with:",
                "job analysis, step 2: its CodeQL init step does not set CODEQL_OVERLAY_DATABASE_MODE: none in its env:",
            ],
        )

    def test_find_every_download_that_is_not_by_the_id_of_a_needed_jobs_upload(self) -> None:
        missing = "gives no artifact-ids, so it downloads every artifact of the run"
        unchecked = "its job's first step does not stop the job unless ${{ needs.build.outputs.artifact-id }} is a number"
        self.assertEqual(
            download_problems(read(example_downloads())),
            {
                "good, step 2": [],
                "by-name, step 1": ["downloads an artifact by its name (name:)", "downloads the artifacts whose names match a pattern (pattern:)", "downloads from another repository (repository:)", "downloads from another run (run-id:)", missing],
                "not-needed, step 1": ["${{ needs.build.outputs.artifact-id }} is an output of the job build, which it does not need"],
                "not-an-upload, step 2": ["the output from-run of the job build does not come from actions/upload-artifact"],
                "unchecked, step 2": [unchecked],
                # The run of "two" reads an output that the run of "one" sets; "three" comes from an include entry.
                "matrix-use, step 2": ["the output two-artifact-id of the matrix job matrix-build is not set by the run of its matrix value two alone"],
                # A matrix job's runs share one set of outputs: an output that every run sets belongs to none of them.
                "matrix-shared, step 2": ["the output shared of the matrix job matrix-build is not set by the run of its matrix value (none read) alone"],
            },
        )

    def test_pass_an_upload_to_code_scanning_that_checks_the_file_against_its_analysiss_sha256(self) -> None:
        workflow = read(EXAMPLE_SARIF)
        self.assertEqual(sarif_problems(workflow), {"analyze": []})
        self.assertEqual(download_problems(workflow), {"analyze, step 2": []})

    def test_find_an_upload_to_code_scanning_that_could_take_another_file(self) -> None:
        other_expression = "${{ needs.analysis.outputs.python-sha256 }}"
        broken = {
            "without the check": (EXAMPLE_SARIF.replace(CHECK_STEP, ""), ["the step before its upload does not check $RUNNER_TEMP/codeql-sarif/upload.sarif with sha256sum --check --strict"]),
            "with a step between the check and the upload": (EXAMPLE_SARIF.replace(CHECK_STEP, CHECK_STEP + "      - run: cp other.sarif \"$RUNNER_TEMP/codeql-sarif/upload.sarif\"\n"), ["the step before its upload does not check $RUNNER_TEMP/codeql-sarif/upload.sarif with sha256sum --check --strict"]),
            "checking another file": (EXAMPLE_SARIF.replace('"$SHA256  $RUNNER_TEMP/codeql-sarif/upload.sarif"', '"$SHA256  $RUNNER_TEMP/codeql-sarif/other.sarif"'), ["the step before its upload does not check $RUNNER_TEMP/codeql-sarif/upload.sarif with sha256sum --check --strict"]),
            "with a check that need not run": (EXAMPLE_SARIF.replace(CHECK_STEP, CHECK_STEP.replace("        env:", "        continue-on-error: true\n        env:")), ["the step that checks the SHA-256 has an if: or a continue-on-error: of its own"]),
            "against one language's SHA-256 for every language": (
                EXAMPLE_SARIF.replace(CHECK_STEP, CHECK_STEP.replace("${{ needs.analysis.outputs[format('{0}-sha256', matrix.language)] }}", other_expression)),
                [f"its first step does not stop the job unless {other_expression} is a SHA-256", "the output python-sha256 of the matrix job analysis is not set by the run of its matrix value (none read) alone"],
            ),
            "whose first step does not check the SHA-256": (EXAMPLE_SARIF.replace('          if ! [[ "$SHA256" =~ ^[0-9a-f]{64}$ ]]; then\n            echo "::error::no SHA-256"\n            exit 1\n          fi\n', ""), ["its first step does not stop the job unless ${{ needs.analysis.outputs[format('{0}-sha256', matrix.language)] }} is a SHA-256"]),
            "whose analysis hashes another file than it uploads": (
                EXAMPLE_SARIF.replace('sha256sum "$RUNNER_TEMP/codeql-sarif/upload.sarif"', 'sha256sum "$RUNNER_TEMP/other.sarif"'),
                ["the output actions-sha256 of the job analysis is not the SHA-256 of the file that its next step uploads", "the output python-sha256 of the job analysis is not the SHA-256 of the file that its next step uploads"],
            ),
            "that a failed analysis skips": (EXAMPLE_SARIF.replace("    if: ${{ !cancelled() }}\n", ""), ["it does not run with if: ${{ !cancelled() }}, so GitHub skips it when its analysis failed"]),
            "that can pass although it failed": (EXAMPLE_SARIF.replace("    if: ${{ !cancelled() }}\n", "    if: ${{ !cancelled() }}\n    continue-on-error: true\n"), ["it has continue-on-error:, with which a run can pass although the job failed"]),
            "whose first step can be skipped": (EXAMPLE_SARIF.replace("      - name: Stop unless the analysis of this language succeeded\n", "      - name: Stop unless the analysis of this language succeeded\n        if: ${{ github.event_name == 'push' }}\n"), ["its first step has an if: or a continue-on-error: of its own"]),
        }
        for name, (workflow, expected) in broken.items():
            with self.subTest(name):
                self.assertNotEqual(workflow, EXAMPLE_SARIF)
                self.assertEqual(sarif_problems(read(workflow)).get("analyze"), expected)

    def test_refuse_what_the_reader_cannot_read(self) -> None:
        for name, workflow in {
            "a tab": "jobs:\n\ttest: {}\n",
            "a key twice": "jobs:\n  test:\n    runs-on: a\n    runs-on: b\n",
            "a value continued on the next line": "jobs:\n  test:\n    name: a\n      b\n",
            "an anchor": "jobs:\n  test: &job\n    runs-on: a\n",
            "a nested flow list": "jobs:\n  test:\n    needs: [[a]]\n",
            "an escape": 'jobs:\n  test:\n    name: "a\\u0062"\n',
            "a matrix value from an expression": None,
        }.items():
            with self.subTest(name):
                if workflow is None:
                    job = read("jobs:\n  test:\n    strategy:\n      matrix:\n        part: ${{ fromJSON(vars.PARTS) }}\n")["jobs"]["test"]  # type: ignore[index]
                    with self.assertRaises(ReadError):
                        matrix_values(job, "test", "part")  # type: ignore[arg-type]
                else:
                    with self.assertRaises(ReadError):
                        read(workflow)

    def test_read_the_layout_that_the_workflows_use(self) -> None:
        workflow = read(
            "name: Example # a comment\non:\n  pull_request:\n  merge_group:\n    types: [checks_requested]\n  schedule:\n    - cron: \"23 6 * * 2\"\npermissions: {}\n"
            "jobs:\n  test:\n    needs: [a, b]\n    steps:\n      - name: One\n        run: |\n          # a comment of the script\n          echo 'a: b' # not a comment of YAML\n\n          exit 0\n      - uses: x@y\n        with:\n          config: |\n            paths-ignore:\n              - a\n"
        )
        self.assertEqual(workflow["name"], "Example")
        self.assertEqual(workflow["on"], {"pull_request": "", "merge_group": {"types": ["checks_requested"]}, "schedule": [{"cron": "23 6 * * 2"}]})
        self.assertEqual(workflow["permissions"], {})
        test = jobs(workflow)["test"]
        self.assertEqual(needs(test), ["a", "b"])
        listed = steps(test, "test")
        self.assertEqual(listed[0]["run"], "# a comment of the script\necho 'a: b' # not a comment of YAML\n\nexit 0")
        self.assertEqual(mapping(listed[1]["with"], "with"), {"config": "paths-ignore:\n  - a"})


if __name__ == "__main__":
    unittest.main()
