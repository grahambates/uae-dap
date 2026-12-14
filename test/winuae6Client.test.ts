import { createServer, Server, Socket, AddressInfo } from "net";
import { getMountDir } from "../src/debugSession";
import { HaltEvent } from "../src/gdbClient";
import { callSize, WinUae6Client } from "../src/winuae6Client";

const toHex = (text: string) => Buffer.from(text).toString("hex");
const ENTRY = "T05winuae-entry:00001000;11:00002000;";

/**
 * Replies like the GDB server of WinUAE 6.1
 */
class FakeServer {
  public requests: string[] = [];
  public halted = true;
  public registers = new Map<string, string>([["11", "00002000"]]);
  /** Called when the execution continues */
  public onContinue: () => void = () => undefined;
  public onInterrupt: () => void = () => this.stop("S05");
  public monitor: Record<string, string> = {};
  public memory: Record<string, string> = {};
  public connections = 0;
  private server: Server;
  private socket?: Socket;

  constructor() {
    this.server = createServer((socket) => {
      this.socket = socket;
      this.connections++;
      this.halted = true;
      socket.on("error", () => undefined);
      socket.on("data", (data) => this.receive(data.toString("latin1")));
    });
  }

  public listen(): Promise<number> {
    return new Promise((resolve) =>
      this.server.listen(0, "127.0.0.1", () =>
        resolve((this.server.address() as AddressInfo).port)
      )
    );
  }

  public close() {
    this.reset();
    this.server.close();
  }

  public reset() {
    this.socket?.destroy();
  }

  public stop(reason: string) {
    this.halted = true;
    this.reply(reason);
  }

  public reply(text: string) {
    const sum = [...text].reduce((acc, c) => acc + c.charCodeAt(0), 0) & 255;
    this.write(`$${text}#${sum.toString(16).padStart(2, "0")}`);
  }

  public write(data: string) {
    this.socket?.write(data);
  }

