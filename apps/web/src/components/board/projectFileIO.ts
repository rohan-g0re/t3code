import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import type { AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import { projectEnvironment } from "~/state/projects";

import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import type { FileBoardIO } from "./fileBoardStore";

// Longer than the server's own limit for reading a file.
const READ_TIMEOUT_MS = 12_000;

/** Reads and writes one text file of a project through the server that hosts it. */
export function createProjectFileIO(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
  readonly path: string;
  readonly resolve: MessageResolver;
}): FileBoardIO & { readonly resolve: MessageResolver } {
  const { registry, environmentId, workspaceRoot, path, resolve } = input;
  const readAtom = projectEnvironment.readFile({
    environmentId,
    input: { cwd: workspaceRoot, relativePath: path, allowMissing: true },
  });
  return {
    read: async ({ refresh }) => {
      // While the environment reconnects a read waits for as long as that takes, and would keep
      // every later change waiting with it.
      const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
      const result = await executeAtomQuery(registry, readAtom, {
        refresh,
        reportFailure: false,
        signal,
      });
      if (result._tag === "Failure") {
        return {
          ok: false,
          message: signal.aborted
            ? resolve(msg("The machine that hosts this project is not answering. Try again."))
            : readableFailure(
                squashAtomCommandFailure(result),
                resolve(msg("Could not read the file.")),
              ),
        };
      }
      return { ok: true, file: result.value };
    },
    write: async (contents) => {
      const result = await runAtomCommand(
        registry,
        projectEnvironment.writeFile,
        { environmentId, input: { cwd: workspaceRoot, relativePath: path, contents } },
        { reportFailure: false },
      );
      if (result._tag === "Failure") {
        return {
          ok: false,
          message: readableFailure(
            squashAtomCommandFailure(result),
            resolve(msg("Could not save the file.")),
          ),
        };
      }
      return { ok: true };
    },
    resolve,
  };
}
