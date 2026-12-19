import {
  parseInvoiceDueDate,
  parseInvoiceFundingDeadline,
} from "../../src/utils/date.utils";

describe("invoice due-date normalization", () => {
  it("interprets date-only input as a UTC business date", () => {
    expect(parseInvoiceDueDate("2026-03-08").toISOString()).toBe("2026-03-08T00:00:00.000Z");
  });

  it("normalizes timestamps to their UTC business date across daylight-saving changes", () => {
    expect(parseInvoiceDueDate("2026-03-08T01:30:00-05:00").toISOString()).toBe(
      "2026-03-08T00:00:00.000Z"
    );
    expect(parseInvoiceDueDate("2026-03-08T03:30:00-04:00").toISOString()).toBe(
      "2026-03-08T00:00:00.000Z"
    );
    expect(parseInvoiceDueDate("2026-11-01T01:30:00-04:00").toISOString()).toBe(
      "2026-11-01T00:00:00.000Z"
    );
    expect(parseInvoiceDueDate("2026-11-01T01:30:00-05:00").toISOString()).toBe(
      "2026-11-01T00:00:00.000Z"
    );
  });

  it("converts offset timestamps to the correct UTC date when they cross midnight", () => {
    expect(parseInvoiceDueDate("2026-03-08T23:30:00-02:00").toISOString()).toBe(
      "2026-03-09T00:00:00.000Z"
    );
  });

  it.each([
    "2026-03-08T10:00:00+14:01",
    "2026-03-08T10:00:00+25:00",
    "2026-03-08T10:00:00+02:60",
    "2026-03-08T10:00:00",
  ])("rejects invalid or timezone-free timestamp %s", (value) => {
    expect(() => parseInvoiceDueDate(value)).toThrow();
    expect(() => parseInvoiceFundingDeadline(value)).toThrow();
  });

  it("treats a date-only funding deadline as the end of its UTC day", () => {
    expect(parseInvoiceFundingDeadline("2026-03-08").toISOString()).toBe(
      "2026-03-08T23:59:59.999Z"
    );
  });
});
