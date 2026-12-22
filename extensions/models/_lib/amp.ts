/**
 * The one way amp-thread-snapshot runs a program: the amp CLI, signed in by
 * the person running it. Tests pass a fake {@link Amp} instead of
 * {@link realAmp}.
 *
 * @module
 */

/** What one amp call gave back. */
export interface AmpResult {
  /** The exit code, or null if amp could not start or was stopped. */
  code: number | null;
  /** Standard output. */
  stdout: string;
  /** Standard error, or why amp could not start. */
  stderr: string;
}

/** The two amp commands this extension may run. Both only read. */
export type AmpCommand = "list" | "search";

/** Runs `amp threads COMMAND --json` with these arguments, until `signal` aborts. */
export type Amp = (
  command: AmpCommand,
  args: string[],
  signal: AbortSignal,
) => Promise<AmpResult>;

/**
 * An {@link Amp} that runs the real amp from the PATH, with an argument array
 * and never a shell. No token is read or passed here: amp uses its own
 * sign-in. When `signal` aborts, it is killed.
 */
export const realAmp: Amp = async (command, args, signal) => {
  const stopped = { code: null, stdout: "", stderr: "amp was stopped" };
  if (signal.aborted) return stopped;
  let child: Deno.ChildProcess;
  try {
    // swamp-quality-ignore deno-command: listing Amp threads with amp is this extension's purpose; arguments are an array, never a shell
    child = new Deno.Command("amp", {
      args: ["threads", command, "--json", ...args],
      env: { NO_COLOR: "1" },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch (error) {
    return {
      code: null,
      stdout: "",
      stderr: error instanceof Deno.errors.NotFound
        ? "amp was not found on the PATH"
        : `amp could not start: ${
          error instanceof Error ? error.message : String(error)
        }`,
    };
  }
  let stop = () => {};
  const aborted = new Promise<AmpResult>((resolve) => {
    stop = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      resolve(stopped);
    };
  });
  signal.addEventListener("abort", stop, { once: true });
  const decode = (b: Uint8Array) => new TextDecoder().decode(b);
  try {
    // Not only the output: something amp started may keep its pipes open.
    return await Promise.race([
      child.output().then((out) => ({
        code: out.code,
        stdout: decode(out.stdout),
        stderr: decode(out.stderr),
      })),
      aborted,
    ]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
};
