// event_types' "Classify push merge" step, which tells fork merges (published by the push
// run) from internal merges (published by their merged-PR run) on a default-branch push.
import { describe, it } from "node:test";
import { expect } from "chai";
import { findStep, runGithubScript } from "./workflow.mjs";

const step = findStep("event_types", (s) => s.id === "push_class");
const REPO = "product-os/flowzone";

// Runs the step for a push whose commit belongs to `prs`, and returns its outputs
const classify = async (prs) => {
	const outputs = {};
	await runGithubScript(step, {
		github: {
			rest: {
				repos: {
					listPullRequestsAssociatedWithCommit: () =>
						Promise.resolve({ data: prs }),
				},
			},
		},
		core: {
			setOutput: (name, value) => {
				outputs[name] = String(value);
			},
			warning: () => {},
		},
		context: {
			repo: { owner: "product-os", repo: "flowzone" },
			sha: "c".repeat(40),
			payload: { repository: { full_name: REPO } },
		},
	});
	return outputs;
};

const mergedPr = (headRepo) => ({
	number: 42,
	merged_at: "2026-12-01T00:00:00Z",
	head: { repo: headRepo },
});

describe("Classify push merge", () => {
	it("classifies a merged PR from this repository as an internal merge", async () => {
		expect(await classify([mergedPr({ full_name: REPO })])).to.deep.equal({
			merged_pr: "42",
		});
	});

	it("classifies a merged PR from a fork as a fork merge", async () => {
		expect(
			await classify([mergedPr({ full_name: "contributor/flowzone" })]),
		).to.deep.equal({ merged_pr: "42", fork_merge: "true" });
	});

	it("classifies a merged PR whose fork was deleted as a fork merge", async () => {
		// GitHub reports head.repo as null once the head repository is deleted
		expect(await classify([mergedPr(null)])).to.deep.equal({
			merged_pr: "42",
			fork_merge: "true",
		});
	});

	it("sets nothing for a direct push", async () => {
		expect(await classify([])).to.deep.equal({});
	});
});
