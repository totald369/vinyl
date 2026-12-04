import "./pretendard.generated.css";
import "./pretendard.css";

/**
 * The original 400–700 variable font, split into disjoint Unicode ranges.
 * Keep all ranges demand-loaded; preloading them would download the full font again.
 * Regenerate: python3 scripts/generate-pretendard-subsets.py
 */
export const pretendard = {
  className: "pretendard-font",
  variable: "pretendard-variable"
} as const;
