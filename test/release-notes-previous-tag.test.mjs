// release_notes' "Generate short release note" step compares the PR against the previous
// release: the highest version tag below the current one, by version.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it, mock } from "node:test";
import { expect } from "chai";
import { findStep, runGithubScript } from "./workflow.mjs";

const step = findStep("release_notes", (s) => s.name === "Generate short release note");

const dir = mkdtempSync(join(tmpdir(), "release-notes-"));
after(() => rmSync(dir, { recursive: true, force: true }));

// Runs the step with the repository's `tags` (newest first, as the tags API lists them)
// and returns the base it compares against
const previousTag = async (currentTag, tags) => {
	let basehead;
	mock.method(console, "log", () => {});
	try {
		await runGithubScript(step, {
			github: {
				rest: {
					git: {
						listMatchingRefs: ({ ref }) =>
							Promise.resolve({
								data: tags
									.filter((t) => `tags/${t}`.startsWith(ref))
									.map((t) => ({ ref: `refs/tags/${t}` })),
							}),
					},
					repos: {
						listTags: ({ per_page }) =>
							Promise.resolve({
								data: tags.slice(0, per_page).map((name) => ({ name })),
							}),
						compareCommitsWithBasehead: (params) => {
							basehead = params.basehead;
							return Promise.resolve({ data: { commits: [] } });
						},
					},
				},
			},
			core: { setOutput: () => {}, info: () => {}, warning: () => {} },
			context: {
				repo: { owner: "o", repo: "r" },
				sha: "s".repeat(40),
				payload: { pull_request: { head: { sha: "h" }, base: { ref: "master" } } },
			},
			env: { CURRENT_TAG: currentTag, USER_DEFINED: "", RUNNER_TEMP: dir },
		});
	} finally {
		mock.restoreAll();
	}
	return basehead.replace(/\.\.\.h$/, "");
};

describe("Generate short release note: previous tag", () => {
	it("takes the previous version of a maintenance branch, not the newest tag", async () => {
		expect(
			await previousTag("v1.4.3", ["v2.1.0", "v2.0.0", "v1.10.0", "v1.4.3", "v1.4.2", "v1.4.1"]),
		).to.equal("v1.4.2");
	});

	it("skips prereleases for a release", async () => {
		expect(await previousTag("v2.0.0", ["v2.0.0", "v2.0.0-rc.1", "v1.9.0"])).to.equal(
			"v1.9.0",
		);
	});

	it("compares prerelease identifiers numerically for a prerelease", async () => {
		expect(
			await previousTag("v2.0.0-rc.11", ["v2.0.0-rc.11", "v2.0.0-rc.9", "v2.0.0-rc.10", "v1.9.0"]),
		).to.equal("v2.0.0-rc.10");
	});

	it("orders build metadata numerically, so +rev10 is above +rev9", async () => {
		expect(
			await previousTag("v1.2.3+rev11", ["v1.2.3+rev11", "v1.2.3+rev9", "v1.2.3+rev10", "v1.2.3"]),
		).to.equal("v1.2.3+rev10");
	});

	it("looks in earlier majors when the current one has no earlier tag", async () => {
		expect(await previousTag("v3.0.0", ["v3.0.0", "v2.5.0", "v2.4.0", "latest"])).to.equal(
			"v2.5.0",
		);
	});

	it("falls back to the PR's base branch without an earlier version tag", async () => {
		expect(await previousTag("v1.0.0", ["v1.0.0", "latest"])).to.equal("master");
	});
});
