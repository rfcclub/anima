import { test, expect } from "bun:test";
import type { AgentMood } from "../src/types/agent-response";
import type { AgentTheme } from "../src/types/agent-theme";
import { coolMonoTheme } from "../src/config/themes/cool-mono";
import { warmSerifTheme } from "../src/config/themes/warm-serif";

test("AgentTheme type has required fields", () => {
  const theme: AgentTheme = {
    colors: { primary: "#000", secondary: "#fff", accent: "#e00", background: "#111", text: "#eee" },
    fontStyle: "sans-serif",
    defaultMood: "cool",
    portraitPosition: "center",
  };
  expect(theme.colors.primary).toBe("#000");
  expect(theme.defaultMood).toBe("cool");
});

test("cool mono theme is steel blue / silver with cool default", () => {
  expect(coolMonoTheme.defaultMood).toBe("cool");
  expect(coolMonoTheme.colors.primary).toBe("#4a6fa5");
  expect(coolMonoTheme.colors.secondary).toBe("#a0b4c8");
  expect(coolMonoTheme.portraitPosition).toBe("center");
});

test("cool mono theme has all required color fields", () => {
  const requiredColors = ["primary", "secondary", "accent", "background", "text"];
  for (const color of requiredColors) {
    expect(coolMonoTheme.colors).toHaveProperty(color);
    expect(typeof coolMonoTheme.colors[color as keyof typeof coolMonoTheme.colors]).toBe("string");
  }
});

test("warm serif theme is warm gold / amber with warm default", () => {
  expect(warmSerifTheme.defaultMood).toBe("warm");
  expect(warmSerifTheme.colors.primary).toBe("#c8923c");
  expect(warmSerifTheme.colors.secondary).toBe("#f0d68e");
  expect(warmSerifTheme.portraitPosition).toBe("center");
});

test("warm serif theme has all required color fields", () => {
  const requiredColors = ["primary", "secondary", "accent", "background", "text"];
  for (const color of requiredColors) {
    expect(warmSerifTheme.colors).toHaveProperty(color);
    expect(typeof warmSerifTheme.colors[color as keyof typeof warmSerifTheme.colors]).toBe("string");
  }
});

test("AgentMood type is imported from agent-response, not duplicated", () => {
  // AgentMood should be a single definition shared across the codebase
  const validMoods: AgentMood[] = ["warm", "cool", "dark", "bright", "neutral"];
  expect(validMoods).toHaveLength(5);
  // AgentTheme.defaultMood uses AgentMood type, ensuring type consistency
  const theme: AgentTheme = {
    colors: { primary: "#000", secondary: "#fff", accent: "#e00", background: "#111", text: "#eee" },
    fontStyle: "sans-serif",
    defaultMood: "warm",
    portraitPosition: "center",
  };
  expect(theme.defaultMood).toBe("warm");
});

test("themes can be applied as CSS custom properties", () => {
  const cssVars = (theme: AgentTheme): Record<string, string> => ({
    "--stage-primary": theme.colors.primary,
    "--stage-secondary": theme.colors.secondary,
    "--stage-accent": theme.colors.accent,
    "--stage-background": theme.colors.background,
    "--stage-text": theme.colors.text,
    "--stage-font": theme.fontStyle,
    "--stage-default-mood": theme.defaultMood,
    "--stage-portrait-position": theme.portraitPosition,
  });

  const vars = cssVars(coolMonoTheme);
  expect(vars["--stage-primary"]).toBe("#4a6fa5");
  expect(vars["--stage-default-mood"]).toBe("cool");
});
