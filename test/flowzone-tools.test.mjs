// Jobs that run npm tools install them from Flowzone's own tools/package-lock.json, read from
// a checkout of Flowzone at the commit of the running workflow, with the job's own token and
// no credential kept. The checkout is removed from the caller's workspace once the tools are
// installed, under RUNNER_TEMP.
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import { expect } from "chai";
import { parse } from "yaml";
import { interpolate, stubCommands } from "./actions.mjs";
import { isToolsCheckout, workflow } from "./workflow.mjs";

const repoFile = (path) => new URL(`../${path}`, import.meta.url);
const action = parse(readFileSync(repoFile(".github/actions/npm-tools/action.yml"), "utf8"));
const toolsPackage = JSON.parse(readFileSync(repoFile("tools/package.json"), "utf8"));
const toolsLock = JSON.parse(readFileSync(repoFile("tools/package-lock.json"), "utf8"));

const CHECKOUT_PATH = ".flowzone-tools";
const ACTION = `./${CHECKOUT_PATH}/.github/actions/npm-tools`;

// Each job that runs a tool, and the tools its steps run
const jobs = {
	versioned_source: ["semver", "versionist", "balena-versionist"],
	check_config: ["flowzonify"],
	is_npm: ["check-engine"],
	is_cloudformation: ["yaml"],
};

const steps = (jobName) => workflow.jobs[jobName].steps;
const isCallerCheckout = (s) =>
	s.uses?.startsWith("actions/checkout@") && !isToolsCheckout(s);

