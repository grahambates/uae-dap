import { logger } from "@vscode/debugadapter";
import * as cp from "child_process";
import * as fs from "fs";
import { createServer } from "net";
import { dirname, join } from "path";
import { findBinDir } from "./utils/files";

export interface RunOptions {
  /** Emulator executable binary */
  bin?: string;
  /** Emulator executable command line prefix */
  prefix?: string;
  /** Additional CLI args to pass to emulator program. Remote debugger args are added automatically */
  args: string[];
  /** Directory to mount as hard drive 0 (SYS) */
  mountDir?: string;
  /** Callback executed on process exit, with its exit status and its last error messages */
  onExit?: (reason: string) => void;
}

export interface DebugOptions extends RunOptions {
  serverPort: number;
  remoteProgram: string;
}

export type EmulatorType = "fs-uae" | "winuae" | "winuae6";

const isWin = process.platform === "win32";

/** Number of lines of the error output kept to explain an exit */
const ERROR_LINES = 5;
/** Time left to read the error output of a process that has exited */
const EXIT_OUTPUT_TIMEOUT = 500;

/**
 * Base emulator class
 */
export abstract class Emulator {
  /**
   * Running emulator process
   */
  private childProcess?: cp.ChildProcess;

  /**
   * Return default path for emulator binary for platform
   */
  protected abstract defaultBin(): string;

  /**
   * Generated args to pass when running
   */
  protected abstract runArgs(opts: RunOptions): string[];

  /**
   * Generated args to pass when debugging
   */
  protected abstract debugArgs(opts: DebugOptions): string[];

  /**
   * Factory
   */
  static getInstance(type: EmulatorType): Emulator {
    switch (type) {
      case "fs-uae":
        return new FsUAE();
      case "winuae":
        return new WinUAE();
      case "winuae6":
        return new WinUAE6();
      default:
        throw new Error("Unsupported emulator type " + type);
    }
  }

  /**
   * Port for the debug server when the launch config has none
   */
  public async defaultPort(): Promise<number> {
    return 2345;
  }

