// Flowzone's plugins: composite actions in .github/actions/<plugin>, each with the npm tools it
// runs pinned in its own package-lock.json. Jobs check out Flowzone at the commit of the
// running workflow into .flowzone, sparse, with only the plugins they use, with the job's own
// token and no credential kept, and hide that checkout from the caller's git.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { expect } from "chai";
import { parse } from "yaml";
import { condition, interpolate, runBashStep, stubCommands } from "./actions.mjs";
import {
	FLOWZONE_PATH,
	findStep,
	isFlowzoneCheckout,
	pluginStep,
	runGithubScript,
	workflow,
} from "./workflow.mjs";

const repoFile = (path) => new URL(`../${path}`, import.meta.url);
const readJson = (path) => JSON.parse(readFileSync(repoFile(path), "utf8"));

// Each plugin, and the npm packages it pins
const plugins = {
	semver: ["semver"],
	versionist: ["balena-versionist", "versionist"],
	"check-engine": ["check-engine"],
	flowzonify: ["flowzonify"],
	cloudformation: ["yaml"],
};

// How each plugin's install step makes its packages available: on PATH, and as a
// `node-modules` step output (for NODE_PATH, or the plugin's own require())
const exposes = {
	semver: { onPath: true },
	versionist: { onPath: true, nodeModules: true },
	"check-engine": { onPath: true },
	flowzonify: { onPath: true },
	cloudformation: { nodeModules: true },
};

// Each job that uses a plugin, and the plugins it uses
const jobs = {
	versioned_source: ["semver", "versionist"],
	check_config: ["flowzonify"],
	is_npm: ["check-engine"],
	is_cloudformation: ["cloudformation"],
};

const pluginDir = (plugin) => `.github/actions/${plugin}`;
const steps = (jobName) => workflow.jobs[jobName].steps;
const isCallerCheckout = (s) =>
	s.uses?.startsWith("actions/checkout@") && !isFlowzoneCheckout(s);
const isExclude = (s) => s.name === "Exclude Flowzone plugins from the caller's git";
// The pinned version of an action, as the workflow uses it
const workflowPin = (action) =>
	Object.values(workflow.jobs)
		.flatMap((job) => job.steps ?? [])
		.find((s) => s.uses?.startsWith(`${action}@`)).uses;

