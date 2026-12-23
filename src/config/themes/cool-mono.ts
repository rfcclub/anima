import type { AgentTheme } from "../../types/agent-theme";

/**
 * Cool monochrome theme — steel blue / silver, monospace-leaning, cool default.
 */
export const coolMonoTheme: AgentTheme = {
  colors: {
    primary: "#4a6fa5",
    secondary: "#a0b4c8",
    accent: "#7eb8da",
    background: "#0d1117",
    text: "#e6edf3",
  },
  fontStyle: "'Courier New', monospace",
  defaultMood: "cool",
  portraitPosition: "center",
};
