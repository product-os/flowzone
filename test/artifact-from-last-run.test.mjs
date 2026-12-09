// npm_finalize and npm_docs_finalize promote the artifact built in an earlier run. On a
// merged PR they look up the newest successful run of this workflow for the PR's head
// commit, from this repository, and download its artifacts with a read-only token. A
// fork's run must never be picked: its artifact was not built in a trusted run.
import { describe, it } from "node:test";
import { expect } from "chai";
import { condition, interpolate } from "./actions.mjs";
import { findStep, runGithubScript, workflow } from "./workflow.mjs";

const SHA = "a".repeat(40);
const OWNER = "product-os";
const REPO = "flowzone";
const WORKFLOW_ID = 7;
const CURRENT_RUN = 1000;

// The contexts of a merged PR's run and a tag push's run, to fill in the steps' `${{ }}`
// expressions
const mergedPr = {
	github: { event: { pull_request: { merged: true, head: { sha: SHA } } } },
};
const tagPush = {
	github: { event_name: "push", event: { head_commit: { id: SHA } } },
	needs: { event_types: { outputs: { fork_merge: "false" } } },
};

const run = (id, fields = {}) => ({
	id,
	head_sha: SHA,
	conclusion: "success",
	html_url: `https://github.com/${OWNER}/${REPO}/actions/runs/${id}`,
	head_repository: { full_name: `${OWNER}/${REPO}` },
	...fields,
});

const artifact = (id, name, expired = false) => ({ id, name, expired });

