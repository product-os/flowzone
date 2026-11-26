// is_docker's "Pre-process Docker bake files" step passes only the exact docker-bake file
// names in the working directory to `docker buildx bake`, which it runs through a shell.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, describe, it, mock } from "node:test";
import { expect } from "chai";
import { stubCommands } from "./actions.mjs";
import { findStep, runGithubScript } from "./workflow.mjs";

const step = findStep("is_docker", (s) => s.name === "Pre-process Docker bake files");

const dir = mkdtempSync(join(tmpdir(), "bake-file-match-"));
const dockerArgs = join(dir, "docker-args");
// `docker buildx bake --print` records its arguments and prints a minimal bake config
const stubs = stubCommands({
	docker: `echo "$*" > "$DOCKER_ARGS"
	echo '{"target":{"default":{}}}'`,
});
after(() => {
	rmSync(dir, { recursive: true, force: true });
	rmSync(stubs, { recursive: true, force: true });
});

const run = async (files) => {
	const outputs = {};
	mock.method(console, "log", () => {});
	try {
		await runGithubScript(step, {
			github: {},
			core: { setOutput: (name, value) => (outputs[name] = value) },
			context: {},
			cwd: dir,
			env: {
				TEMP_BAKE_FILE: join(dir, "temp-bake.json"),
				BAKE_TARGETS: "default",
				ALL_FILES: JSON.stringify(files),
				WORKDIR: "app",
				DOCKER_ARGS: dockerArgs,
				PATH: [stubs, process.env.PATH].join(delimiter),
			},
		});
	} finally {
		mock.restoreAll();
	}
	return outputs;
};

describe("Pre-process Docker bake files", () => {
	it("passes the docker-bake files by their exact names", async () => {
		const outputs = await run([
			"docker-bake.hcl",
			"docker-bake.override.json",
			"docker-bake.hcl.bak",
			"old-docker-bake.hcl",
			"docker-bake.json.orig",
			"Dockerfile",
		]);
		expect(outputs.files).to.deep.equal([
			join("app", "docker-bake.hcl"),
			join("app", "docker-bake.override.json"),
			join(dir, "temp-bake.json"),
		]);
		expect(readFileSync(dockerArgs, "utf8").trim()).to.equal(
			`buildx bake --print default -f app/docker-bake.hcl -f app/docker-bake.override.json -f ${join(dir, "temp-bake.json")}`,
		);
	});

	it("does not run commands from a file name", async () => {
		await run(["docker-bake.hcl", "$(touch pwned)docker-bake.hcl"]);
		expect(existsSync(join(dir, "pwned"))).to.equal(false);
	});
});
