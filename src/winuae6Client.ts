import { logger } from "@vscode/debugadapter";
import { Mutex } from "async-mutex";
import { Socket } from "net";
import {
  BreakpointCode,
  DEFAULT_FRAME_INDEX,
  GdbClient,
  GdbError,
  HaltEvent,
  HaltSignal,
} from "./gdbClient";
import { Threads } from "./hardware";
import { REGISTER_A0_INDEX, REGISTER_PC_INDEX } from "./registers";

const REQUEST_TIMEOUT = 10000;
const CONNECT_TIMEOUT = 60000;
const CONNECT_INTERVAL = 50;
/** Largest memory read the server accepts */
const MAX_READ = 0x8000;
/** Bytes of stack searched for return addresses */
const STACK_SCAN_SIZE = 256;
const MAX_FRAMES = 16;
/** Exec node type of an AmigaDOS process */
const NT_PROCESS = 13;

const exceptionNames: Record<number, string> = {
  2: "Bus error",
  3: "Address error",
  4: "Illegal instruction",
  5: "Zero divide",
  6: "CHK instruction",
  7: "TRAPV instruction",
  8: "Privilege violation",
  9: "Trace",
  10: "Line 1010 emulator",
  11: "Line 1111 emulator",
};

interface PendingRequest {
  text: string;
  expected: RegExp;
  resolve: (message: string) => void;
  reject: (error: Error) => void;
}

interface StopWaiter {
  resolve: (halt: HaltEvent) => void;
  reject: (error: Error) => void;
}

/** A caller of the current function, found on the stack */
interface CallFrame {
  /** Address of the call instruction */
  pc: number;
  returnAddress: number;
}

interface MemoryRegion {
  address: number;
  size: number;
  type: string;
}

class ConnectionClosedError extends Error {
  constructor() {
    super("Connection closed by WinUAE");
  }
}

/**
 * Client for the GDB server built in WinUAE 6.1 and later.
 *
 * It differs from the servers of the patched emulators:
 * - guest state can only be accessed while the CPU is stopped
 * - Amiga specific operations are `monitor` commands, with hex encoded replies
 * - there is no copper thread and there are no trace frames
 * - the connection is closed when the Amiga is reset
 *
 * Protocol: https://github.com/tonioni/WinUAE/blob/master/README_unix.md#gdb-debugging
 */
export class WinUae6Client extends GdbClient {
  public readonly hasCopperThread = false;
  public readonly supportsRestart = false;

  private pending?: PendingRequest;
  private stopWaiters: StopWaiter[] = [];
  private interruptWaiter?: StopWaiter;
  /** Ignore the additional replies that an interrupt can cause */
  private draining = false;
  private haltMutex = new Mutex();
  private halted = false;
  private singleStepping = false;
  private connected = false;
  private started = false;
  private destroyed = false;

  /** Process of the program, when it was already running at the connection */
  private processAddress?: number;
  /** Number of users of each PC breakpoint: the server has a single one for an address */
  private pcBreakpoints = new Map<number, number>();
  private regions?: MemoryRegion[];
  private callFrames?: CallFrame[];
  private currentFrame = DEFAULT_FRAME_INDEX;

  // Connection:

