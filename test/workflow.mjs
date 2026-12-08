// Shared helpers for the unit tests: the generated workflow, and a way to run its
// github-script steps outside GitHub Actions.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parse } from "yaml";

// The generated workflow, with every anchor and merge key expanded
export const workflow = parse(
	readFileSync(
		new URL("../.github/workflows/flowzone.yml", import.meta.url),
		"utf8",
	),
);

export const findStep = (jobName, predicate) => {
	const step = workflow.jobs[jobName]?.steps.find(predicate);
	if (step == null) {
		throw new Error(`No matching step in job ${jobName}`);
	}
	return step;
};

// The checkout of Flowzone's own npm tools (`checkoutFlowzoneTools`), not the caller's
export const isToolsCheckout = (step) =>
	step.uses?.startsWith("actions/checkout@") === true &&
	step.with?.path === ".flowzone-tools";

const AsyncFunction =Object.getPrototypeOf(async () => {}).constructor;

// Runs a github-script step's `script` the way actions/github-script does: as the body of
// an async function with `require`, `github`, `core` and `context` in scope.
export const runGithubScript = async (
	step,
	{ github, core, context, env = {}, cwd = process.cwd() },
) => {
	const savedEnv = process.env;
	const savedCwd = process.cwd();
	try {
		process.env = { ...savedEnv, ...env };
		process.chdir(cwd);
		return await new AsyncFunction(
			"require",
			"github",
			"core",
			"context",
			step.with.script,
		)(createRequire(join(cwd, "index.js")), github, core, context);
	} finally {
		process.env = savedEnv;
		process.chdir(savedCwd);
	}
};
