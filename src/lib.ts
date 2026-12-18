/**
 * Public programmatic API of the `skry` package (`import { computeScore } from "skry"`).
 *
 * Only what is exported here follows SemVer for library consumers: the scoring
 * engine, regression detection, check-output parsers, bisection and the
 * configuration types. Everything else under `src/` is internal to the CLI.
 * `etc/skry.api.md` is the checked-in API report; CI fails when it drifts.
 */
export { computeScore } from "./scoring/score";
export type { BreakdownItem, ScoreInput, ScoreResult } from "./scoring/score";
export { detectRegressions } from "./scoring/regressions";
export type { DetectedRegression } from "./scoring/regressions";
export { selectParsers } from "./checks/parsers";
export type { ParserSet } from "./checks/parsers";
export type { ParseResult } from "./checks/parsers/types";
export { bisectFirstBad } from "./bisect/bisect";
export { DEFAULT_CONFIG } from "./types";
export type {
  Check,
  CheckKind,
  CheckPhase,
  ChecksConfig,
  CiConfig,
  CostConfig,
  JudgeConfig,
  RegressionSeverity,
  ScoringConfig,
  SkryConfig,
} from "./types";
export { VERSION } from "./version";
