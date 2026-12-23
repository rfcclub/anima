import type { AgentTheme } from "../../types/agent-theme";

/**
 * Warm serif theme — warm gold / amber / cream, warm default.
 */
export const warmSerifTheme: AgentTheme = {
  colors: {
    primary: "#c8923c",
    secondary: "#f0d68e",
    accent: "#e8a838",
    background: "#1a1410",
    text: "#f5efe6",
  },
  fontStyle: "'Georgia', serif",
  defaultMood: "warm",
  portraitPosition: "center",
};
