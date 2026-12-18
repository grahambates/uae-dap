/**
 * Debugs a program in the real WinUAE, without VS Code.
 * Opt in with WINUAE6_BIN=<path of WinUAE 6.1 or later>: it uses the AROS ROM built in WinUAE.
 */
import { DebugClient } from "@vscode/debugadapter-testsupport";
import { DebugProtocol } from "@vscode/debugprotocol";
import { join } from "path";

const bin = process.env.WINUAE6_BIN;
const describeLive = bin ? describe : describe.skip;

describeLive("WinUAE 6.1 integration", () => {
  const dh0 = join(__dirname, "fixtures", "winuae6", "dh0");
  // The debug information of the program has a relative path
  const source = { path: "program.s", name: "program.s" };
  const LINE = {
    start: 7,
    bsr: 10,
    lea: 11,
    addCounter: 12,
    tst: 13,
    fault: 16,
    outer: 19,
    jsr: 20,
    nop: 21,
    inner: 24,
  };
  let dc: DebugClient;

  jest.setTimeout(60000);

  beforeEach(async () => {
    dc = new DebugClient(
      "node",
      join(__dirname, "..", "out", "src", "debugAdapter.js"),
      "amiga-assembly"
    );
    await dc.start();
  });

  afterEach(async () => {
    await dc.stop();
  });

  async function launch(
    stopOnEntry: boolean,
    breakpoints: DebugProtocol.SourceBreakpoint[] = []
  ) {
    const initialized = dc.waitForEvent("initialized", 60000);
    await dc.initializeRequest();
    const entry = stopOnEntry ? stopped("entry") : undefined;
    const launched = dc.launchRequest({
      program: join(dh0, "program"),
      emulatorType: "winuae6",
      emulatorBin: bin,
      emulatorArgs: ["-s", "quickstart=a500,1", "-s", "warp=true"],
      stopOnEntry,
    } as DebugProtocol.LaunchRequestArguments);
    await Promise.race([initialized, launched.then(() => initialized)]);
    await launched;
    await entry;
    if (breakpoints.length) {
      await setBreakpoints(breakpoints);
    }
    await dc.setExceptionBreakpointsRequest({ filters: ["all"] });
    await dc.configurationDoneRequest();
  }

  async function setBreakpoints(breakpoints: DebugProtocol.SourceBreakpoint[]) {
    const response = await dc.setBreakpointsRequest({ source, breakpoints });
    for (const bp of response.body.breakpoints) {
      expect(bp).toMatchObject({ verified: true });
    }
  }

  async function stopped(reason: string) {
    const event = await dc.waitForEvent("stopped", 60000);
    expect(event.body.reason).toBe(reason);
  }

  async function run(action: () => Promise<unknown>, reason: string) {
    const event = stopped(reason);
    await action();
    await event;
  }

  async function frames() {
    const { body } = await dc.stackTraceRequest({ threadId: 1 });
    return body.stackFrames;
  }

  async function line() {
    return (await frames())[0].line;
  }

  async function evaluate(expression: string) {
    const frameId = (await frames())[0].id;
    const { body } = await dc.evaluateRequest({
      expression,
      frameId,
      context: "watch",
    });
    return body.result;
  }

  const next = () => dc.nextRequest({ threadId: 1 });
  const stepIn = () => dc.stepInRequest({ threadId: 1 });
  const stepOut = () => dc.stepOutRequest({ threadId: 1 });
  const resume = () => dc.continueRequest({ threadId: 1 });

  it("stops on entry and steps", async () => {
    await launch(true);
    expect(await line()).toBe(LINE.start);
    const { body } = await dc.threadsRequest();
    expect(body.threads).toEqual([{ id: 1, name: "cpu" }]);

    await run(next, "step");
    await run(next, "step");
    expect(await line()).toBe(LINE.bsr);
    // Over the subroutine
    await run(next, "step");
    expect(await line()).toBe(LINE.lea);
    expect(parseInt(await evaluate("d2"))).toBe(1);
  });

  it("shows the callers and steps out", async () => {
    await launch(false, [{ line: LINE.inner }]);
    await stopped("breakpoint");
    const stack = await frames();
    expect(stack.slice(0, 3).map((f) => f.line)).toEqual([
      LINE.inner,
      LINE.jsr,
      LINE.bsr,
    ]);
    await run(stepOut, "step");
    expect(await line()).toBe(LINE.nop);
    await run(stepOut, "step");
    expect(await line()).toBe(LINE.lea);
    await run(next, "step");
    await run(next, "step");
    await run(next, "step");
    await run(next, "step");
    expect(await line()).toBe(LINE.bsr);
    await run(stepIn, "step");
    expect(await line()).toBe(LINE.outer);
    // A breakpoint in a subroutine stops a step over
    await run(next, "step");
    await run(next, "step");
    expect(await line()).toBe(LINE.inner);
  });

  it("disassembles around the PC as the Disassembly View asks", async () => {
    await launch(false, [{ line: LINE.inner }]);
    await stopped("breakpoint");
    const pc = (await frames())[0].instructionPointerReference as string;
    const disassemble = async (instructionOffset: number, count: number) => {
      const { body } = await dc.customRequest("disassemble", {
        memoryReference: pc,
        offset: 0,
        instructionOffset,
        instructionCount: count,
      });
      const instructions: DebugProtocol.DisassembledInstruction[] =
        body.instructions;
      expect(instructions).toHaveLength(count);
      return instructions;
    };
    const addresses = (instructions: DebugProtocol.DisassembledInstruction[]) =>
      instructions.map((i) => parseInt(i.address));

    // Opening the view: the instruction at index -instructionOffset is the one of the PC
    const around = await disassemble(-200, 400);
    expect(parseInt(around[200].address)).toBe(parseInt(pc));
    expect(around[200].line).toBe(LINE.inner);
    expect(around.slice(197, 200).map((i) => i.line)).toEqual([
      LINE.jsr,
      LINE.nop,
      LINE.nop + 1,
    ]);
    // The call targets the address of inner
    expect(around[197].instruction).toMatch(
      new RegExp(`\\$${parseInt(pc).toString(16)}\\b`)
    );
    const all = addresses(around);
    expect(all.every((a, i) => i === 0 || a > all[i - 1])).toBe(true);

    // Scrolling: the instructions just before and after the ones shown
    const before = addresses(await disassemble(-250, 50));
    expect(before[49]).toBeLessThan(all[0]);
    const after = addresses(await disassemble(200, 50));
    expect(after[0]).toBeGreaterThan(all[399]);
  });

  it("evaluates the conditions and changes breakpoints while running", async () => {
    await launch(false, [{ line: LINE.lea, condition: "d0 == 5" }]);
    await stopped("breakpoint");
    expect(parseInt(await evaluate("d0"))).toBe(5);
    await setBreakpoints([]);
    await resume();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const hit = stopped("breakpoint");
    await setBreakpoints([{ line: LINE.tst }]);
    await hit;
    expect(await line()).toBe(LINE.tst);
    // The same breakpoint again: the next loop
    const counter = parseInt(await evaluate("@(counter,2)"));
    await run(resume, "breakpoint");
    expect(parseInt(await evaluate("@(counter,2)"))).toBe(counter + 1);
  });

  it("pauses and continues", async () => {
    await launch(false);
    for (let i = 0; i < 5; i++) {
      await run(() => dc.pauseRequest({ threadId: 1 }), "pause");
      expect((await frames()).length).toBeGreaterThan(0);
      await resume();
    }
  });

  it("stops on a data breakpoint", async () => {
    await launch(true);
    const { body } = await dc.scopesRequest({
      frameId: (await frames())[0].id,
    });
    const symbols = body.scopes.find((s) => s.name === "Symbols");
    const info = await dc.dataBreakpointInfoRequest({
      variablesReference: symbols?.variablesReference,
      name: "counter",
    });
    const response = await dc.setDataBreakpointsRequest({
      breakpoints: [
        { dataId: info.body.dataId as string, accessType: "write" },
      ],
    });
    expect(response.body.breakpoints[0].verified).toBe(true);
    await run(resume, "data breakpoint");
    expect(await line()).toBe(LINE.tst);
  });

  it("stops on an exception at the faulty instruction", async () => {
    await launch(true);
    const address = parseInt(await evaluate("crash + 0"));
    const memoryReference = address.toString();
    await dc.customRequest("writeMemory", {
      memoryReference,
      data: Buffer.from([0, 1]).toString("base64"),
    });
    const read = await dc.customRequest("readMemory", {
      memoryReference,
      count: 2,
    });
    expect(read.body?.data).toBe(Buffer.from([0, 1]).toString("base64"));
    await run(resume, "exception");
    expect(await line()).toBe(LINE.fault);
    const { body } = await dc.customRequest("exceptionInfo", { threadId: 1 });
    expect(body.description).toMatch(
      /^Address error at \$[\da-f]+: read.* at \$1$/
    );
  });
});
