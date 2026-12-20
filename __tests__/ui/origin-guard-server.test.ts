import { afterEach, describe, expect, test } from "bun:test";
import { startUIServer } from "../../src/ui/app/server";

const TOKEN = "fixture-ui-bind-token-0123456789";
const saved = {
  host: Bun.env.ANIMA_UI_HOST,
  port: Bun.env.ANIMA_UI_PORT,
  token: Bun.env.ANIMA_API_TOKEN,
};
let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  server?.stop(true);
  server = undefined;
  for (const [key, value] of [
    ["ANIMA_UI_HOST", saved.host],
    ["ANIMA_UI_PORT", saved.port],
    ["ANIMA_API_TOKEN", saved.token],
  ] as const) {
    if (value === undefined) delete Bun.env[key]; else Bun.env[key] = value;
  }
});

describe("startUIServer bind", () => {
  test("listens on 127.0.0.1 by default", () => {
    delete Bun.env.ANIMA_UI_HOST;
    delete Bun.env.ANIMA_API_TOKEN;
    Bun.env.ANIMA_UI_PORT = "0";
    server = startUIServer();
    expect(server.hostname).toBe("127.0.0.1");
  });

  test("listens on ANIMA_UI_HOST when it is set and a token gates the network", () => {
    Bun.env.ANIMA_UI_HOST = "0.0.0.0";
    Bun.env.ANIMA_UI_PORT = "0";
    Bun.env.ANIMA_API_TOKEN = TOKEN;
    server = startUIServer();
    expect(server.hostname).toBe("0.0.0.0");
  });

  test("a non-loopback ANIMA_UI_HOST without ANIMA_API_TOKEN refuses to start", () => {
    Bun.env.ANIMA_UI_HOST = "0.0.0.0";
    Bun.env.ANIMA_UI_PORT = "0";
    delete Bun.env.ANIMA_API_TOKEN;
    // Fail closed: no listener opens, so nothing answers unauthenticated on the network.
    expect(() => startUIServer()).toThrow(/ANIMA_API_TOKEN/);
  });

  test("the bound port is trusted and a foreign Host is refused", async () => {
    delete Bun.env.ANIMA_UI_HOST;
    delete Bun.env.ANIMA_API_TOKEN;
    Bun.env.ANIMA_UI_PORT = "0";
    server = startUIServer();
    const ok = await fetch(`http://127.0.0.1:${server.port}/api/version`);
    expect(ok.status).toBe(200);
    const rebind = await fetch(`http://127.0.0.1:${server.port}/api/version`, { headers: { host: "evil.example" } });
    expect(rebind.status).toBe(403);
  });
});