  public async connect(host: string, port: number): Promise<void> {
    this.socket.destroy();
    const socket = new Socket();
    this.socket = socket;
    this.received = "";
    this.halted = false;
    this.draining = false;

    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
      // The server only listens on the IPv4 loopback
      socket.connect(port, host === "localhost" ? "127.0.0.1" : host);
    });
    this.connected = true;
    socket.on("error", (err) => logger.log(`[GDB] ${err.message}`));
    socket.on("data", this.handleData.bind(this));
    socket.on("close", () => this.handleClose());

    await this.request("QStartNoAckMode");
  }

  /**
   * Connect, and run until the entry point of the program.
   * A reset during the boot closes the connection: in that case start again.
   */
  public async start(
    host: string,
    port: number,
    remoteProgram: string
  ): Promise<void> {
    const name = baseName(remoteProgram);
    let deadline = Date.now() + CONNECT_TIMEOUT;
    while (!this.destroyed) {
      try {
        await this.connect(host, port);
        // The server stops the CPU when a client connects
        await this.runUntilStop("?");
        if (!(await this.selectRunningProcess(name))) {
          await this.monitor("process-break name " + name);
          logger.log(`[GDB] Waiting for program ${name}`);
          let halt: HaltEvent;
          do {
            halt = await this.runUntilStop("vCont;c:1");
          } while (!halt.entry);
        }
        this.started = true;
        return;
      } catch (err) {
        if (this.connected) {
          throw err;
        }
        if (err instanceof ConnectionClosedError) {
          deadline = Date.now() + CONNECT_TIMEOUT;
        } else if (Date.now() > deadline) {
          throw new Error(
            `Cannot connect to the WinUAE GDB server on port ${port}. WinUAE 6.1 or later is needed.`
          );
        }
        await new Promise((resolve) => setTimeout(resolve, CONNECT_INTERVAL));
      }
    }
    throw new ConnectionClosedError();
  }

  public destroy(): void {
    this.destroyed = true;
    super.destroy();
  }

  private handleClose() {
    this.connected = false;
    this.halted = false;
    const error = new ConnectionClosedError();
    this.pending?.reject(error);
    this.interruptWaiter?.reject(error);
    this.interruptWaiter = undefined;
    this.stopWaiters.splice(0).forEach((w) => w.reject(error));
    if (this.started && !this.destroyed) {
      this.sendEvent("output", "WinUAE was closed or the Amiga was reset");
      this.sendEvent("end");
    }
  }

  // Program:

  /**
   * Look for the program in the processes already running
   */
  private async selectRunningProcess(name: string): Promise<boolean> {
    this.processAddress = undefined;
    let tasks: { address: number; type: number }[];
    try {
      tasks = JSON.parse(await this.monitor("tasks")).tasks;
    } catch (err) {
      if (!this.connected) throw err;
      return false; // Exec is not initialized yet
    }
    for (const { address } of tasks.filter((t) => t.type === NT_PROCESS)) {
      try {
        const process = JSON.parse(
          await this.monitor("segments " + hex(address))
        );
        const names = [process.name, process.command].map((n) =>
          baseName(n ?? "").toLowerCase()
        );
        if (names.includes(name.toLowerCase())) {
          this.processAddress = address;
          return true;
        }
      } catch (err) {
        if (!this.connected) throw err;
        // This process has no segments
      }
    }
    return false;
  }

  public async getOffsets(): Promise<number[]> {
    const command =
      this.processAddress === undefined
        ? "segments"
        : "segments " + hex(this.processAddress);
    const { segments } = JSON.parse(await this.monitor(command));
    return segments.map(({ address }: { address: number }) => address);
  }

  // Breakpoints:

  public async setBreakpoint(
    address: number,
    type = BreakpointCode.SOFTWARE,
    size = 2
  ): Promise<void> {
    if (type > BreakpointCode.HARDWARE) {
      await this.whileHalted(() =>
        this.request(`Z${type},${hex(address)},${hex(size)}`)
      );
      return;
    }
    const count = this.pcBreakpoints.get(address) ?? 0;
    if (!count) {
      await this.whileHalted(() => this.request(`Z0,${hex(address)},2`));
    }
    this.pcBreakpoints.set(address, count + 1);
  }

  public async removeBreakpoint(
    address: number,
    type = BreakpointCode.SOFTWARE,
    size = 2
  ): Promise<void> {
    if (type > BreakpointCode.HARDWARE) {
      await this.whileHalted(() =>
        this.request(`z${type},${hex(address)},${hex(size)}`)
      );
      return;
    }
    const count = this.pcBreakpoints.get(address);
    if (!count) {
      return;
    }
    if (count > 1) {
      this.pcBreakpoints.set(address, count - 1);
      return;
    }
    this.pcBreakpoints.delete(address);
    await this.whileHalted(() => this.request(`z0,${hex(address)},2`));
  }

  public async setExceptionBreakpoint(exceptionMask: number): Promise<void> {
    // Vectors 0 and 1 are the reset values, not exceptions
    const mask = BigInt(exceptionMask) & ~BigInt(3);
    await this.whileHalted(() =>
      this.monitor("exception-mask " + mask.toString(16))
    );
  }

  // Navigation:

  public async pause(): Promise<void> {
    await this.haltMutex.runExclusive(async () => {
      if (!this.halted) {
        const halt = await this.interrupt();
        // A step can be waiting for the end of a subroutine
        if (this.stopWaiters.length) {
          this.dispatchStop(halt);
        }
      }
    });
  }

  public async continueExecution(): Promise<void> {
    this.resume("vCont;c:1");
  }

  public async stepIn(): Promise<void> {
    await this.runUntilStop("vCont;s:1");
  }

  public async stepToRange(
    _threadId: number,
    startAddress: number,
    endAddress: number
  ): Promise<void> {
    await this.runUntilStop(`vCont;r${hex(startAddress)},${hex(endAddress)}:1`);
  }

  /**
   * Step, running a subroutine call to its return. Breakpoints in the subroutine still stop.
   */
  public async stepOver(): Promise<void> {
    const pc = await this.readPc();
    const size = callSize(parseInt(await this.readMemory(pc, 2), 16));
    if (!size) {
      return this.stepIn();
    }
    const next = pc + size;
    const stackPointer = await this.readStackPointer();
    await this.setBreakpoint(next);
    try {
      let returned;
      do {
        await this.runUntilStop("vCont;c:1");
        // Go on when it is the return of a recursive call
        returned =
          (await this.readPc()) !== next ||
          (await this.readStackPointer()) >= stackPointer;
      } while (!returned);
    } finally {
      if (this.connected) {
        await this.removeBreakpoint(next);
      }
    }
  }

  public async stopOnEntry(): Promise<void> {
    // Already stopped there
  }

  public getStepOutAddresses(framePc: number): number[] {
    const frame = this.callFrames?.find(({ pc }) => pc === framePc);
    return frame ? [frame.returnAddress] : [];
  }

  public async getHaltStatus(): Promise<HaltEvent | null> {
    return this.halted ? this.haltStatus ?? null : null;
  }

  public async getHaltDescription(): Promise<string | undefined> {
    const halt = await this.getHaltStatus();
    if (halt?.exception === undefined) {
      return halt?.label;
    }
    const { last } = JSON.parse(await this.monitor("exception"));
    let description = `${halt.label} at $${hex(last.instruction_pc)}`;
    if (last.memory_fault) {
      const { access, address, size } = last.memory_fault;
      const sizeInfo = size ? ` of ${size} bytes` : "";
      description += `: ${access}${sizeInfo} at $${hex(address)}`;
    }
    return description;
  }

  // Memory:

  public async readMemory(address: number, length: number): Promise<string> {
    let result = "";
    for (let offset = 0; offset < length; offset += MAX_READ) {
      const size = Math.min(MAX_READ, length - offset);
      result += await this.request(
        `m${hex(address + offset)},${hex(size)}`,
        /^[\da-f]+$/i
      );
    }
    return result;
  }

  // Registers:

  public async getRegisters(threadId?: number | null): Promise<number[]> {
    if (threadId === Threads.COPPER) {
      throw new Error("WinUAE does not expose the copper");
    }
    const data = await this.request("g", /^[\da-f]+$/i);
    const registers = (data.match(/.{8}/g) ?? []).map((v) => parseInt(v, 16));
    registers[REGISTER_PC_INDEX] =
      this.framePc() ?? registers[REGISTER_PC_INDEX];
    return registers;
  }

  public async getRegister(regIdx: number): Promise<number> {
    if (regIdx === REGISTER_PC_INDEX) {
      return this.framePc() ?? this.readPc();
    }
    return this.readRegister(regIdx);
  }

  public async setRegister(regIdx: number, value: number): Promise<void> {
    this.callFrames = undefined;
    await this.request(
      `P${hex(regIdx)}=${(value >>> 0).toString(16).padStart(8, "0")}`
    );
  }

  private async readRegister(regIdx: number): Promise<number> {
    return parseInt(await this.request("p" + hex(regIdx), /^[\da-f]{8}$/i), 16);
  }

  private readPc(): Promise<number> {
    return this.readRegister(REGISTER_PC_INDEX);
  }

  private readStackPointer(): Promise<number> {
    return this.readRegister(REGISTER_A0_INDEX + 7);
  }

  // Stack frames:

  public async getFramesCount(): Promise<number> {
    if (!this.callFrames) {
      this.callFrames = await this.findCallFrames();
    }
    return this.callFrames.length;
  }

  public async selectFrame(frameIndex: number): Promise<number> {
    const valid = frameIndex >= 0 && frameIndex < (await this.getFramesCount());
    this.currentFrame = valid ? frameIndex : DEFAULT_FRAME_INDEX;
    return this.currentFrame;
  }

  /**
   * PC of the selected frame, when it is not the PC register
   */
  private framePc(): number | undefined {
    if (this.currentFrame !== DEFAULT_FRAME_INDEX && this.callFrames) {
      // The frame with the highest index is the most recent
      const index = this.callFrames.length - 1 - this.currentFrame;
      return this.callFrames[index]?.pc;
    }
    // The CPU is already at the exception handler: show the instruction that caused it
    return this.halted ? this.haltStatus?.faultPc : undefined;
  }

  /**
   * The server has no call stack: look on the stack for addresses that follow a call instruction.
   */
  private async findCallFrames(): Promise<CallFrame[]> {
    const frames: CallFrame[] = [];
    const stackPointer = await this.readStackPointer();
    const region = await this.findRegion(stackPointer);
    if (!region || stackPointer & 1) {
      return frames;
    }
    const size = Math.min(
      STACK_SCAN_SIZE,
      region.address + region.size - stackPointer
    );
    const stack = Buffer.from(await this.readMemory(stackPointer, size), "hex");
    let offset = 0;
    while (offset + 4 <= stack.length && frames.length < MAX_FRAMES) {
      const returnAddress = stack.readUInt32BE(offset);
      const pc = await this.findCallBefore(returnAddress);
      if (pc !== undefined) {
        frames.push({ pc, returnAddress });
      }
      offset += pc !== undefined ? 4 : 2;
    }
    return frames;
  }

  private async findCallBefore(address: number): Promise<number | undefined> {
    if (address & 1 || address < 0x100) {
      return undefined;
    }
    const region = await this.findRegion(address - 6);
    if (!region || address > region.address + region.size) {
      return undefined;
    }
    let code: Buffer;
    try {
      code = Buffer.from(await this.readMemory(address - 6, 6), "hex");
    } catch (err) {
      if (!this.connected) throw err;
      return undefined; // The map contains mirrors that are not readable
    }
    const size = [6, 4, 2].find(
      (s) => callSize(code.readUInt16BE(6 - s)) === s
    );
    return size && address - size;
  }

  private async findRegion(address: number): Promise<MemoryRegion | undefined> {
    if (!this.regions) {
      const { regions } = JSON.parse(await this.monitor("memory-map"));
      this.regions = (regions as MemoryRegion[]).filter((r) => r.type !== "io");
    }
    return this.regions.find(
      (r) => address >= r.address && address < r.address + r.size
    );
  }

  // Commands:

  public async monitor(command: string): Promise<string> {
    const response = await this.request(
      "qRcmd," + Buffer.from(command, "latin1").toString("hex"),
      /./
    );
    return response === "OK" ? "" : Buffer.from(response, "hex").toString();
  }

  public async consoleCommand(command: string): Promise<string> {
    // These change the execution state without the adapter knowing it
    if (/^(step-over|checkpoint)\b/.test(command)) {
      throw new Error(`Command '${command}' is not available here`);
    }
    return (await this.monitor(command)) + "\n";
  }

  // Execution state:

  private resume(command: string): void {
    if (!this.connected) {
      throw new ConnectionClosedError();
    }
    if (!this.halted) {
      throw new Error("The program is already running");
    }
    this.halted = false;
    this.haltStatus = undefined;
    this.callFrames = undefined;
    this.currentFrame = DEFAULT_FRAME_INDEX;
    this.singleStepping = !command.startsWith("vCont;c");
    this.send(command);
  }

  private runUntilStop(command: string): Promise<HaltEvent> {
    return new Promise((resolve, reject) => {
      if (command === "?") {
        this.send(command);
      } else {
        this.resume(command);
      }
      this.stopWaiters.push({ resolve, reject });
    });
  }

  /**
   * Stop the CPU. A breakpoint can be hit at the same time, in that case there are two replies:
   * the second is ignored, it arrives before the reply to the next request.
   */
  private async interrupt(): Promise<HaltEvent> {
    const stopped = new Promise<HaltEvent>((resolve, reject) => {
      this.interruptWaiter = { resolve, reject };
    });
    this.draining = true;
    try {
      this.socket.write("\x03");
      const halt = await stopped;
      await this.request("qC", /^QC/);
      return halt;
    } finally {
      this.draining = false;
    }
  }

  /**
   * The server refuses most requests while the CPU is running: stop it for the time of a request.
   */
  private async whileHalted<T>(cb: () => Promise<T>): Promise<T> {
    return this.haltMutex.runExclusive(async () => {
      if (this.halted) {
        return cb();
      }
      const halt = await this.interrupt();
      // The CPU could have stopped by itself just before
      const ownStop =
        halt.exception !== undefined ||
        halt.watchAddress !== undefined ||
        this.singleStepping ||
        this.pcBreakpoints.has(await this.readPc());
      try {
        return await cb();
      } finally {
        if (ownStop) {
          this.dispatchStop(halt);
        } else if (this.connected) {
          this.resume("vCont;c:1");
        }
      }
    });
  }

  private dispatchStop(halt: HaltEvent) {
    const waiters = this.stopWaiters.splice(0);
    if (waiters.length) {
      waiters.forEach((w) => w.resolve(halt));
    } else {
      this.sendEvent("stop", halt);
    }
  }

  // Packets:

  protected handleMessage(message: string): void {
    logger.log(`[GDB] <-- ${message}`);
    // No other reply starts with S or T
    if (/^[ST][\da-f]{2}/.test(message)) {
      this.handleStopReply(message);
      return;
    }
    const pending = this.pending;
    if (!pending) {
      logger.log(`[GDB] unexpected reply`);
    } else if (message === "") {
      pending.reject(new Error("Command not supported by this WinUAE version"));
    } else if (message === "E16") {
      pending.reject(new Error("Not available while the program is running"));
    } else if (/^E\d\d$/.test(message)) {
      pending.reject(new GdbError(message));
    } else if (pending.expected.test(message)) {
      pending.resolve(message);
    } else {
      pending.reject(new Error(`Unexpected reply to '${pending.text}'`));
    }
  }

  private handleStopReply(message: string): void {
    if (this.draining && !this.interruptWaiter) {
      return;
    }
    const halt = this.parseHaltStatus(message);
    this.halted = true;
    this.haltStatus = halt;
    if (this.interruptWaiter) {
      this.interruptWaiter.resolve(halt);
      this.interruptWaiter = undefined;
    } else {
      this.dispatchStop(halt);
    }
  }

  protected parseHaltStatus(message: string): HaltEvent {
    const field = (name: string) => {
      const match = message.match(new RegExp(name + ":([\\da-f]+)", "i"));
      return match ? parseInt(match[1], 16) : undefined;
    };
    const exception = field("winuae-exception");
    if (exception !== undefined) {
      return {
        signal: parseInt(message.substring(1, 3), 16) as HaltSignal,
        label: exceptionNames[exception] ?? `Exception vector ${exception}`,
        exception,
        faultPc: field("winuae-faultpc"),
      };
    }
    return {
      // Breakpoints, steps and interrupts all have the same reply: S05
      signal: HaltSignal.TRAP,
      label: "Trace/breakpoint trap",
      watchAddress: field("watch"),
      entry: field("winuae-entry") !== undefined,
    };
  }

  protected async request(text: string, expected = /^OK$/): Promise<string> {
    return this.requestMutex.runExclusive(
      () =>
        new Promise<string>((resolve, reject) => {
          if (!this.connected) {
            reject(new ConnectionClosedError());
            return;
          }
          const settle = () => {
            clearTimeout(timeout);
            this.pending = undefined;
          };
          const timeout = setTimeout(() => {
            settle();
            reject(new Error("Request timeout"));
          }, REQUEST_TIMEOUT);
          this.pending = {
            text,
            expected,
            resolve: (message) => {
              settle();
              resolve(message);
            },
            reject: (error) => {
              settle();
              reject(error);
            },
          };
          this.send(text);
        })
    );
  }
}

/**
 * Size of a call instruction from its first word, undefined for the other instructions
 */
export function callSize(opcode: number): number | undefined {
  // BSR
  if (opcode >> 8 === 0x61) {
    const displacement = opcode & 0xff;
    if (displacement === 0) return 4;
    if (displacement === 0xff) return 6;
    return displacement & 1 ? undefined : 2;
  }
  // JSR
  if (opcode >> 6 === 0x4e80 >> 6) {
    const mode = (opcode >> 3) & 7;
    const register = opcode & 7;
    if (mode === 2) return 2; // (An)
    if (mode === 5 || mode === 6) return 4; // d16(An), d8(An,Xn)
    if (mode === 7 && register === 1) return 6; // xxx.L
    if (mode === 7 && register <= 3) return 4; // xxx.W, d16(PC), d8(PC,Xn)
  }
  return undefined;
}

function baseName(amigaPath: string): string {
  return amigaPath.replace(/^.*[:/]/, "");
}

const hex = (n: number) => n.toString(16);
