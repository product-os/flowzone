// The lint jobs never clone submodules, so they check out with the job's own token, rather
// than minting the org-wide app token that submodule clones need or using FLOWZONE_TOKEN.
import { describe, it } from "node:test";
import { expect } from "chai";
import { workflow } from "./workflow.mjs";

const steps = (jobName) => workflow.jobs[jobName].steps;
const usesOutputOf = (jobName, id) =>
	steps(jobName).some((s) =>
		JSON.stringify(s).includes(`steps.${id}.outputs`),
	);

for (const jobName of ["actionlint", "octoscan"]) {
	describe(jobName, () => {
		it("does not clone submodules", () => {
			expect(
				steps(jobName).filter((s) => s.name === "Checkout submodules"),
			).to.deep.equal([]);
		});

		it("checks out without minting an app token", () => {
			expect(
				steps(jobName).filter((s) => s.id === "checkout_token"),
			).to.deep.equal([]);
			expect(usesOutputOf(jobName, "checkout_token")).to.equal(false);
		});

		it("checks out with the job's own token", () => {
			const checkouts = steps(jobName).filter((s) =>
				s.uses?.startsWith("actions/checkout@"),
			);
			expect(checkouts).to.have.lengthOf(1);
			expect(checkouts[0].with.token).to.equal("${{ github.token }}");
		});

		it("only decodes the private key if a step uses it", () => {
			if (steps(jobName).some((s) => s.id === "decode")) {
				expect(usesOutputOf(jobName, "decode")).to.equal(true);
			}
		});
	});
}
