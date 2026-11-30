import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Effect, Schema, Semaphore } from "effect";
import { layoutTerminal } from "../image/export.ts";
import { markIssues } from "./copy-issues.ts";
import { Atlas, type CopyIssue, Frame, type Row } from "./data.ts";

/**
 * Lays terminal text out as rows of styled runs, marking where each copy issue falls. Spaces a
 * row ends with are dropped unless they show something.
 */
const layoutRows = async (
  ansi: string,
  issues: readonly CopyIssue[],
  width = 88,
): Promise<readonly Row[]> =>
  (await layoutTerminal(markIssues(ansi, issues), width)).map((laid) => {
    const runs = laid.map((run) => ({
      text: run.cells.map(({ char }) => char).join(""),
      ...(run.foreground === undefined ? {} : { foreground: run.foreground }),
      ...(run.background === undefined ? {} : { background: run.background }),
      ...(run.inverse ? { inverse: true } : {}),
      ...(run.bold ? { bold: true } : {}),
      ...(run.dim ? { dim: true } : {}),
      ...(run.italic ? { italic: true } : {}),
      ...(run.underline ? { underline: true } : {}),
    }));
    const text = runs.map((run) => run.text).join("");
    // Issues were overlined before layout; each overlined stretch is one issue on this row.
    const offsets = runs.map((_, index) =>
      runs.slice(0, index).reduce((sum, run) => sum + run.text.length, 0),
    );
    const spans = laid.reduce<ReadonlyArray<{ start: number; end: number }>>(
      (found, run, index) => {
        if (!run.overline) return found;
        const start = offsets[index]!;
        const end = start + runs[index]!.text.length;
        const last = found.at(-1);
        return last?.end === start
          ? [...found.slice(0, -1), { start: last.start, end }]
          : [...found, { start, end }];
      },
      [],
    );
    const marks = spans.flatMap(({ start, end }) => {
      const part = text.slice(start, end);
      const issue =
        issues.find((candidate) => candidate.text === part) ??
        issues.find((candidate) => candidate.text.includes(part));
      return issue === undefined ? [] : [{ start, end, issue }];
    });
    const plain = (run: (typeof runs)[number]) =>
      run.background === undefined && !run.inverse && !run.underline;
    const kept = runs.slice(
      0,
      runs.findLastIndex((run) => !plain(run) || run.text.trim() !== "") + 1,
    );
    const last = kept.at(-1);
    return {
      runs:
        last !== undefined && plain(last)
          ? [...kept.slice(0, -1), { ...last, text: last.text.trimEnd() }]
          : kept,
      ...(marks.length > 0 ? { issues: marks } : {}),
    };
  });

/** Each xterm instance has private state; permits bound live terminals and preserve each result. */
export const frameWriter = (output: string, concurrency = 8) => {
  const permits = Semaphore.makeUnsafe(concurrency);
  const rows = (ansi: string, issues: readonly CopyIssue[], width = 88) =>
    Effect.runPromise(permits.withPermit(Effect.promise(() => layoutRows(ansi, issues, width))));
  /** Writes a frame file under the data folder and returns its path there. */
  const write = async (path: string, frame: Frame) => {
    const file = join(output, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(Schema.encodeSync(Frame)(frame)));
    return path;
  };

  return { rows, write };
};

/** Publish the new index only after all referenced frame files have been written. */
export const saveAtlas = async (output: string, atlas: Atlas) => {
  await mkdir(output, { recursive: true });
  const temporary = await mkdtemp(join(output, ".index-"));
  try {
    const path = join(temporary, "atlas.json");
    await writeFile(path, JSON.stringify(Schema.encodeSync(Atlas)(atlas)));
    await rename(path, join(output, "atlas.json"));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
};