  private receive(data: string) {
    // eslint-disable-next-line no-control-regex
    for (const [part, text] of data.matchAll(/\$([^#]*)#..|\x03/g)) {
      if (part === "\x03") {
        this.onInterrupt();
      } else {
        this.requests.push(text);
        this.handle(text);
      }
    }
  }

  private handle(text: string) {
    if (text === "QStartNoAckMode") return this.reply("OK");
    if (text === "?") return this.reply("S05");
    if (text === "qC") return this.reply("QC1");
    if (!this.halted) return this.reply("E16");
    if (text.startsWith("vCont;")) {
      this.halted = false;
      return this.onContinue();
    }
    if (text.startsWith("qRcmd,")) {
      const command = Buffer.from(text.substring(6), "hex").toString();
      const result = this.monitor[command];
      if (result !== undefined) return this.reply(toHex(result));
      return this.reply(/^(process|exception)-/.test(command) ? "OK" : "");
    }
    if (text[0] === "p") {
      return this.reply(this.registers.get(text.substring(1)) ?? "00000000");
    }
    if (text[0] === "m") return this.reply(this.memory[text] ?? "E01");
    if (/^[zZ]\d,[\da-f]+,[\da-f]+$/.test(text)) return this.reply("OK");
    this.reply("");
  }
}

describe("WinUae6Client", () => {
  let server: FakeServer;
  let client: WinUae6Client;
  let port: number;
  let stops: HaltEvent[];

  beforeEach(async () => {
    server = new FakeServer();
    port = await server.listen();
    client = new WinUae6Client();
    stops = [];
    client.on("stop", (halt) => stops.push(halt));
  });

  afterEach(() => {
    client.destroy();
    server.close();
  });

  async function start() {
    server.onContinue = () => server.stop(ENTRY);
    await client.start("localhost", port, "SYS:dir/program");
    server.onContinue = () => undefined;
    server.requests = [];
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  it("runs to the entry of the program", async () => {
    server.monitor["segments"] = JSON.stringify({
      segments: [{ address: 0x2000 }, { address: 0x3000 }],
    });
    server.onContinue = () => server.stop(ENTRY);
    await client.start("localhost", port, "SYS:dir/program");
    expect(server.requests).toContain(
      "qRcmd," + toHex("process-break name program")
    );
    expect(await client.getOffsets()).toEqual([0x2000, 0x3000]);
  });

  it("finds a program already running", async () => {
    server.monitor["tasks"] = JSON.stringify({
      tasks: [
        { address: 0x100, type: 1 },
        { address: 0x200, type: 13 },
        { address: 0x300, type: 13 },
      ],
    });
    server.monitor["segments 300"] = JSON.stringify({
      name: "Initial CLI",
      command: "sys:Program",
      segments: [{ address: 0x2000 }],
    });
    await client.start("localhost", port, "SYS:program");
    expect(await client.getOffsets()).toEqual([0x2000]);
    expect(server.requests.some((r) => r.startsWith("vCont"))).toBe(false);
  });

  it("connects again after a reset during the boot", async () => {
    server.onContinue = () => {
      server.onContinue = () => server.stop(ENTRY);
      server.reset();
    };
    await client.start("localhost", port, "SYS:program");
    expect(server.connections).toBe(2);
  });

  it("ends the session at a reset once started", async () => {
    await start();
    const ended = new Promise<void>((resolve) => client.on("end", resolve));
    server.reset();
    await expect(ended).resolves.toBeUndefined();
  });

  it("rejects at once a request that is not supported", async () => {
    await start();
    await expect(client.monitor("unknown")).rejects.toThrow("not supported");
  });

  it("assembles the packets", async () => {
    await start();
    server.onContinue = () => {
      server.halted = true;
      server.write("$T05watch:00c2");
      setTimeout(() => server.write("01ca;winuae-source:00000004;#8"), 5);
      setTimeout(() => server.write("3"), 10);
    };
    await client.continueExecution();
    await settle();
    expect(stops).toMatchObject([{ watchAddress: 0xc201ca }]);
  });

  it("reads the exceptions", async () => {
    await start();
    server.onContinue = () =>
      server.stop(
        "T0awinuae-exception:03;winuae-faultpc:00002010;11:00f80000;"
      );
    await client.continueExecution();
    await settle();
    expect(stops).toMatchObject([{ exception: 3, label: "Address error" }]);
    // The PC register is the one of the handler
    expect(await client.getRegister(17)).toBe(0x2010);
    server.monitor["exception"] = JSON.stringify({
      last: {
        instruction_pc: 0x2010,
        memory_fault: { address: 1, access: "read", size: 2 },
      },
    });
    expect(await client.getHaltDescription()).toBe(
      "Address error at $2010: read of 2 bytes at $1"
    );
  });

  it("stops the CPU to set a breakpoint while running", async () => {
    await start();
    await client.continueExecution();
    await client.setBreakpoint(0x2002);
    await settle();
    expect(server.requests).toEqual([
      "vCont;c:1",
      "qC",
      "p11",
      "Z0,2002,2",
      "vCont;c:1",
    ]);
    expect(server.halted).toBe(false);
    expect(stops).toEqual([]);
  });

  it("keeps a stop that happens while setting a breakpoint", async () => {
    await start();
    await client.setBreakpoint(0x2000);
    await client.continueExecution();
    // The breakpoint is hit just before the interrupt: the server replies twice
    server.onInterrupt = () => {
      server.stop("S05");
      server.reply("S05");
    };
    await client.setBreakpoint(0x2002);
    await settle();
    expect(server.halted).toBe(true);
    expect(stops.length).toBe(1);
  });

  it("removes a shared breakpoint with its last user", async () => {
    await start();
    await client.setBreakpoint(0x2002);
    await client.setBreakpoint(0x2002);
    await client.removeBreakpoint(0x2002);
    expect(server.requests).toEqual(["Z0,2002,2"]);
    await client.removeBreakpoint(0x2002);
    expect(server.requests).toEqual(["Z0,2002,2", "z0,2002,2"]);
  });

  it("does not stop on the vectors 0 and 1", async () => {
    await start();
    await client.setExceptionBreakpoint(0b111111);
    expect(server.requests).toEqual(["qRcmd," + toHex("exception-mask 3c")]);
  });

  it("rejects the requests that are not possible while running", async () => {
    await start();
    await client.continueExecution();
    await expect(client.readMemory(0, 4)).rejects.toThrow("running");
    await expect(client.continueExecution()).rejects.toThrow("running");
  });
});

describe("callSize", () => {
  it.each([
    [0x6104, 2], // bsr.b
    [0x6100, 4], // bsr.w
    [0x61ff, 6], // bsr.l
    [0x4e90, 2], // jsr (a0)
    [0x4eae, 4], // jsr d16(a6)
    [0x4eb9, 6], // jsr xxx.l
    [0x4eba, 4], // jsr d16(pc)
    [0x4ed0, undefined], // jmp (a0)
    [0x4e75, undefined], // rts
    [0x6004, undefined], // bra.b
  ])("%p", (opcode, size) => {
    expect(callSize(opcode)).toBe(size);
  });
});

describe("getMountDir", () => {
  it.each([
    ["C:\\prj\\uae\\dh0\\prog", "SYS:prog", "C:/prj/uae/dh0/"],
    ["/prog/uae/dh0/prog", "SYS:prog", "/prog/uae/dh0/"],
    ["/prj/dh0/c/prog", "SYS:C/prog", "/prj/dh0/"],
    ["/prj/build/prog.exe", "SYS:prog", "/prj/build"],
  ])("%p as %p", (program, remote, expected) => {
    expect(getMountDir(program, remote)).toBe(expected);
  });
});
