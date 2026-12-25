import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/process.py", import.meta.url));

function py(code: string): string {
  return execFileSync("python3", ["-c", code], { encoding: "utf8" }).trim();
}

describe("process.py helpers", () => {
  it("sanitizes path segments so metadata cannot escape the music directory", () => {
    const out = py(`import importlib.util, json
spec = importlib.util.spec_from_file_location("proc", ${JSON.stringify(script)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
print(json.dumps([m.safe_segment("../../etc", "Unknown"), m.safe_segment("A/B\\\\C", "Unknown"), m.safe_segment("..", "Unknown"), m.safe_segment("Artist", "Unknown")]))
`);
    const values = JSON.parse(out) as string[];
    expect(values[0]).not.toContain("/");
    expect(values[0].startsWith(".")).toBe(false);
    expect(values[0]).not.toBe("..");
    expect(values[1]).not.toContain("/");
    expect(values[1]).not.toContain("\\");
    expect(values[2]).toBe("Unknown");
    expect(values[3]).toBe("Artist");
  });
});