  /**
   * Environment variables of the emulator process
   */
  protected env(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      LD_LIBRARY_PATH: ".", // Allow Linux fs-uae to find bundled .so files
    };
  }

  /**
   * Find the emulator binary to run
   */
  protected findBin(customBin?: string, prefix?: string): string {
    const defaultBin = this.defaultBin();
    let bin = customBin || defaultBin;
    if (customBin && !this.checkBin(customBin, prefix)) {
      logger.warn("Defaulting to bundled emulator binary");
      bin = defaultBin;
    }
    if (!this.checkBin(bin, prefix)) {
      throw new Error("[EMU] No suitable emulator binary");
    }
    return bin;
  }

  /**
   * Start emulator with remote debugger
   */
  public debug(opts: DebugOptions): Promise<void> {
    const args = [...opts.args, ...this.debugArgs(opts)];
    return this.run({ ...opts, args });
  }

  /**
   * Parse the optional emulator command line prefix
   */
  public parsePrefix(bin: string, prefix?: string): [string, string[]] {
    const args: string[] = [];
    if (prefix) {
      const prefix_parts = prefix.split(" ");
      let oldBin: string | undefined = undefined;

      for (const part of prefix_parts) {
        if (!oldBin) {
          oldBin = bin;
          bin = part;
        } else {
          args.push(part);
        }
      }

      if (oldBin) {
        args.push(oldBin);
      }
    }

    return [bin, args];
  }

  /**
   * Start emulator process
   */
  public run(opts: RunOptions): Promise<void> {
    const prefix = opts.prefix;
    const bin = this.findBin(opts.bin, prefix);

    const cwd = dirname(bin);
    const env = this.env();

    const [newBin, args] = this.parsePrefix(bin, prefix);
    args.push(...opts.args);
    args.push(...this.runArgs(opts));

    logger.log(`[EMU] Starting emulator: ${newBin} ${args.join(" ")}`);

    return new Promise((resolve, reject) => {
      const child = cp.spawn(newBin, args, { cwd, env });
      this.childProcess = child;
      child.once("spawn", resolve);
      child.once("error", reject);
      let errorOutput = "";
      child.stderr?.on("data", (data: Buffer) => {
        errorOutput = (errorOutput + data.toString()).slice(-4000);
      });
      child.once("exit", (code, signal) => {
        logger.log(`[EMU] Emulator quit`);
        this.childProcess = undefined;
        let notified = false;
        const notify = () => {
          if (notified) return;
          notified = true;
          clearTimeout(timeout);
          const status = signal ? `signal ${signal}` : `exit code ${code}`;
          const lines = errorOutput.trim().split(/\r?\n/).slice(-ERROR_LINES);
          const details = lines.join("\n").trim();
          opts.onExit?.(details ? `${status}: ${details}` : status);
        };
        // The end of the output can arrive after the exit
        const timeout = setTimeout(notify, EXIT_OUTPUT_TIMEOUT);
        child.once("close", notify);
      });
      const onData = (data: Buffer) =>
        logger.log("[EMU] " + data.toString().trim());
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);
    });
  }

  /**
   * Check suitablity of emulator binary path
   */
  protected checkBin(bin: string, prefix?: string): boolean {
    // Ensure binary file exists
    if (!fs.existsSync(bin)) {
      logger.error(`Emulator binary not found at '${bin}'`);
      return false;
    }
    // Ensure binary is executable for POSIX
    if (!isWin) {
      try {
        fs.accessSync(bin, fs.constants.X_OK);
      } catch (_) {
        logger.log(`Emulator binary '${bin}' not executable - trying to chmod`);
        try {
          fs.chmodSync(bin, 0o755);
        } catch (_) {
          logger.error(
            `The emulator binary '${bin}' is not executable and permissions could not be changed`
          );
          return false;
        }
      }
    }
    return true;
  }

  /**
   * Terminate process
   */
  public destroy() {
    if (this.childProcess) {
      if (!this.childProcess.kill("SIGKILL")) {
        logger.log(`The emulator could not be stopped with SIGKILL`);
        if (this.childProcess.pid) {
          logger.log(`Killing process`);
          process.kill(-this.childProcess.pid);
        }
      }
      this.childProcess = undefined;
    }
  }
}

/**
 * FS-UAE emaultor program
 */
export class FsUAE extends Emulator {
  protected defaultBin(): string {
    const binDir = findBinDir();

    // Choose default binary based on platform
    let bin = join(binDir, "fs-uae", `fs-uae-${process.platform}_x64`);
    if (isWin) {
      bin += ".exe";
    }
    return bin;
  }

  protected checkBin(bin: string, prefix?: string): boolean {
    const valid = super.checkBin(bin, prefix);
    if (!valid) {
      return false;
    }
    // Check version string to ensure correct patched version
    const cwd = dirname(bin);
    const env = this.env();

    const [newBin, args] = this.parsePrefix(bin, prefix);
    args.push("--version");

    const output = cp.spawnSync(newBin, args, { cwd, env });
    const version = output.stdout.toString().trim();
    logger.log("[EMU] Version: " + version);
    if (!version.includes("remote_debug")) {
      logger.warn(
        "FS-UAE must be patched 4.x version. Ensure you're using the latest binaries."
      );
      return false;
    }
    return true;
  }

  protected runArgs(opts: RunOptions): string[] {
    const args = [];
    if (
      opts.mountDir &&
      !opts.args.some((v) => v.startsWith("--hard_drive_0") || v.match(/.adf/i))
    ) {
      args.push("--hard_drive_0=" + opts.mountDir);
    }
    return args;
  }

