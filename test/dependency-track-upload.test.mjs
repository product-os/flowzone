// The "Publish SBOM To Dependency Track" step (npm_sbom, python_sbom and cargo_sbom), run
// with a stub curl that records its arguments and the request body it would send.
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, it } from "node:test";
import { expect } from "chai";
import { runBashStep, stubCommands } from "./actions.mjs";
import { findStep } from "./workflow.mjs";

const step = findStep("npm_sbom", (s) => s.name === "Publish SBOM To Dependency Track");

const dir = mkdtempSync(join(tmpdir(), "dependency-track-"));
const curlArgs = join(dir, "curl-args");
const curlBody = join(dir, "curl-body");
const runnerTemp = join(dir, "runner-temp");
const bomFile = join(runnerTemp, "npm-sbom.json");
// Records each argument on its own line and copies the `@file` request body
const stubs = stubCommands({
	curl: `printf '%s\\n' "$@" > "$CURL_ARGS"
	for arg in "$@"; do
		case "$arg" in @*) cp "\${arg#@}" "$CURL_BODY" ;; esac
	done
	echo '{"token":"response"}'
	exit "\${CURL_STATUS:-0}"`,
});
after(() => {
	rmSync(dir, { recursive: true, force: true });
	rmSync(stubs, { recursive: true, force: true });
});

// The values reach the step through its `env:` mapping of these contexts
const context = {
	vars: { DTRACK_API: "dtrack.example.com" },
	secrets: { DTRACK_TOKEN: "api-key" },
	github: { event: { repository: { name: "my-project" } } },
	runner: { temp: runnerTemp },
	needs: { npm_test: { outputs: { version_tag: "v1.2.3" } } },
};
// The same values as the step's env, for code that reads them with `${{ env.* }}`
context.env = {
	SERVER_HOSTNAME: "dtrack.example.com",
	API_KEY: "api-key",
	PROJECT_NAME: "my-project",
	PROJECT_VERSION: "v1.2.3",
	BOM_FILE: bomFile,
};

const run = (curlStatus = 0) =>
	runBashStep("npm_sbom", step, {
		path: [stubs],
		context,
		env: {
			RUNNER_TEMP: runnerTemp,
			CURL_ARGS: curlArgs,
			CURL_BODY: curlBody,
			CURL_STATUS: String(curlStatus),
		},
	});

describe("Publish SBOM To Dependency Track", () => {
	beforeEach(() => {
		for (const path of [runnerTemp, curlArgs, curlBody]) {
			rmSync(path, { recursive: true, force: true });
		}
		mkdirSync(runnerTemp);
	});

	it("uploads a BOM too big for a command-line argument", () => {
		// Base64 encoded, this is over Linux's 128 KiB limit on a single argument
		const bom = JSON.stringify({
			components: Array.from({ length: 4000 }, (_, i) => ({ name: `component-${i}` })),
		});
		expect(bom.length).to.be.above(96 * 1024);
		writeFileSync(bomFile, bom);

		const result = run();
		expect(result.status, result.stderr).to.equal(0);
		const args = readFileSync(curlArgs, "utf8").split("\n");
		expect(args).to.include("https://dtrack.example.com/api/v1/bom");
		expect(args).to.include("X-API-Key: api-key");
		expect(JSON.parse(readFileSync(curlBody, "utf8"))).to.deep.equal({
			projectName: "my-project",
			projectVersion: "v1.2.3",
			autoCreate: "true",
			bom: Buffer.from(bom).toString("base64"),
		});
		// The request body file is removed again
		expect(readdirSync(runnerTemp)).to.deep.equal(["npm-sbom.json"]);
	});

	it("only warns when the upload fails", () => {
		writeFileSync(bomFile, "{}");
		const result = run(22);
		expect(result.status, result.stderr).to.equal(0);
		expect(result.stdout).to.include(
			"::warning::Failed to upload the SBOM to Dependency-Track",
		);
	});

	it("warns and skips the upload without a BOM", () => {
		const result = run();
		expect(result.status, result.stderr).to.equal(0);
		expect(result.stdout).to.match(/^::warning::SBOM file .* is missing or empty/m);
		expect(existsSync(curlArgs)).to.equal(false);
	});
});
