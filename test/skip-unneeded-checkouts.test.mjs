// Jobs that never read the working tree do not check it out, and jobs that read a single
// root file do not clone submodules, and check out with the job's own token rather than
// the org-wide app token used for submodules or FLOWZONE_TOKEN.
import { describe, it } from "node:test";
import { expect } from "chai";
import { isFlowzoneCheckout, workflow } from "./workflow.mjs";

const steps = (jobName) => workflow.jobs[jobName].steps;
// Of the caller's repository. Flowzone's own tools are a separate, public checkout.
const isCheckout = (s) => s.uses?.startsWith("actions/checkout@") && !isFlowzoneCheckout(s);
const usesOutputOf = (jobName, id) =>
	steps(jobName).some((s) =>
		JSON.stringify(s).includes(`steps.${id}.outputs`),
	);

describe("jobs that only call the GitHub API or read inputs", () => {
	for (const jobName of ["is_balena", "github_publish", "github_finalize"]) {
		it(`${jobName} does not check out the source`, () => {
			expect(steps(jobName).filter(isCheckout)).to.deep.equal([]);
			expect(workflow.jobs[jobName].permissions).to.deep.equal({});
		});
	}
});

describe("jobs that read a single root file", () => {
	for (const jobName of ["is_npm", "is_python", "is_cargo", "docker_finalize"]) {
		describe(jobName, () => {
			it("checks out the source", () => {
				expect(steps(jobName).filter(isCheckout)).to.have.lengthOf(1);
			});

			it("does not clone submodules", () => {
				expect(
					steps(jobName).filter((s) => s.name === "Checkout submodules"),
				).to.deep.equal([]);
			});

			it("does not mint an app token for the checkout", () => {
				expect(
					steps(jobName).filter((s) => s.id === "checkout_token"),
				).to.deep.equal([]);
				expect(usesOutputOf(jobName, "checkout_token")).to.equal(false);
			});

			it("checks out with the job's own token", () => {
				expect(steps(jobName).find(isCheckout).with.token).to.equal(
					"${{ github.token }}",
				);
			});

			it("only decodes the private key if a step uses it", () => {
				if (steps(jobName).some((s) => s.id === "decode")) {
					expect(usesOutputOf(jobName, "decode")).to.equal(true);
				}
			});
		});
	}
});
