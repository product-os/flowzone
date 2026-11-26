// Helpers that do what the runner does with the generated workflow's expressions and bash
// steps: evaluate `if:`s and `${{ }}` placeholders with GitHub's own evaluator
// (@actions/expressions), and run a `run:` script with its placeholders filled in.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { data, Evaluator, Lexer, Parser } from "@actions/expressions";
import { truthy } from "@actions/expressions/result";
import { workflow } from "./workflow.mjs";

// Status functions, as for a step whose job and earlier steps all succeeded
const statusFunctions = new Map(
	Object.entries({
		success: true,
		always: true,
		failure: false,
		cancelled: false,
	}).map(([name, value]) => [
		name,
		{ name, minArgs: 0, maxArgs: 0, call: () => new data.BooleanData(value) },
	]),
);

const contexts = [
	"github",
	"inputs",
	"needs",
	"steps",
	"secrets",
	"env",
	"vars",
	"matrix",
	"runner",
	"job",
	"strategy",
];

const evaluate = (expression, context) => {
	const ctx = Object.fromEntries(contexts.map((name) => [name, {}]));
	Object.assign(ctx, context);
	const ast = new Parser(new Lexer(expression).lex().tokens, Object.keys(ctx), [
		...statusFunctions.values(),
	]).parse();
	// A JSON round trip drops undefined values, so they read as null, as missing ones do
	return new Evaluator(
		ast,
		JSON.parse(JSON.stringify(ctx), data.reviver),
		statusFunctions,
	).evaluate();
};

// Whether an `if:` passes. Like the runner, accepts it with or without `${{ }}`, and
// treats a missing one as `success()`.
export const condition = (expression, context = {}) =>
	truthy(
		evaluate(
			String(expression ?? "success()")
				.trim()
				.replace(/^\$\{\{([\s\S]*)\}\}$/, "$1"),
			context,
		),
	);

// A string with `${{ }}` placeholders, filled in as the runner does
export const interpolate = (template, context = {}) =>
	String(template).replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expression) =>
		evaluate(expression, context).coerceString(),
	);

// The command line for a step's `shell:` (the runner's own for `bash`), as argv
const shellArgs = (shell, script) =>
	(shell === "bash" ? "bash --noprofile --norc -eo pipefail {0}" : shell)
		.split(/\s+/)
		.map((arg) => (arg === "{0}" ? script : arg));

// Runs a bash step of job `jobName` like the runner: with the step's `shell:`, else the
// job's default, else the runner's `bash -e {0}`; placeholders filled in from `context`;
// the step's own `env:` (also filled in), then `env` (which overrides it, to stand in for
// what a test can't provide); and `path` directories (e.g. stub commands) first on PATH.
// Returns the exit status, output and the GITHUB_OUTPUT values.
export const runBashStep = (
	jobName,
	step,
	{ context = {}, env = {}, path = [], cwd = process.cwd() } = {},
) => {
	const job = workflow.jobs[jobName];
	if (!job?.steps.includes(step)) {
		throw new Error(`The step is not in job ${jobName}`);
	}
	const shell = step.shell ?? job.defaults?.run?.shell ?? "bash -e {0}";
	const dir = mkdtempSync(join(tmpdir(), "flowzone-step-"));
	try {
		const script = join(dir, "step.sh");
		const files = Object.fromEntries(
			["output", "env", "path", "step_summary", "state"].map((name) => [
				`GITHUB_${name.toUpperCase()}`,
				join(dir, name),
			]),
		);
		writeFileSync(script, interpolate(step.run, context));
		for (const file of Object.values(files)) {
			writeFileSync(file, "");
		}
		const runnerTemp = join(dir, "runner-temp");
		mkdirSync(runnerTemp);
		const stepEnv = Object.fromEntries(
			Object.entries(step.env ?? {}).map(([k, v]) => [k, interpolate(v, context)]),
		);
		const [command, ...args] = shellArgs(shell, script);
		const result = spawnSync(command, args, {
			cwd,
			encoding: "utf8",
			timeout: 60_000,
			env: {
				...process.env,
				RUNNER_TEMP: runnerTemp,
				...stepEnv,
				...env,
				// Never the file commands of a job running these tests
				...files,
				PATH: [...path, process.env.PATH].join(delimiter),
			},
		});
		if (result.error) {
			throw result.error;
		}
		const outputs = {};
		const lines = readFileSync(files.GITHUB_OUTPUT, "utf8").split("\n");
		for (let i = 0; i < lines.length; i++) {
			const heredoc = /^([^=<]+)<<(.+)$/.exec(lines[i]);
			if (heredoc) {
				const end = lines.indexOf(heredoc[2], i + 1);
				if (end === -1) {
					throw new Error(`Unterminated ${lines[i]} in GITHUB_OUTPUT`);
				}
				outputs[heredoc[1]] = lines.slice(i + 1, end).join("\n");
				i = end;
			} else if (lines[i].includes("=")) {
				const at = lines[i].indexOf("=");
				outputs[lines[i].slice(0, at)] = lines[i].slice(at + 1);
			}
		}
		return {
			status: result.status,
			stdout: result.stdout,
			stderr: result.stderr,
			outputs,
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

// A directory of stub commands for runBashStep's `path`: each value is a bash script body
export const stubCommands = (commands) => {
	const dir = mkdtempSync(join(tmpdir(), "flowzone-stubs-"));
	for (const [name, body] of Object.entries(commands)) {
		writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`, {
			mode: 0o755,
		});
	}
	return dir;
};
