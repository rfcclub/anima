import { describe, expect, test } from "bun:test";
import { redactToolOutput } from "../../src/tools/executor";
import { scanSecrets } from "../../src/work/publish-secrets";

const dashes = "-".repeat(5);
const begin = (label: string) => `${dashes}BEGIN ${label}PRIVATE KEY${dashes}`;
const end = (label: string) => `${dashes}END ${label}PRIVATE KEY${dashes}`;
const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
const regexLine = `PEM = re.compile(r"${begin("(?:RSA |EC |OPENSSH )?")}")`;

describe("private-key header patterns", () => {
  test("a regex describing the header is left alone", () => {
    expect(redactToolOutput(regexLine)).toBe(regexLine);
    expect(scanSecrets(regexLine)).toBeNull();
  });

  test("a regex and a real header on one line: the real one is redacted", () => {
    const line = `${regexLine}; k = "${begin("RSA ")}${body}"`;
    const out = redactToolOutput(line);
    expect(out).toContain("(?:RSA |EC |OPENSSH )?");
    expect(out).not.toContain(body);
    expect(out).toContain("[redacted]");
  });

  test("real headers are redacted in many shapes", () => {
    const shapes = [
      `k = "${begin("RSA ")}"`,
      `{"key":"${begin("EC ")}\\n${body}\\n"}`,
      `+${begin("RSA ")}`,
      `12\t${begin("")}`,
      `${begin("RSA ")}\r\n${body}\r\n`,
      `${begin("RSA ")}${body}`,
      `${begin("X9.42 DH ")}${body}`,
      `${begin("FOO 1 ")}${body}`,
    ];
    for (const line of shapes) {
      const out = redactToolOutput(line);
      expect(out).toContain("[redacted]");
      expect(out).not.toContain(body);
      expect(out).not.toContain(begin("RSA "));
    }
  });

  test("a complete PEM block is redacted", () => {
    const pem = `${begin("RSA ")}\n${body}\n${end("RSA ")}`;
    expect(redactToolOutput(`x\n${pem}\ny`)).toBe("x\n[redacted]\ny");
  });

  test("a regex for the begin and end lines does not swallow the code between", () => {
    const text = `A = re.compile(r"${begin("(?:RSA )?")}")\nmid = 1\nB = re.compile(r"${end("(?:RSA )?")}")`;
    expect(redactToolOutput(text)).toBe(text);
  });
});

describe("a PGP block next to a regex exemption", () => {
  test("the PGP block is still redacted", () => {
    const pgp = `${dashes}BEGIN PGP PRIVATE KEY BLOCK${dashes}\nlQdGBF-body\n${dashes}END PGP PRIVATE KEY BLOCK${dashes}`;
    const out = redactToolOutput(`${regexLine}\n${pgp}`);
    expect(out).toContain("(?:RSA |EC |OPENSSH )?");
    expect(out).not.toContain("lQdGBF-body");
    expect(out).not.toContain("BEGIN PGP");
    expect(scanSecrets(pgp)).toBe("private-key");
  });
});