// Runs a `run:` step of a plugin's action.yml as the runner would: in a copy of the plugin's
// folder (its `working-directory`, github.action_path), with `path` directories first on PATH.
// Returns the exit status, output, the GITHUB_PATH and GITHUB_OUTPUT files, and the folder.
const runActionStep = (plugin, step, { path = [], env = {}, keep } = {}) => {
	expect(step.shell).to.equal("bash");
	expect(step["working-directory"]).to.equal("${{ github.action_path }}");
	expect(step.run).not.to.include("${{");
	const dir = mkdtempSync(join(tmpdir(), "flowzone-plugin-"));
	try {
		const actionPath = join(dir, "workspace", FLOWZONE_PATH, pluginDir(plugin));
		mkdirSync(actionPath, { recursive: true });
		for (const name of ["package.json", "package-lock.json"]) {
			cpSync(fileURLToPath(repoFile(`${pluginDir(plugin)}/${name}`)), join(actionPath, name));
		}
		const files = { GITHUB_PATH: join(dir, "path"), GITHUB_OUTPUT: join(dir, "output") };
		for (const file of Object.values(files)) {
			writeFileSync(file, "");
		}
		const script = join(dir, "step.sh");
		writeFileSync(script, step.run);
		// The runner's command line for `shell: bash`
		const result = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", script], {
			cwd: actionPath,
			encoding: "utf8",
			env: {
				...process.env,
				RUNNER_OS: "Linux",
				...env,
				...files,
				PATH: [...path, process.env.PATH].join(delimiter),
			},
		});
		return {
			status: result.status,
			output: result.stdout + result.stderr,
			path: readFileSync(files.GITHUB_PATH, "utf8"),
			outputs: Object.fromEntries(
				readFileSync(files.GITHUB_OUTPUT, "utf8")
					.split("\n")
					.filter(Boolean)
					.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
			),
			actionPath: realpathSync(actionPath),
			...(keep ? keep(actionPath) : {}),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

// A stub npm that logs its working directory and arguments, and makes node_modules on `ci`
const stubNpm = (log, extra = "") =>
	stubCommands({
		npm: `echo "$(pwd -P) $*" >>"${log}"
[ "$1" != ci ] || { mkdir -p node_modules/.bin; ${extra} }`,
	});

for (const [plugin, packages] of Object.entries(plugins)) {
	describe(`the ${plugin} plugin`, () => {
		const pkg = readJson(`${pluginDir(plugin)}/package.json`);
		const lock = readJson(`${pluginDir(plugin)}/package-lock.json`);
		const action = parse(readFileSync(repoFile(`${pluginDir(plugin)}/action.yml`), "utf8"));
		const install = action.runs.steps.find((s) => /\bnpm ci\b/.test(s.run ?? ""));

		it("pins exactly the packages it runs, at exact versions, and nothing else", () => {
			expect(pkg.private).to.equal(true);
			expect(Object.keys(pkg)).to.not.include.members([
				"devDependencies",
				"optionalDependencies",
				"peerDependencies",
				"bundleDependencies",
				"scripts",
				"workspaces",
			]);
			expect(Object.keys(pkg.dependencies).sort()).to.deep.equal([...packages].sort());
			for (const version of Object.values(pkg.dependencies)) {
				expect(version).to.match(/^\d+\.\d+\.\d+$/);
			}
		});

		it("matches its lockfile", () => {
			expect(lock.lockfileVersion).to.equal(3);
			expect(lock.name).to.equal(pkg.name);
			expect(lock.packages[""].dependencies).to.deep.equal(pkg.dependencies);
		});

		it("locks every package to an npm registry tarball and its SHA-512", () => {
			const locked = Object.entries(lock.packages).filter(([path]) => path !== "");
			expect(locked).to.not.be.empty;
			for (const [path, entry] of locked) {
				expect(path, path).to.match(/^node_modules\//);
				expect(entry.resolved, path).to.match(/^https:\/\/registry\.npmjs\.org\//);
				expect(entry.integrity, path).to.match(/^sha512-/);
				expect(entry.link, path).to.equal(undefined);
			}
		});

		it("is a composite action with no input that could carry a secret", () => {
			expect(action.runs.using).to.equal("composite");
			expect(action.inputs).to.equal(undefined);
			expect(JSON.stringify(action)).not.to.match(/secrets\.|_TOKEN|token/i);
		});

		it("pins every action it uses as the workflow does", () => {
			for (const step of action.runs.steps.filter((s) => s.uses)) {
				const [name] = step.uses.split("@");
				expect(step.uses).to.match(/^[\w-]+\/[\w-]+@[0-9a-f]{40}$/);
				expect(step.uses).to.equal(workflowPin(name));
			}
		});

		it("installs its own lockfile with npm ci, without install scripts or workspaces, from its own folder", () => {
			expect(install["working-directory"]).to.equal("${{ github.action_path }}");
			expect(install.run).to.match(
				/^\s*npm ci --ignore-scripts --no-workspaces\b/m,
			);
			for (const step of action.runs.steps) {
				expect(step.run ?? "", step.name).not.to.match(
					/npm (install|i|exec|pack|update)\b|npx\b|npm root -g/,
				);
			}
		});

		it("never caches node_modules", () => {
			for (const step of action.runs.steps.filter((s) => s.uses?.startsWith("actions/cache@"))) {
				expect(step.with.path).not.to.include("node_modules");
			}
		});

		it("runs npm ci in its own folder and puts its tools on PATH", () => {
			const dir = mkdtempSync(join(tmpdir(), "flowzone-npm-log-"));
			try {
				const log = join(dir, "npm.log");
				const yargs = "node_modules/yargs/package.json";
				const run = runActionStep(plugin, install, {
					// check-engine patches yargs once it is installed
					path: [
						stubNpm(
							log,
							`mkdir -p node_modules/yargs; echo '{"type": "module"}' >${yargs};`,
						),
					],
					keep: (actionPath) => ({
						yargs: existsSync(join(actionPath, yargs))
							? JSON.parse(readFileSync(join(actionPath, yargs), "utf8"))
							: undefined,
					}),
				});
				expect(run.status, run.output).to.equal(0);
				const calls = readFileSync(log, "utf8").trim().split("\n");
				expect(calls[0]).to.equal(
					`${run.actionPath} ci --ignore-scripts --no-workspaces --no-audit --no-fund`,
				);
				for (const call of calls) {
					expect(call.startsWith(`${run.actionPath} `), call).to.equal(true);
				}
				const { onPath, nodeModules } = exposes[plugin];
				expect(run.path.trim()).to.equal(
					onPath ? join(run.actionPath, "node_modules", ".bin") : "",
				);
				expect(run.outputs["node-modules"]).to.equal(
					nodeModules ? join(run.actionPath, "node_modules") : undefined,
				);
				if (plugin === "check-engine") {
					expect(run.yargs).to.deep.equal({ type: "commonjs" });
				}
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});
}

describe("the versionist plugin's npm cache", () => {
	const action = parse(readFileSync(repoFile(`${pluginDir("versionist")}/action.yml`), "utf8"));
	const [locate, cache, install] = action.runs.steps;

	it("is restored before the install, from npm's content-addressed cache only", () => {
		expect(cache.uses).to.match(/^actions\/cache@/);
		expect(cache.with.path).to.equal("${{ steps.npm_cache.outputs.path }}");
		expect(cache.with.key).to.equal("${{ steps.npm_cache.outputs.key }}");
		// A key from another lockfile could only bring back packages this one does not use
		expect(cache.with["restore-keys"]).to.equal(undefined);
		expect(install.run).to.match(/npm ci\b/);
	});

	it("is keyed on the plugin's lockfile", () => {
		const run = runActionStep("versionist", locate);
		expect(run.status, run.output).to.equal(0);
		const hash = createHash("sha256")
			.update(readFileSync(repoFile(`${pluginDir("versionist")}/package-lock.json`)))
			.digest("hex");
		expect(run.outputs.key).to.equal(`flowzone-versionist-npm-Linux-${hash}`);
		expect(run.outputs.path).to.match(/\/_cacache$/);
		expect(run.outputs.path).not.to.include("node_modules");
	});
});

for (const [jobName, used] of Object.entries(jobs)) {
	describe(`${jobName} (${used.join(", ")} plugin)`, () => {
		const checkouts = steps(jobName).filter(isFlowzoneCheckout);
		const [checkout] = checkouts;
		const exclude = steps(jobName).find(isExclude);
		const pluginSteps = used.map((plugin) => pluginStep(jobName, plugin));

		it("checks out Flowzone once, at the running workflow's own commit", () => {
			expect(checkouts).to.have.lengthOf(1);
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

		it("checks out only the plugins it uses, with the job's own token, keeping no credential", () => {
			expect(checkout.with.token).to.equal("${{ github.token }}");
			expect(checkout.with["persist-credentials"]).to.equal(false);
			expect(checkout.with.path).to.equal(FLOWZONE_PATH);
			// Patterns, so not every file at the root of Flowzone and of .github too
			expect(checkout.with["sparse-checkout-cone-mode"]).to.equal(false);
			expect(checkout.with["sparse-checkout"].trim().split("\n")).to.deep.equal(
				used.map((plugin) => `/${pluginDir(plugin)}/`),
			);
			expect(JSON.stringify(checkout)).not.to.include("secrets.");
		});

		it("fetches only the commit being run, with no tags and no partial-clone override", () => {
			expect(checkout.with["fetch-depth"]).to.equal(1);
			expect(checkout.with["fetch-tags"]).to.equal(undefined);
			// Left unset, so actions/checkout fetches the sparse checkout with --filter=blob:none
			expect(checkout.with.filter).to.equal(undefined);
		});

		it("checks out Flowzone after every checkout of the caller's, which would delete it", () => {
			const lastCallerCheckout = steps(jobName).findLastIndex(isCallerCheckout);
			expect(lastCallerCheckout).to.not.equal(-1);
			expect(steps(jobName).indexOf(checkout)).to.be.greaterThan(lastCallerCheckout);
		});

		it("hides the checkout from the caller's git right after checking it out", () => {
			expect(steps(jobName).indexOf(exclude)).to.equal(steps(jobName).indexOf(checkout) + 1);
		});

		it("runs each plugin it uses from that checkout, with nothing passed in", () => {
			for (const step of pluginSteps) {
				expect(step.with).to.equal(undefined);
				expect(step.env).to.equal(undefined);
				expect(steps(jobName).indexOf(step)).to.be.greaterThan(steps(jobName).indexOf(exclude));
			}
			const all = steps(jobName).filter((s) => s.uses?.startsWith(`./${FLOWZONE_PATH}/`));
			expect(all).to.deep.equal(pluginSteps);
		});

		it("sets up Node.js before the plugins, so npm ci runs on a known npm", () => {
			const setupNode = steps(jobName).findIndex((s) => s.uses?.startsWith("actions/setup-node@"));
			expect(setupNode).to.not.equal(-1);
			expect(setupNode).to.be.lessThan(steps(jobName).indexOf(pluginSteps[0]));
		});

		it("treats the checkout as the plugin steps do, if they may fail", () => {
			for (const step of [checkout, exclude]) {
				expect(step["continue-on-error"]).to.equal(pluginSteps[0]["continue-on-error"]);
			}
		});

		it("runs each plugin before any step reads its outputs", () => {
			for (const step of pluginSteps.filter((s) => s.id)) {
				const first = steps(jobName).findIndex((s) =>
					JSON.stringify(s).includes(`steps.${step.id}.outputs`),
				);
				if (first !== -1) {
					expect(first).to.be.greaterThan(steps(jobName).indexOf(step));
				}
			}
		});

		it("does not install or run packages from the registry", () => {
			for (const step of steps(jobName)) {
				expect(step.run ?? "", step.name).not.to.match(
					/npm (install|i|exec|pack|update)\b|npx\b|npm root -g/,
				);
			}
		});
	});
}

describe("excluding the Flowzone checkout from the caller's git", () => {
	// The same step in every job that uses a plugin: run the first job's
	const [excludeJob] = Object.keys(jobs);
	const exclude = steps(excludeJob).find(isExclude);
	// Whether the job may fail at that step is the job's own
	const withoutContinueOnError = ({ "continue-on-error": _, ...step }) => step;

	it("is the same step in every job", () => {
		for (const jobName of Object.keys(jobs)) {
			expect(withoutContinueOnError(steps(jobName).find(isExclude))).to.deep.equal(
				withoutContinueOnError(exclude),
			);
		}
	});

	// A caller's repository at `workspace`, with Flowzone checked out in it and a plugin's
	// node_modules installed, as actions/checkout and the plugin leave them
	const withWorkspace = (test, { flowzone = true } = {}) => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "flowzone-exclude-")));
		try {
			const git = (cwd, ...args) =>
				execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
			const workspace = join(dir, "workspace");
			mkdirSync(workspace);
			git(workspace, "init", "-q");
			writeFileSync(join(workspace, "CHANGELOG.md"), "# Changelog\n");
			if (flowzone) {
				const plugin = join(workspace, FLOWZONE_PATH, pluginDir("example"));
				mkdirSync(join(plugin, "node_modules", "example-package"), { recursive: true });
				git(join(workspace, FLOWZONE_PATH), "init", "-q");
				writeFileSync(join(plugin, "action.yml"), "name: example\n");
				writeFileSync(join(plugin, "node_modules", "example-package", "index.js"), "\n");
			}
			const run = (cwd = workspace) =>
				runBashStep(excludeJob, exclude, { env: { GITHUB_WORKSPACE: cwd } });
			return test({ dir, workspace, git, run });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};

	it("keeps .flowzone out of git status and git add -A, once, however often it runs", () => {
		withWorkspace(({ workspace, git, run }) => {
			for (let i = 0; i < 2; i++) {
				const result = run();
				expect(result.status, result.stderr).to.equal(0);
			}
			expect(readFileSync(join(workspace, ".git", "info", "exclude"), "utf8")).to.match(
				/(^|\n)\/\.flowzone\/\n$/,
			);
			expect(
				readFileSync(join(workspace, ".git", "info", "exclude"), "utf8").match(
					/^\/\.flowzone\/$/gm,
				),
			).to.have.lengthOf(1);
			expect(git(workspace, "status", "--porcelain", "--untracked-files=all")).to.equal(
				"?? CHANGELOG.md\n",
			);
			git(workspace, "add", "-A");
			expect(git(workspace, "diff", "--cached", "--name-only")).to.equal("CHANGELOG.md\n");
			// The caller's tree is unchanged: no .gitignore was written
			expect(existsSync(join(workspace, ".gitignore"))).to.equal(false);
		});
	});

	it("creates .git/info if the caller's checkout has none", () => {
		withWorkspace(({ workspace, run }) => {
			rmSync(join(workspace, ".git", "info"), { recursive: true, force: true });
			const result = run();
			expect(result.status, result.stderr).to.equal(0);
			expect(readFileSync(join(workspace, ".git", "info", "exclude"), "utf8")).to.equal(
				"/.flowzone/\n",
			);
		});
	});

	it("fails, naming the clash, if the caller's repository tracks .flowzone", () => {
		withWorkspace(({ workspace, git, run }) => {
			// As if the caller had committed .flowzone/own.txt, which the checkout replaced
			const blob = execFileSync("git", ["-C", workspace, "hash-object", "-w", "--stdin"], {
				input: "the caller's own file\n",
				encoding: "utf8",
			}).trim();
			git(workspace, "update-index", "--add", "--cacheinfo", `100644,${blob},.flowzone/own.txt`);
			const result = run();
			expect(result.status).to.not.equal(0);
			expect(result.stdout).to.include("This repository tracks .flowzone");
		});
	});

	it("does not fail when the caller's .gitignore un-ignores .flowzone", () => {
		withWorkspace(({ workspace, git, run }) => {
			writeFileSync(join(workspace, ".gitignore"), "*\n!*/\n!.gitignore\n!CHANGELOG.md\n");
			const result = run();
			expect(result.status, result.stderr).to.equal(0);
			expect(result.stdout).to.include("un-ignores .flowzone");
			// The negation wins over .git/info/exclude
			expect(git(workspace, "status", "--porcelain")).to.include(".flowzone/");
		});
	});

	it("fails if the workspace is not the root of the caller's repository", () => {
		withWorkspace(({ dir, workspace, run }) => {
			const notARepo = join(dir, "not-a-repo");
			mkdirSync(notARepo);
			expect(run(notARepo).status).to.not.equal(0);
			const subdirectory = join(workspace, "sub");
			mkdirSync(subdirectory);
			expect(run(subdirectory).status).to.not.equal(0);
		});
	});
});

describe("versioned_source's Run balena-versionist", () => {
	const step = findStep("versioned_source", (s) => s.id === "versionist");

	it("loads balena-versionist from the versionist plugin, not the caller's checkout", async () => {
		expect(step.env.NODE_MODULES).to.equal(
			"${{ steps.versionist_plugin.outputs.node-modules }}",
		);
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "flowzone-versionist-")));
		try {
			// A stand-in for the plugin's install, and a decoy committed to the caller's checkout
			const fake = (root, version) => {
				const pkg = join(root, "node_modules", "balena-versionist");
				mkdirSync(pkg, { recursive: true });
				writeFileSync(
					join(pkg, "index.js"),
					`exports.runBalenaVersionist = async () => "${version}";\n`,
				);
			};
			const plugin = join(dir, "plugin");
			const workspace = join(dir, "workspace");
			fake(plugin, "1.2.3");
			fake(workspace, "6.6.6");
			const outputs = {};
			const core = {
				setSecret: () => {},
				setFailed: (message) => {
					throw new Error(message);
				},
				setOutput: (name, value) => {
					outputs[name] = value;
				},
			};
			const version = await runGithubScript(step, {
				core,
				cwd: workspace,
				env: {
					NODE_MODULES: join(plugin, "node_modules"),
					GITHUB_WORKSPACE: workspace,
					GITHUB_TOKEN: "token",
					GITHUB_SERVER_URL: "https://github.com",
					GITHUB_REPOSITORY_OWNER: "owner",
				},
			});
			expect(version).to.equal("1.2.3");
			expect(outputs).to.deep.equal({ semver: "1.2.3", tag: "v1.2.3" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("versioned_source with versioning disabled", () => {
	const job = "versioned_source";
	const semver = pluginStep(job, "semver");
	const versionist = pluginStep(job, "versionist");
	const context = (disable) => ({ inputs: { disable_versioning: disable } });

	it("still installs semver, which git_describe runs", () => {
		expect(condition(semver.if, context(true))).to.equal(true);
		const describe = findStep(job, (s) => s.id === "git_describe");
		expect(describe.if).to.equal(undefined);
		expect(describe.run).to.match(/\bsemver -c -l\b/);
		expect(steps(job).indexOf(semver)).to.be.lessThan(steps(job).indexOf(describe));
	});

	it("does not install versionist, nor run a step that reads it", () => {
		expect(condition(versionist.if, context(true))).to.equal(false);
		expect(condition(versionist.if, context(false))).to.equal(true);
		const readers = steps(job).filter((s) =>
			JSON.stringify(s).includes("steps.versionist_plugin.outputs"),
		);
		expect(readers).to.not.be.empty;
		for (const step of readers) {
			expect(condition(step.if, context(true)), step.name).to.equal(false);
		}
	});
});

describe("versioned_source's Create blobs and tree objects", () => {
	const step = findStep("versioned_source", (s) => s.id === "create_tree");
	const gitEnv = {
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME: "t",
		GIT_AUTHOR_EMAIL: "t@example.com",
		GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@example.com",
	};

	// The tree paths the step sends, with Flowzone checked out at .flowzone as a repository
	// (actions/checkout with git) or as plain files (its REST API fallback), and a plugin's
	// node_modules installed in it. Either ignored, as the exclude step leaves it, or
	// un-ignored by a caller whose .gitignore re-includes every directory.
	const sentPaths = async ({ nested, ignored }) => {
		const repo = realpathSync(mkdtempSync(join(tmpdir(), "flowzone-tree-")));
		try {
			const git = (cwd, ...args) =>
				execFileSync("git", args, { cwd, env: { ...process.env, ...gitEnv } }).toString();
			git(repo, "init", "-q");
			if (!ignored) {
				writeFileSync(join(repo, ".gitignore"), "*\n!*/\n!.*\n!CHANGELOG.md\n");
			}
			writeFileSync(join(repo, "CHANGELOG.md"), "# Changelog\n");
			git(repo, "add", "-A");
			git(repo, "commit", "-qm", "base");
			const parentSha = git(repo, "rev-parse", "HEAD").trim();
			if (ignored) {
				writeFileSync(join(repo, ".git", "info", "exclude"), "/.flowzone/\n");
			}

			const flowzone = join(repo, FLOWZONE_PATH);
			const plugin = join(flowzone, pluginDir("versionist"));
			mkdirSync(join(plugin, "node_modules", "semver"), { recursive: true });
			writeFileSync(join(plugin, "action.yml"), "name: versionist\n");
			writeFileSync(join(plugin, ".npmrc"), "\n");
			if (nested) {
				git(flowzone, "init", "-q");
				git(flowzone, "add", "-A");
				git(flowzone, "commit", "-qm", "flowzone");
			}
			writeFileSync(join(plugin, "node_modules", "semver", "index.js"), "\n");
			// What versionist changes
			writeFileSync(join(repo, "CHANGELOG.md"), "# Changelog\n\n## 1.0.1\n");

			let sent;
			const github = {
				rest: {
					git: {
						createBlob: async () => ({ data: { sha: "b".repeat(40) } }),
						createTree: async ({ tree }) => {
							sent = tree.map((e) => e.path);
							return { data: { sha: "mock" } };
						},
					},
				},
			};
			await runGithubScript(step, {
				github,
				core: { info: () => {}, setOutput: () => {}, warning: () => {} },
				context: { repo: { owner: "o", repo: "r" } },
				env: { ...gitEnv, PARENT_COMMIT_SHA: parentSha },
				cwd: repo,
			});
			return sent;
		} finally {
			rmSync(repo, { recursive: true, force: true });
		}
	};

	for (const nested of [true, false]) {
		const as = nested ? "a repository" : "plain files";
		it(`leaves out Flowzone's checkout, as ${as}, ignored as the exclude step leaves it`, async () => {
			expect(await sentPaths({ nested, ignored: true })).to.deep.equal(["CHANGELOG.md"]);
		});

		it(`leaves out Flowzone's checkout, as ${as}, that the caller's .gitignore un-ignores`, async () => {
			expect(await sentPaths({ nested, ignored: false })).to.deep.equal(["CHANGELOG.md"]);
		});
	}
});
