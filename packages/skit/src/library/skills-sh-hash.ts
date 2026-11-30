import { createHash } from "node:crypto";

/** skills@1.9.0 skill-hash exclusions. V1 only excluded Git and Node directories. */
export function skillsShHashExcludes(name: string, directory: boolean, version: number): boolean {
  return version === 2
    ? name === "metadata.json" ||
        (directory && [".git", "__pycache__", "__pypackages__"].includes(name))
    : directory && [".git", "node_modules"].includes(name);
}

/** Pure computedHash framing shared by installed files, retained bytes, and Git trees. */
export function skillsShComputedHash(
  files: readonly { path: string; bytes: Uint8Array }[],
  version: number,
): string {
  const entries = files.map((file) => {
    const bytes = Buffer.from(file.bytes);
    return {
      path: file.path.replaceAll("\\", "/"),
      bytes:
        version === 2 && !bytes.includes(0)
          ? Buffer.from(bytes.toString("latin1").replaceAll("\r\n", "\n"), "latin1")
          : bytes,
    };
  });
  entries.sort((left, right) =>
    version === 2
      ? Buffer.compare(Buffer.from(left.path), Buffer.from(right.path))
      : left.path.localeCompare(right.path),
  );
  const hash = createHash("sha256");
  for (const file of entries) {
    hash.update(file.path);
    if (version === 2) hash.update(`\0${file.bytes.length}\0`);
    hash.update(file.bytes);
  }
  return hash.digest("hex");
}
