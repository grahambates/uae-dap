import * as cp from "child_process";
import * as path from "path";
import { DebugProtocol } from "@vscode/debugprotocol";
import { formatHexadecimal, splitLines } from "../utils/strings";
import { findWasmDir } from "../utils/files";

/**
 * Disassemble a buffer into CPU instructions
 *
 * The bytes that are not an instruction are a dc.w: cstool skips them (SKIPDATA mode), and if it
 * still stops, the disassembly goes on after them, so that the whole buffer is disassembled.
 */
export async function disassemble(
  buffer: string,
  startAddress = 0
): Promise<DisassembledOutput> {
  const size = Math.floor(buffer.length / 2);
  const instructions: DebugProtocol.DisassembledInstruction[] = [];
  const codeLines: string[] = [];
  let offset = 0;
  while (offset < size) {
    let lines: CodeLine[] = [];
    try {
      const address = startAddress + offset;
      lines = parseCode(
        await runCstool(buffer.substring(offset * 2), address),
        address
      );
    } catch (err) {
      // Nothing could be disassembled at offset
      if (offset === 0 && size < 2) {
        throw err;
      }
    }
    for (const line of lines) {
      addLine(offset + line.offset, line.bytes, line.text);
    }
    const last = lines[lines.length - 1];
    offset = last ? offset + last.offset + last.size : offset;
    if (size - offset < 2) {
      break;
    }
    // A word that cstool cannot disassemble
    const word = buffer.substring(offset * 2, offset * 2 + 4).toLowerCase();
    addLine(
      offset,
      `${word.substring(0, 2)} ${word.substring(2)}`,
      `dc.w\t$${word}`
    );
    offset += 2;
  }
  // As the output of cstool, each line ends with a new line
  const code = codeLines.map((l) => l + "\n").join("");
  return { instructions, code };

  function addLine(lineOffset: number, bytes: string, text: string) {
    const [mnemonic, operands] = text.split("\t");
    instructions.push({
      address: formatHexadecimal(startAddress + lineOffset),
      instruction: operands ? mnemonic.padEnd(10) + operands : mnemonic,
      line: instructions.length,
      instructionBytes: bytes,
      column: 0,
    });
    codeLines.push(`${lineOffset.toString(16).padStart(2)}  ${bytes}  ${text}`);
  }
}

export interface DisassembledOutput {
  instructions: DebugProtocol.DisassembledInstruction[];
  code: string;
}

interface CodeLine {
  /** Offset in bytes from the start of the disassembled buffer */
  offset: number;
  /** Bytes in hexadecimal, separated by spaces */
  bytes: string;
  size: number;
  /** Mnemonic, then a tab and the operands if any */
  text: string;
}

/** Disassembles the buffer at address: the targets of the branches are addresses */
function runCstool(buffer: string, address: number): Promise<string> {
  const wasmPath = path.join(findWasmDir(), "cstool");
  const proc = cp.fork(wasmPath, ["-s", "m68k", buffer, address.toString(16)], {
    stdio: "pipe",
    // Prevent the child process from also being started in inspect mode
    // See https://github.com/nodejs/node/issues/14325
    execArgv: [],
  });

  // Only stdout holds the code: when the host is Electron (VS Code), stderr also gets its own
  // messages, such as "[...:ERROR:...crashpad...] CreateFile: ...", that are not errors of cstool.
  let code = "";
  let errors = "";
  proc.stdout?.on("data", (data) => (code += data));
  proc.stderr?.on("data", (data) => (errors += data));

  return new Promise((resolve, reject) => {
    proc.on("exit", (exitCode) =>
      exitCode !== 0 || /^ERROR:/m.test(errors) || /^ERROR:/m.test(code)
        ? reject(errors || code)
        : resolve(code)
    );
    proc.on("error", (err) => reject(errors || err.message));
  });
}

/** Lines of cstool: "<address>  <bytes>  <mnemonic>\t<operands>", the offsets from address */
function parseCode(code: string, address: number): CodeLine[] {
  const lines: CodeLine[] = [];
  for (const l of splitLines(code)) {
    const elms = l.trimStart().split("  ");
    if (elms.length > 2) {
      const bytes = elms[1].trim();
      const size = bytes.split(" ").length;
      // The text is kept as cstool gives it, with the tab after a mnemonic without operands
      let text = elms.slice(2).join("  ");
      if (text.startsWith(".byte")) {
        // Data skipped by cstool
        const data = bytes.replace(/ /g, "");
        text = `${size === 2 ? "dc.w" : "dc.b"}\t$${data}`;
      }
      const offset = parseInt(elms[0], 16) - address;
      lines.push({ offset, bytes, size, text });
    }
  }
  return lines;
}
