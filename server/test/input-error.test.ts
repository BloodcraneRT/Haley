import { expect, it } from "vitest";
import { z } from "zod";
import { inputError } from "../src/inputError.js";

it("shows our own wording as written, and names the field for zod's", () => {
  const schema = z.object({ name: z.string().refine((n) => n !== "system", "Haley uses that name herself. Choose another."), days: z.array(z.number()).max(1) });
  const message = (value: unknown) => inputError(schema.safeParse(value).error!);
  expect(message({ name: "system", days: [] })).toBe("Haley uses that name herself. Choose another.");
  expect(message({ name: 5, days: ["a"] })).toBe("name: Invalid input: expected string, received number\ndays.0: Invalid input: expected number, received string");
});