for (const [jobName, stepId, prefix] of [
	["npm_finalize", "npm_last_run", "npm"],
	["npm_docs_finalize", "docs_last_run", "docs"],
]) {
	const steps = workflow.jobs[jobName].steps;
	const lookup = findStep(jobName, (s) => s.id === stepId);
	const download = findStep(
		jobName,
		(s) =>
			s.uses?.startsWith("actions/download-artifact@") &&
			s.with?.["run-id"] !== undefined,
	);

	// Runs the lookup against an API with `filtered` (runs listed for the commit), `latest`
	// (the newest runs of the workflow) and `artifacts` (by run id). Returns its outputs and
	// failure, and the workflow and commit it listed runs for.
	const find = async (
		{ filtered = [], latest = [], artifacts = {} },
		event = mergedPr,
	) => {
		const outputs = {};
		let failed;
		const listed = [];
		const actions = {
			getWorkflowRun: ({ run_id }) => {
				expect(run_id).to.equal(CURRENT_RUN);
				return Promise.resolve({ data: { workflow_id: WORKFLOW_ID } });
			},
			listWorkflowRuns: (params) => {
				listed.push(params);
				return Promise.resolve({ data: { workflow_runs: latest } });
			},
			listWorkflowRunArtifacts: () => {},
		};
		const github = {
			rest: { actions },
			paginate: (method, params) => {
				if (method === actions.listWorkflowRuns) {
					listed.push(params);
					return Promise.resolve(filtered);
				}
				expect(method).to.equal(actions.listWorkflowRunArtifacts);
				return Promise.resolve(artifacts[params.run_id] ?? []);
			},
		};
		await runGithubScript(lookup, {
			github,
			core: {
				setOutput: (name, value) => {
					outputs[name] = String(value);
				},
				setFailed: (message) => {
					failed = message;
				},
				info: () => {},
			},
			context: { repo: { owner: OWNER, repo: REPO }, runId: CURRENT_RUN },
			env: Object.fromEntries(
				Object.entries(lookup.env).map(([k, v]) => [k, interpolate(v, event)]),
			),
		});
		return { outputs, failed, listed };
	};

	describe(`${jobName}: artifact from last run`, () => {
		it("lists this workflow's runs for the PR's head commit", async () => {
			const { listed } = await find({});
			expect(listed).to.deep.include({
				owner: OWNER,
				repo: REPO,
				workflow_id: WORKFLOW_ID,
				per_page: 100,
				head_sha: SHA,
			});
		});

		it("picks the newest successful run from this repository", async () => {
			const { outputs, failed } = await find({
				filtered: [
					run(10),
					run(30, { conclusion: "failure" }),
					run(40, { head_repository: { full_name: `contributor/${REPO}` } }),
				],
				// The commit filter can miss runs; the newest runs fill the gap
				latest: [run(20), run(50, { head_sha: "b".repeat(40) })],
				artifacts: { 20: [artifact(1, `${prefix}-${SHA}`)] },
			});
			expect(failed).to.equal(undefined);
			expect(outputs).to.deep.equal({ "run-id": "20", "artifact-ids": "1" });
		});

		it("never picks a fork's run", async () => {
			const { outputs, failed } = await find({
				filtered: [
					run(10, { head_repository: { full_name: `contributor/${REPO}` } }),
				],
				artifacts: { 10: [artifact(1, `${prefix}-${SHA}`)] },
			});
			expect(failed).to.match(/No successful run/);
			expect(outputs).to.deep.equal({});
		});

		it("downloads only the unexpired artifacts named for the commit", async () => {
			const { outputs } = await find({
				filtered: [run(10)],
				artifacts: {
					10: [
						artifact(1, `${prefix}-${SHA}`),
						artifact(2, `${prefix}-${SHA}-v22.13.1`),
						artifact(3, `${prefix}-${SHA}-22.x`, true),
						artifact(4, `${prefix}-${"b".repeat(40)}`),
						artifact(5, `${prefix === "npm" ? "docs" : "npm"}-${SHA}`),
					],
				},
			});
			expect(outputs["artifact-ids"]).to.equal("1,2");
		});

		it("skips newer runs that uploaded no matching artifact", async () => {
			// The merged PR's own run for the commit skips the test jobs
			const { outputs, failed } = await find({
				filtered: [run(10), run(20)],
				latest: [run(20)],
				artifacts: {
					10: [artifact(1, `${prefix}-${SHA}`)],
					20: [artifact(2, "release-notes")],
				},
			});
			expect(failed).to.equal(undefined);
			expect(outputs).to.deep.equal({ "run-id": "10", "artifact-ids": "1" });
		});

		it("fails when no run has a matching artifact", async () => {
			const { outputs, failed } = await find({
				filtered: [run(10), run(20)],
				artifacts: { 10: [artifact(1, `${prefix}-${SHA}`, true)] },
			});
			expect(failed).to.match(/No unexpired artifact/);
			expect(outputs).to.deep.equal({});
		});

		it("on a tag push, takes only the artifacts named for the tagged commit", async () => {
			const { outputs, listed } = await find(
				{
					filtered: [run(10)],
					artifacts: {
						10: [
							artifact(1, `${prefix}-${SHA}`),
							artifact(2, `docker-${prefix}-site-amd64`),
							artifact(3, `${prefix}-${SHA}-extra`),
						],
					},
				},
				tagPush,
			);
			expect(listed.map((p) => p.head_sha)).to.include(SHA);
			expect(outputs["artifact-ids"]).to.equal("1");
		});

		it("downloads what the lookup found where the next step looks", () => {
			expect(download.if).to.equal(lookup.if);
			expect(download.with).to.include({
				"run-id": `\${{ steps.${stepId}.outputs.run-id }}`,
				"artifact-ids": `\${{ steps.${stepId}.outputs.artifact-ids }}`,
				// The next step reads runner.temp/*/<file>
				path: `\${{ runner.temp }}/${prefix}`,
				"merge-multiple": true,
			});
		});

		it("gives the lookup and download only an actions: read app token", () => {
			for (const step of [lookup, download]) {
				expect(step.uses).to.match(/^actions\//);
				const tokenStep = /steps\.(\w+)\.outputs\.token/.exec(
					step.with["github-token"],
				)?.[1];
				const minted = steps.find((s) => s.id === tokenStep);
				expect(minted?.uses, step.name).to.match(
					/^actions\/create-github-app-token@/,
				);
				const permissions = Object.fromEntries(
					Object.entries(minted.with).filter(([k]) =>
						k.startsWith("permission-"),
					),
				);
				expect(permissions, step.name).to.deep.equal({
					"permission-metadata": "read",
					"permission-actions": "read",
				});
			}
		});
	});
}

describe("npm_docs_finalize: actions token", () => {
	const mint = findStep(
		"npm_docs_finalize",
		(s) => s.id === "gh_app_token_actions",
	);
	const withApp = { inputs: { app_id: "123" } };

	it("is minted only where the cross-run lookup runs", () => {
		expect(condition(mint.if, { ...withApp, ...mergedPr })).to.equal(true);
		expect(condition(mint.if, { ...withApp, ...tagPush })).to.equal(true);
		const forkMerge = {
			...withApp,
			github: { event_name: "push" },
			needs: { event_types: { outputs: { fork_merge: "true" } } },
		};
		expect(condition(mint.if, forkMerge)).to.equal(false);
		expect(condition(mint.if, mergedPr)).to.equal(false);
	});

	it("does not fail the job when the app lacks the Actions permission", () => {
		expect(mint["continue-on-error"]).to.equal(true);
	});
});
