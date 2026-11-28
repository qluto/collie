import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findAgentBinary } from "../src/commands/doctor.ts";

/** A $SHELL that answers `-lic <script>` with `lines`, like a login shell would. */
function withFakeShell<T>(lines: string[], fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collie-doctor-"));
  const shell = path.join(dir, "fakesh");
  fs.writeFileSync(shell, `#!/bin/sh\n${lines.map((l) => `echo '${l}'`).join("\n")}\n`, { mode: 0o755 });
  const saved = process.env.SHELL;
  process.env.SHELL = shell;
  try {
    return fn(dir);
  } finally {
    process.env.SHELL = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("findAgentBinary", () => {
  // hermes is commonly a shell FUNCTION wrapping the binary: `command -v`
  // prints its name, and only the PATH lookup behind it names the file
  test("a function's bare name is skipped for the executable behind it", () => {
    const found = withFakeShell([], (dir) => {
      const bin = path.join(dir, "hermes");
      fs.writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
      fs.writeFileSync(path.join(dir, "fakesh"), `#!/bin/sh\necho "welcome from rc"\necho hermes\necho ${bin}\n`, { mode: 0o755 });
      return { got: findAgentBinary("hermes"), want: bin };
    });
    expect(found.got).toBe(found.want);
  });

  test("a path whose basename is not the binary is not trusted", () => {
    withFakeShell(["/usr/bin/true"], () => {
      expect(findAgentBinary("collie-no-such-agent-xyz")).toBeNull();
    });
  });
});
