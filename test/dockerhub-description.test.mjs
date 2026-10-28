// docker_finalize updates the Docker Hub description for releases of the default branch,
// on each lane that finalizes them: a merged PR, and the push of a fork merge.
import { describe, it } from "node:test";
import { expect } from "chai";
import { condition } from "./actions.mjs";
import { findStep } from "./workflow.mjs";

const step = findStep("docker_finalize", (s) => s.name === "Update DockerHub Description");

const runs = (github, image = "docker.io/balena/app") =>
	condition(step.if, {
		github: { event: { repository: { default_branch: "master" } }, ...github },
		steps: { strings: { outputs: { image } } },
	});

describe("Update DockerHub Description condition", () => {
	it("runs for a PR merged into the default branch", () => {
		expect(
			runs({ event_name: "pull_request", base_ref: "master", ref: "refs/pull/1/merge" }),
		).to.equal(true);
	});

	it("runs for the push of a fork merge to the default branch", () => {
		expect(runs({ event_name: "push", base_ref: "", ref: "refs/heads/master" })).to.equal(
			true,
		);
	});

	it("skips a PR merged into another branch", () => {
		expect(
			runs({ event_name: "pull_request", base_ref: "v1.x", ref: "refs/pull/1/merge" }),
		).to.equal(false);
	});

	it("skips a tag push", () => {
		expect(runs({ event_name: "push", base_ref: "", ref: "refs/tags/v1.2.3" })).to.equal(
			false,
		);
	});

	it("skips images on other registries", () => {
		expect(
			runs(
				{ event_name: "push", base_ref: "", ref: "refs/heads/master" },
				"ghcr.io/balena/app",
			),
		).to.equal(false);
	});
});