describe("tools/package.json", () => {
	it("is private, with exact versions and no other kind of dependency", () => {
		expect(toolsPackage.private).to.equal(true);
		expect(Object.keys(toolsPackage)).to.not.include.members([
			"devDependencies",
			"optionalDependencies",
			"peerDependencies",
			"scripts",
		]);
		for (const version of Object.values(toolsPackage.dependencies)) {
			expect(version).to.match(/^\d+\.\d+\.\d+$/);
		}
	});

	it("lists every tool a job runs", () => {
		expect(Object.keys(toolsPackage.dependencies)).to.include.members(
			Object.values(jobs).flat(),
		);
	});

	it("matches its lockfile", () => {
		expect(toolsLock.lockfileVersion).to.equal(3);
		expect(toolsLock.packages[""].dependencies).to.deep.equal(toolsPackage.dependencies);
	});

	it("locks every package to an npm registry tarball and its SHA-512", () => {
		const packages = Object.entries(toolsLock.packages).filter(([path]) => path !== "");
		expect(packages).to.not.be.empty;
		for (const [path, pkg] of packages) {
			expect(pkg.resolved, path).to.match(/^https:\/\/registry\.npmjs\.org\//);
			expect(pkg.integrity, path).to.match(/^sha512-/);
			expect(pkg.link, path).to.equal(undefined);
		}
	});
});

describe("the npm-tools action", () => {
	const [install] = action.runs.steps;

	it("is a composite action of one step, with no input that could carry a secret", () => {
		expect(action.runs.using).to.equal("composite");
		expect(action.runs.steps).to.have.lengthOf(1);
		expect(action.inputs).to.equal(undefined);
		expect(JSON.stringify(action)).not.to.match(/secrets\.|_TOKEN|token/i);
	});

	it("installs with npm ci, without install scripts", () => {
		expect(install.run).to.match(/^\s*npm ci --ignore-scripts\b/m);
		expect(install.run).not.to.match(/npm (install|i|exec)\b|npx/);
	});

	// Runs the step as the runner would, with the action in a Flowzone checkout at
	// `checkoutPath` of a workspace, and a stub npm that logs its arguments
	const runInstall = (checkoutPath) => {
		const dir = mkdtempSync(join(tmpdir(), "flowzone-npm-tools-"));
		try {
			const workspace = join(dir, "workspace");
			const root = join(workspace, checkoutPath);
			const actionPath = join(root, ".github", "actions", "npm-tools");
			const runnerTemp = join(dir, "runner-temp");
			for (const d of [actionPath, join(root, "tools"), runnerTemp]) {
				mkdirSync(d, { recursive: true });
			}
			writeFileSync(join(workspace, "caller.txt"), "the caller's checkout\n");
			for (const name of ["package.json", "package-lock.json"]) {
				writeFileSync(join(root, "tools", name), readFileSync(repoFile(`tools/${name}`)));
			}
			const files = {
				GITHUB_PATH: join(dir, "path"),
				GITHUB_OUTPUT: join(dir, "output"),
			};
			for (const file of Object.values(files)) {
				writeFileSync(file, "");
			}
			const log = join(dir, "npm.log");
			const npm = stubCommands({
				npm: `echo "$PWD $*" >>"${log}"; [ "$1" != ci ] || mkdir -p node_modules/.bin`,
			});
			const script = join(dir, "step.sh");
			writeFileSync(script, install.run);
			const result = spawnSync("bash", ["-e", script], {
				cwd: actionPath,
				encoding: "utf8",
				env: {
					...process.env,
					...files,
					GITHUB_WORKSPACE: workspace,
					RUNNER_TEMP: runnerTemp,
					PATH: [npm, process.env.PATH].join(delimiter),
				},
			});
			const tools = join(runnerTemp, "flowzone-tools");
			return {
				status: result.status,
				stdout: result.stdout,
				npm: existsSync(log) ? readFileSync(log, "utf8") : "",
				path: readFileSync(files.GITHUB_PATH, "utf8"),
				output: readFileSync(files.GITHUB_OUTPUT, "utf8"),
				tools,
				checkoutLeft: existsSync(root),
				callerLeft: existsSync(join(workspace, "caller.txt")),
				lockCopied:
					existsSync(join(tools, "package-lock.json")) &&
					readFileSync(join(tools, "package-lock.json"), "utf8") ===
						readFileSync(repoFile("tools/package-lock.json"), "utf8"),
			};
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};

	it("installs the lockfile under RUNNER_TEMP and removes the checkout from the workspace", () => {
		const run = runInstall(CHECKOUT_PATH);
		expect(run.status, run.stdout).to.equal(0);
		expect(run.npm).to.include(`${run.tools} ci --ignore-scripts`);
		expect(run.lockCopied).to.equal(true);
		expect(run.checkoutLeft).to.equal(false);
		expect(run.callerLeft).to.equal(true);
		expect(run.path.trim()).to.equal(join(run.tools, "node_modules", ".bin"));
		expect(run.output.trim()).to.equal(`node-modules=${join(run.tools, "node_modules")}`);
	});

	it("refuses to remove a checkout that is the workspace itself", () => {
		const run = runInstall("");
		expect(run.status).to.not.equal(0);
		expect(run.npm).to.equal("");
		expect(run.callerLeft).to.equal(true);
	});
});

for (const [jobName, tools] of Object.entries(jobs)) {
	describe(`${jobName} (${tools.join(", ")})`, () => {
		const checkout = steps(jobName).find(isToolsCheckout);
		const install = steps(jobName).find((s) => s.id === "npm_tools");

		it("checks out Flowzone at the running workflow's own commit", () => {
			expect(checkout.uses).to.match(/^actions\/checkout@[0-9a-f]{40}$/);
			// The same pinned actions/checkout as the caller's checkout
			expect(checkout.uses).to.equal(steps(jobName).find(isCallerCheckout).uses);
			const context = {
				job: { workflow_repository: "product-os/flowzone", workflow_sha: "f".repeat(40) },
				github: { repository: "caller/repo", sha: "c".repeat(40), token: "t" },
			};
			expect(interpolate(checkout.with.repository, context)).to.equal("product-os/flowzone");
			expect(interpolate(checkout.with.ref, context)).to.equal("f".repeat(40));
		});

		it("fails the checkout, rather than fall back to the caller's repository, if job.workflow_* are empty", () => {
			const context = { job: {}, github: { repository: "caller/repo", sha: "c".repeat(40) } };
			// Not owner/repo, which actions/checkout rejects
			expect(interpolate(checkout.with.repository, context)).to.equal(
				"job.workflow_repository-is-empty",
			);
			// Not a commit, branch or tag of Flowzone
			expect(interpolate(checkout.with.ref, context)).to.equal("job.workflow_sha-is-empty");
		});

		it("checks out only the tools and actions, with the job's own token, keeping no credential", () => {
			expect(checkout.with.token).to.equal("${{ github.token }}");
			expect(checkout.with["persist-credentials"]).to.equal(false);
			expect(checkout.with.path).to.equal(CHECKOUT_PATH);
			expect(checkout.with["sparse-checkout"].trim().split("\n")).to.deep.equal([
				"tools",
				".github/actions",
			]);
			expect(JSON.stringify(checkout)).not.to.include("secrets.");
		});

		it("installs the tools with Flowzone's own action from that checkout, with nothing passed in", () => {
			expect(install.uses).to.equal(ACTION);
			expect(install.with).to.equal(undefined);
			expect(install.env).to.equal(undefined);
			expect(steps(jobName).indexOf(install)).to.equal(steps(jobName).indexOf(checkout) + 1);
		});

		it("checks out Flowzone after the caller's checkout, which would delete it", () => {
			expect(steps(jobName).indexOf(checkout)).to.be.greaterThan(
				steps(jobName).findIndex(isCallerCheckout),
			);
		});

		it("installs the tools before any step uses them", () => {
			const first = steps(jobName).findIndex((s) =>
				JSON.stringify(s).includes("steps.npm_tools.outputs"),
			);
			if (first !== -1) {
				expect(first).to.be.greaterThan(steps(jobName).indexOf(install));
			}
		});

		it("does not install or run packages from the registry", () => {
			for (const step of steps(jobName)) {
				expect(step.run ?? "", step.name).not.to.match(
					/npm (install|i|exec|pack)\b|npx\b|npm root -g/,
				);
			}
		});
	});
}
