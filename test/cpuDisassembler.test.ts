import * as path from "path";
import { disassemble } from "../src/disassembly/cpuDisassembler";

// Set to a script that the child processes load first
let mockPreload: string | undefined;
jest.mock("child_process", () => {
  const actual = jest.requireActual("child_process");
  return {
    ...actual,
    fork: (modulePath: string, args: string[], options: object) =>
      actual.fork(
        modulePath,
        args,
        mockPreload
          ? {
              ...options,
              env: {
                ...process.env,
                NODE_OPTIONS: `--require "${mockPreload}"`,
              },
            }
          : options
      ),
  };
});

describe("cpuDisassembler", () => {
  it("gives the addresses of the instructions and the targets of the branches", async () => {
    // bsr.w +$1e / nop / rts
    const { instructions } = await disassemble("6100001e4e714e75", 0xc0bb38);
    expect(instructions.map((i) => [i.address, i.instruction])).toEqual([
      ["0x00c0bb38", "bsr.w     $c0bb58"],
      ["0x00c0bb3c", "nop"],
      ["0x00c0bb3e", "rts"],
    ]);
    expect(instructions[0].instructionBytes).toBe("61 00 00 1e");
  });

  it("disassembles the instructions after words that are not one", async () => {
    // ori.b #$14,a2 does not exist: cstool stops there without its SKIPDATA mode
    const { instructions, code } = await disassemble("000a00144e71ffff4e75");
    expect(instructions.map((i) => [i.address, i.instruction])).toEqual([
      ["0x00000000", "dc.w      $000a"],
      ["0x00000002", "ori.b     #$71, (a4)"],
      ["0x00000006", "dc.w      $ffff"],
      ["0x00000008", "rts"],
    ]);
    expect(code.split("\n")[3]).toBe(" 8  4e 75  rts\t");
  });

  it("disassembles a whole buffer of data", async () => {
    const { instructions } = await disassemble("000a".repeat(100));
    expect(instructions).toHaveLength(100);
    expect(instructions[99].address).toBe("0x000000c6");
  });

  describe("when the host writes errors of its own on stderr", () => {
    afterEach(() => (mockPreload = undefined));

    it("still disassembles the instructions", async () => {
      // The child process writes on stderr as one of Electron (VS Code) does
      // NODE_OPTIONS drops the backslashes of a Windows path
      mockPreload = path
        .join(__dirname, "fixtures", "electronStderr.js")
        .replace(/\\/g, "/");
      // movea.l $4.w,a6 / moveq #0,d0
      const { instructions } = await disassemble("2c7800047000");
      expect(instructions.map((i) => i.instruction)).toEqual([
        "movea.l   $4.w, a6",
        "moveq     #$0, d0",
      ]);
    });
  });
});
