import { DebugProtocol } from "@vscode/debugprotocol";
import { LaunchRequestArguments, UAEDebugSession } from "../src/debugSession";

class TestSession extends UAEDebugSession {
  public events: string[] = [];

  public sendEvent(event: DebugProtocol.Event) {
    this.events.push(event.event);
  }

  public launch(args: Partial<LaunchRequestArguments>) {
    return new Promise<DebugProtocol.Response>((resolve) => {
      this.sendResponse = resolve;
      this.launchRequest(
        { success: true } as DebugProtocol.LaunchResponse,
        args as LaunchRequestArguments
      );
    });
  }
}

describe("launch", () => {
  /** Uses Node.js as an emulator that stops at once */
  const launch = async (script: string) => {
    const session = new TestSession();
    const response = await session.launch({
      program: __filename,
      emulatorType: "winuae6",
      emulatorBin: process.execPath,
      emulatorArgs: ["-e", script, "--"],
    });
    return { session, response };
  };

  it("explains why the emulator stopped", async () => {
    const { session, response } = await launch(
      "console.error('libOpenGL.so.0: cannot open shared object file'); process.exitCode = 127"
    );
    expect(response.success).toBe(false);
    expect(response.message).toBe(
      "The emulator stopped during the launch, exit code 127: libOpenGL.so.0: cannot open shared object file"
    );
    expect(session.events.filter((e) => e === "terminated")).toHaveLength(1);
  });

  it("gives the exit code when there is no message", async () => {
    const { response } = await launch("process.exitCode = 3");
    expect(response.message).toBe(
      "The emulator stopped during the launch, exit code 3"
    );
  });
});
