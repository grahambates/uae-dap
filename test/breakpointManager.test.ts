import BreakpointManager from "../src/breakpointManager";
import { GdbClient } from "../src/gdbClient";
import SourceMap from "../src/sourceMap";
import { DisassemblyManager } from "../src/disassembly";

describe("BreakpointManager", () => {
  it("removes a breakpoint that was set twice on a line", async () => {
    const set: number[] = [];
    const removed: number[] = [];
    const gdb = {
      setBreakpoint: async (address: number) => void set.push(address),
      removeBreakpoint: async (address: number) => void removed.push(address),
    };
    const sourceMap = {
      lookupSourceLine: (path: string, line: number) => ({
        path,
        line,
        address: line * 2,
      }),
    };
    const manager = new BreakpointManager(
      gdb as unknown as GdbClient,
      sourceMap as unknown as SourceMap,
      {} as DisassemblyManager,
      new Map()
    );
    const source = { path: "/program.s" };

    const breakpoints = await manager.setSourceBreakpoints(source, [
      { line: 4, column: 1 },
      { line: 4, column: 9 },
      { line: 5 },
    ]);
    expect(breakpoints.map((bp) => bp.verified)).toEqual([true, true, true]);
    await manager.setSourceBreakpoints(source, []);

    expect(set).toEqual([8, 10]);
    expect(removed).toEqual([8, 10]);
  });
});
