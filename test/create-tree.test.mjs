// versioned_source's "Create blobs and tree objects" step, run in a scratch repository with
// a mocked GitHub API, must send the same tree entries as `git add -A` stages for the
// changes a versionist run (with custom hooks) can make.
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { expect } from "chai";
import { findStep, runGithubScript } from "./workflow.mjs";

const step = findStep("versioned_source", (s) => s.id === "create_tree");

// Ignore the user's and the system's git config (core.autocrlf would normalise the base
// commit)
const gitEnv = {
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@example.com",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@example.com",
};

// Parses `git ls-files -s -z` or `git ls-tree -r -z` output into path => "mode sha"
const entries = (output, shaField) =>
	new Map(
		output
			.split("\0")
			.filter(Boolean)
			.map((line) => {
				const [meta, path] = line.split("\t");
				const fields = meta.split(" ");
				return [path, `${fields[0]} ${fields[shaField]}`];
			}),
	);

const createTreeTests = (blobless) => () => {
	const root = mkdtempSync(join(tmpdir(), "create-tree-"));
	let repo = join(root, "repo");
	const git = (...args) =>
		execFileSync("git", args, {
			cwd: repo,
			env: { ...process.env, ...gitEnv, ...(blobless ? { GIT_NO_LAZY_FETCH: "1" } : {}) },
		}).toString();
	const write = (path, content, options) =>
		writeFileSync(join(repo, path), content, options);

	let parentSha;
	let sent;
	let staged;
	let parent;
	let changed;

	before(async () => {
		mkdirSync(repo);
		git("init", "-q");
		// An older commit, whose blobs a blobless clone does not have, with a file committed
		// with CRLF before any eol rule covered it
		write("CHANGELOG.md", "# Old changelog\n");
		write("legacy.sh", "#!/bin/sh\r\necho legacy\r\n");
		git("add", "-A");
		git("commit", "-qm", "old");

		// The base commit
		write("CHANGELOG.md", "# Changelog\n");
		write("release.sh", "#!/bin/sh\nVERSION=1.0.0\n", { mode: 0o755 });
		write("data.bin", Buffer.from([0x00, 0x01]));
		write("obsolete.txt", "remove me\n");
		write("café notes.md", "v1\n");
		symlinkSync("CHANGELOG.md", join(repo, "link.md"));
		// An executable whose name a glob pathspec like `[x].sh` matches
		write("x.sh", "#!/bin/sh\n", { mode: 0o755 });
		// A symlink that a `sed -i` will replace with a regular file
		symlinkSync("CHANGELOG.md", join(repo, "config.link"));
		write("build.sh", "#!/bin/sh\nVERSION=1.0.0\n", { mode: 0o644 });
		write("tool.sh", "#!/bin/sh\nVERSION=1.0.0\n", { mode: 0o755 });
		symlinkSync("CHANGELOG.md", join(repo, "old.link"));
		symlinkSync(Buffer.from([0x76, 0x31, 0xff]), join(repo, "latin1.link"));
		// Text files are stored with LF, whatever the working tree has, and a later eol rule
		// covers legacy.sh, still committed with CRLF
		write(".gitattributes", "*.txt text\n*.sh text eol=lf\n");
		write("eol.txt", "VERSION=1.0.0\n");
		mkdirSync(join(repo, "dir"));
		write("dir/f.txt", "in a directory\n");
		git("add", "-A", "--", ".", ":!legacy.sh");
		git("commit", "-qm", "base");
		parentSha = git("rev-parse", "HEAD").trim();

		if (blobless) {
			// As versioned_source checks out, with lazy fetches disabled, so the step fails if
			// it needs an old blob
			git("config", "uploadpack.allowFilter", "true");
			const src = repo;
			repo = join(root, "blobless");
			execFileSync(
				"git",
				["clone", "-q", "--no-local", "--filter=blob:none", `file://${src}`, repo],
				{ env: { ...process.env, ...gitEnv } },
			);
		}

		// What a versionist run with custom hooks might do
		write("CHANGELOG.md", "# Changelog\n\n## 1.0.1\n");
		write("release.sh", "#!/bin/sh\nVERSION=1.0.1\n");
		write("data.bin", Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x41, 0x0a]));
		rmSync(join(repo, "obsolete.txt"));
		write("café notes.md", "v2\n");
		write("VERSION", "1.0.1\n");
		rmSync(join(repo, "link.md"));
		symlinkSync("VERSION", join(repo, "link.md"));
		// A new non-executable file whose name, as a pathspec, matches x.sh
		write("[x].sh", "VERSION=1.0.1\n", { mode: 0o644 });
		// `sed -i` on a symlink writes a regular file in its place
		rmSync(join(repo, "config.link"));
		write("config.link", "VERSION=1.0.1\n", { mode: 0o644 });
		// Exec bit added, and removed
		write("build.sh", "#!/bin/sh\nVERSION=1.0.1\n");
		chmodSync(join(repo, "build.sh"), 0o755);
		write("tool.sh", "#!/bin/sh\nVERSION=1.0.1\n");
		chmodSync(join(repo, "tool.sh"), 0o644);
		// Group and other execute bits only: git records a regular file
		write("notes.txt", "VERSION=1.0.1\n", { mode: 0o655 });
		rmSync(join(repo, "old.link"));
		rmSync(join(repo, "latin1.link"));
		symlinkSync(Buffer.from([0x76, 0x32, 0xff]), join(repo, "latin1.link"));
		// A directory that becomes a file
		rmSync(join(repo, "dir"), { recursive: true });
		write("dir", "now a file\n");
		// Written with CRLF line endings
		write("eol.txt", "VERSION=1.0.1\r\n");
		// Untouched, but looks modified to git (as after a fresh checkout)
		const future = new Date(Date.now() + 60_000);
		utimesSync(join(repo, "legacy.sh"), future, future);

		// createBlob hashes the content locally
		const github = {
			rest: {
				git: {
					createBlob: async ({ content, encoding }) => ({
						data: {
							sha: execFileSync("git", ["hash-object", "-w", "--stdin"], {
								cwd: repo,
								env: { ...process.env, ...gitEnv },
								input: Buffer.from(content, encoding),
							})
								.toString()
								.trim(),
						},
					}),
					createTree: async ({ tree }) => {
						sent = new Map(tree.map((e) => [e.path, `${e.mode} ${e.sha}`]));
						return { data: { sha: "mock" } };
					},
				},
			},
		};
		await runGithubScript(step, {
			github,
			core: { info: () => {}, setOutput: () => {}, warning: () => {} },
			context: { repo: { owner: "o", repo: "r" } },
			env: {
				...gitEnv,
				...(blobless ? { GIT_NO_LAZY_FETCH: "1" } : {}),
				PARENT_COMMIT_SHA: parentSha,
			},
			cwd: repo,
		});

		// Expected: what `git add -A` stages for every changed path
		git("add", "-A");
		staged = entries(git("ls-files", "-s", "-z"), 1);
		parent = entries(git("ls-tree", "-r", "-z", parentSha), 2);
		changed = git("diff", "--cached", "--name-only", "-z", parentSha)
			.split("\0")
			.filter((p) => p && p !== "legacy.sh");
	});

	after(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("sends each changed path with the mode and blob git stages", () => {
		const expected = changed.filter((p) => staged.has(p));
		expect(expected).to.include.members(["release.sh", "link.md", "dir"]);
		expect(
			Object.fromEntries(expected.map((p) => [p, sent.get(p)])),
		).to.deep.equal(Object.fromEntries(expected.map((p) => [p, staged.get(p)])));
	});

	it("deletes removed paths", () => {
		const deleted = changed.filter((p) => !staged.has(p));
		expect(deleted).to.have.members(["obsolete.txt", "old.link", "dir/f.txt"]);
		expect(
			Object.fromEntries(deleted.map((p) => [p, sent.get(p)])),
		).to.deep.equal(
			Object.fromEntries(
				deleted.map((p) => [p, `${parent.get(p).split(" ")[0]} null`]),
			),
		);
	});

	it("leaves an untouched legacy CRLF file as committed", () => {
		// Leaving it out, or sending the parent's own entry, both leave it unchanged
		expect(sent.get("legacy.sh") ?? parent.get("legacy.sh")).to.equal(
			parent.get("legacy.sh"),
		);
	});
};

describe("versioned_source tree creation", createTreeTests(false));
describe(
	"versioned_source tree creation in a blobless clone",
	createTreeTests(true),
);
