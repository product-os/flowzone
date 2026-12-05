// upload-artifact refuses a name another job of the run already uploaded, so every artifact
// a matrix job uploads must be named after each matrix dimension, unless the step's `if:`
// limits the upload to one value of that dimension. Matrices built by an expression can't
// be checked here.
import { describe, it } from "node:test";
import { expect } from "chai";
import { workflow } from "./workflow.mjs";

const matrixJobs = Object.entries(workflow.jobs).filter(
	([, job]) => typeof job.strategy?.matrix === "object",
);

describe("artifacts uploaded by matrix jobs", () => {
	for (const [jobName, job] of matrixJobs) {
		const keys = Object.keys(job.strategy.matrix).filter(
			(k) => !["include", "exclude"].includes(k),
		);
		const uploads = job.steps.filter((s) =>
			s.uses?.startsWith("actions/upload-artifact@"),
		);
		for (const step of uploads) {
			it(`${jobName}: "${step.name}" gives each matrix job its own name`, () => {
				const condition = String(step.if ?? "");
				for (const key of keys) {
					const reference = new RegExp(`\\bmatrix\\.${key}\\b`);
					if (!reference.test(condition)) {
						expect(step.with.name, `matrix.${key}`).to.match(reference);
					}
				}
			});
		}
	}
});