  protected debugArgs(opts: DebugOptions): string[] {
    const args = [];
    if (!opts.args.some((v) => v.startsWith("--remote_debugger="))) {
      args.push("--remote_debugger=60");
    }
    if (!opts.args.some((v) => v.startsWith("--remote_debugger_port"))) {
      args.push("--remote_debugger_port=" + opts.serverPort);
    }
    if (!opts.args.some((v) => v.startsWith("--remote_debugger_trigger"))) {
      args.push("--remote_debugger_trigger=" + opts.remoteProgram);
    }
    return args;
  }
}

/**
 * WinUAE Emulator program
 */
export class WinUAE extends Emulator {
  protected defaultBin(): string {
    const binDir = findBinDir();
    return join(binDir, "winuae", `winuae.exe`);
  }

  protected checkBin(bin: string, prefix?: string): boolean {
    if (!isWin) {
      logger.warn("WinUAE only supported on Windows");
      return false;
    }
    return super.checkBin(bin, prefix);
  }

  protected runArgs(opts: RunOptions): string[] {
    const args = [];
    if (
      opts.mountDir &&
      !opts.args.some((v) => v.startsWith("filesystem") || v.match(/.adf/i))
    ) {
      args.push("-s", "filesystem=rw,dh0:" + opts.mountDir);
    }
    return args;
  }

  protected debugArgs(opts: DebugOptions): string[] {
    const args = [];
    if (!opts.args.some((v) => v.startsWith("debugging_features"))) {
      args.push("-s", "debugging_features=gdbserver");
    }
    if (!opts.args.some((v) => v.startsWith("debugging_trigger"))) {
      args.push("-s", "debugging_trigger=" + opts.remoteProgram);
    }
    return args;
  }
}

/**
 * Official WinUAE, version 6.1 or later: Windows, Linux and macOS.
 * It is not bundled: the launch config must have the path of its executable.
 */
export class WinUAE6 extends Emulator {
  public defaultPort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        server.close(() =>
          address && typeof address === "object"
            ? resolve(address.port)
            : reject(new Error("No port available"))
        );
      });
    });
  }

  protected defaultBin(): string {
    return "";
  }

  protected env(): NodeJS.ProcessEnv {
    return process.env;
  }

  protected findBin(customBin?: string, prefix?: string): string {
    if (!customBin) {
      throw new Error(
        "emulatorBin is needed: the path of WinUAE 6.1 or later (https://www.winuae.net)"
      );
    }
    const bin = this.resolveAppBundle(customBin);
    if (!this.checkBin(bin, prefix)) {
      throw new Error(`WinUAE not found or not executable: '${bin}'`);
    }
    return bin;
  }

  /**
   * Path of the executable in a macOS application bundle
   */
  private resolveAppBundle(bin: string): string {
    if (!/\.app\/?$/i.test(bin) || !fs.existsSync(bin)) {
      return bin;
    }
    const dir = join(bin, "Contents", "MacOS");
    const name = fs.readdirSync(dir).find((f) => /^winuae$/i.test(f));
    if (!name) {
      throw new Error(`No WinUAE executable in '${dir}'`);
    }
    return join(dir, name);
  }

  protected runArgs(opts: RunOptions): string[] {
    const args: string[] = [];
    const option = (name: string, value: string) => {
      if (!opts.args.some((v) => v.startsWith(name + "="))) {
        args.push("-s", `${name}=${value}`);
      }
    };
    option("use_gui", "no");
    if (isWin) {
      option("win32.start_not_captured", "yes");
    }
    if (
      opts.mountDir &&
      !opts.args.some((v) => v.startsWith("filesystem") || v.match(/\.adf/i))
    ) {
      args.push("-s", "filesystem=rw,dh0:" + opts.mountDir);
    }
    return args;
  }

  protected debugArgs(opts: DebugOptions): string[] {
    return [
      "-s",
      "debugging_features=gdbserver",
      "-s",
      "gdb_port=" + opts.serverPort,
    ];
  }
}
