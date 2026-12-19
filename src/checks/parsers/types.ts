export interface ParseResult {
  passed: number;
  failed: number;
  total: number;
  coverage_pct: number | null;
  /**
   * Test parsers only: true when the output matched no format the parser
   * knows. The counts then say nothing about the tests (a non-zero exit is
   * recorded as one failure, so a crash never looks clean), and scoring treats
   * the result as missing data.
   */
  unparsed?: boolean;
}
