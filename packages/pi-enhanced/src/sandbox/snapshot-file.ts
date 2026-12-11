import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

export function allowedPath(path: string, candidateImport?: "pytest" | "requests"): boolean {
	// Exactly one public Requests source path. All snapshot identity checks still apply.
	if (candidateImport === "requests" && path === "requests/auth.py") return true;
	return (
		path.length <= 180 &&
		path
			.split("/")
			.every(
				(part) =>
					/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/u.test(part) &&
					!/(?:secret|credential|auth|grant|token|password|id_rsa|id_ed25519|private|experiment|history|evaluation|database)/iu.test(
						part,
					) &&
					!/(?:^|\.)(?:env|pem|key|db|sqlite|sqlite3)$/iu.test(part),
			)
	);
}

function checkedFile(root: string, path: string, candidateImport?: "pytest" | "requests"): string {
	if (!allowedPath(path, candidateImport)) throw new Error("PYTEST_PATH_DENIED");
	let current = root;
	for (const part of path.split("/")) {
		current = join(current, part);
		if (lstatSync(current).isSymbolicLink() || realpathSync(current) !== resolve(current))
			throw new Error("PYTEST_LINK_DENIED");
	}
	return current;
}

function boundedRead(fd: number): Buffer {
	const buffer = Buffer.alloc(1024 * 1024 + 1);
	let length = 0;
	while (length < buffer.length) {
		const count = readSync(fd, buffer, length, buffer.length - length, length);
		if (!count) break;
		length += count;
	}
	if (length > 1024 * 1024) throw new Error("PYTEST_COPY_LIMIT");
	return buffer.subarray(0, length);
}

export function readSnapshotFile(root: string, path: string, candidateImport?: "pytest" | "requests"): Buffer {
	const source = checkedFile(root, path, candidateImport);
	const identity = lstatSync(source);
	if (!identity.isFile()) throw new Error("PYTEST_FILE_DENIED");
	const fd = openSync(source, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
	try {
		const before = fstatSync(fd);
		if (
			!before.isFile() ||
			before.nlink !== 1 ||
			before.size > 1024 * 1024 ||
			before.dev !== identity.dev ||
			before.ino !== identity.ino
		)
			throw new Error("PYTEST_FILE_DENIED");
		const bytes = boundedRead(fd);
		if (!bytes.equals(boundedRead(fd))) throw new Error("PYTEST_SOURCE_CHANGED");
		const after = lstatSync(checkedFile(root, path, candidateImport));
		if (
			before.dev !== after.dev ||
			before.ino !== after.ino ||
			before.size !== after.size ||
			before.mtimeMs !== after.mtimeMs ||
			before.ctimeMs !== after.ctimeMs ||
			before.size !== bytes.length ||
			after.nlink !== 1
		)
			throw new Error("PYTEST_SOURCE_CHANGED");
		return bytes;
	} finally {
		closeSync(fd);
	}
}
