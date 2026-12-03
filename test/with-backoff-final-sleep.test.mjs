// with_backoff, from the "Convenience functions" step, sleeps between retries only, and
// leaves the caller's errexit setting as it found it.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { expect } from "chai";
import { workflow } from "./workflow.mjs";

describe("with_backoff sleeps and errexit", () => {
	const dir = mkdtempSync(join(tmpdir(), "with-backoff-"));
	const calls = join(dir, "calls");
	const sleeps = join(dir, "sleeps");
	let withBackoff;

	before(() => {
		// Run the step as the runner does, and take the function file it writes
		const step = Object.values(workflow.jobs)
			.flatMap((job) => job.steps ?? [])
			.find((s) => s.id === "functions");
		const script = join(dir, "step.sh");
		const output = join(dir, "output");
		writeFileSync(script, step.run);
		writeFileSync(output, "");
		const result = spawnSync(
			"bash",
			["--noprofile", "--norc", "-eo", "pipefail", script],
			{ env: { ...process.env, GITHUB_OUTPUT: output } },
		);
		expect(result.status, result.stderr.toString()).to.equal(0);
		withBackoff = readFileSync(output, "utf8").match(/^with_backoff=(.*)$/m)[1];
	});

	after(() => {
		rmSync(dir, { recursive: true, force: true });
		rmSync(withBackoff, { force: true });
	});

	const lines = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean);

	// Runs `body` in bash with with_backoff loaded, sleep recorded instead of slept, and
	// `failTimes` making the first N calls of `flaky` fail
	const run = (body, failTimes = 0) => {
		writeFileSync(calls, "");
		writeFileSync(sleeps, "");
		const result = spawnSync(
			"bash",
			[
				"--noprofile",
				"--norc",
				"-c",
				`sleep() { echo "$1" >> "$SLEEPS"; }
				flaky() {
					echo call >> "$CALLS"
					[ "$(wc -l < "$CALLS")" -gt ${failTimes} ]
				}
				source "$WITH_BACKOFF"
				${body}`,
			],
			{
				env: {
					...process.env,
					WITH_BACKOFF: withBackoff,
					CALLS: calls,
					SLEEPS: sleeps,
				},
			},
		);
		return {
			status: result.status,
			stdout: result.stdout.toString(),
			calls: lines(calls).length,
			sleeps: lines(sleeps),
		};
	};

	it("does not sleep after the last attempt", () => {
		const result = run("ATTEMPTS=3 with_backoff flaky", 99);
		expect(result.status).to.equal(1);
		expect(result.calls).to.equal(3);
		expect(result.sleeps).to.deep.equal(["2", "4"]);
	});

	it("sleeps with a doubling timeout until the command succeeds", () => {
		const result = run("ATTEMPTS=3 with_backoff flaky", 2);
		expect(result.status).to.equal(0);
		expect(result.calls).to.equal(3);
		expect(result.sleeps).to.deep.equal(["2", "4"]);
	});

	it("does not sleep when the command succeeds at once", () => {
		const result = run("with_backoff flaky");
		expect(result.status).to.equal(0);
		expect(result.calls).to.equal(1);
		expect(result.sleeps).to.deep.equal([]);
	});

	it("leaves errexit off for a caller without it", () => {
		const result = run('set +e; with_backoff true; echo "flags=$-"');
		expect(result.stdout).to.match(/^flags=[^e\n]*$/m);
	});

	it("leaves errexit on for a caller with it", () => {
		const result = run('set -e; with_backoff true; echo "flags=$-"');
		expect(result.stdout).to.match(/^flags=.*e/m);
	});

	it("returns the failure to a caller without errexit once the attempts are used up", () => {
		const result = run(
			'set +e; ATTEMPTS=2 with_backoff flaky; echo "status=$?"; echo "flags=$-"',
			99,
		);
		expect(result.status).to.equal(0);
		expect(result.calls).to.equal(2);
		expect(result.stdout).to.match(/^status=1$/m);
		expect(result.stdout).to.match(/^flags=[^e\n]*$/m);
	});

	it("exits a caller with errexit once the attempts are used up", () => {
		const result = run("set -e; ATTEMPTS=2 with_backoff flaky; echo after", 99);
		expect(result.status).to.equal(1);
		expect(result.calls).to.equal(2);
		expect(result.stdout).not.to.match(/^after$/m);
	});
});
