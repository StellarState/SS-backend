import fs from "node:fs";
import path from "node:path";

describe("User entity uniqueness", () => {
  it("defines the User entity only under src/models/User.model.ts", () => {
    expect(fs.existsSync(path.resolve("src/entities/User.ts"))).toBe(false);
    expect(fs.existsSync(path.resolve("src/models/User.model.ts"))).toBe(true);
  });
});
