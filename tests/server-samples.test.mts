// LAYOUT-08A/B: smoke the real server samples against a disposable copied build.
import { describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const available = (name: string) => spawnSync("which", [name]).status === 0;
const isCI = Boolean(process.env.CI);
const REQUEST_TIMEOUT_MS = 5_000;
const STOP_TIMEOUT_MS = 3_000;
const MAX_START_ATTEMPTS = 3;

function serverBinaryGate(name: string, required: string[]) {
  const missing = required.filter((bin) => !available(bin));
  if (missing.length === 0) return { kind: "run" as const };
  const list = missing.join(", ");
  if (isCI) {
    throw new Error(
      `CI requires ${list} for ${name} server-sample tests (F-16); install them before running Vitest.`,
    );
  }
  console.warn(
    `[skip] SKIP locally: missing ${list}, skipping ${name} server-sample test.`,
  );
  return { kind: "skip" as const };
}

const caddyGate = serverBinaryGate("Caddy", ["caddy"]);
const nginxGate = serverBinaryGate("nginx", ["nginx", "openssl"]);

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test port");
  await new Promise<void>((done, fail) =>
    server.close((err) => (err ? fail(err) : done())),
  );
  return address.port;
}

const READY_TIMEOUT_MS = 15_000;

function get(
  port: number,
  path: string,
  tls: boolean,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<{ status: number; body: string }> {
  return new Promise((done, fail) => {
    const budgetMs = Math.max(1, timeoutMs);
    const deadline = Date.now() + budgetMs;
    let settled = false;
    let activeRes: IncomingMessage | undefined;
    const clear = () => {
      clearTimeout(elapsedTimer);
    };
    const resolveOnce = (value: { status: number; body: string }) => {
      if (settled) return;
      settled = true;
      clear();
      done(value);
    };
    const rejectOnce = (err: Error) => {
      if (settled) return;
      settled = true;
      clear();
      fail(err);
    };
    const req = (tls ? httpsRequest : httpRequest)(
      { host: "127.0.0.1", port, path, rejectUnauthorized: false },
      (res) => {
        activeRes = res;
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (part: string) => {
          body += part;
        });
        res.on("error", (err) => rejectOnce(err));
        res.on("close", () => {
          if (!res.complete) {
            rejectOnce(
              new Error(`Truncated response for ${path} on port ${port}`),
            );
          }
        });
        res.on("end", () => {
          if (Date.now() > deadline) {
            rejectOnce(
              new Error(
                `Request to ${path} on port ${port} finished after wall-clock budget of ${budgetMs}ms`,
              ),
            );
            return;
          }
          resolveOnce({ status: res.statusCode ?? 0, body });
        });
      },
    );
    // ASTRA-04: wall-clock timer independent of socket inactivity so trickle streams cannot outlive the budget.
    const elapsedTimer = setTimeout(() => {
      const err = new Error(
        `Request to ${path} on port ${port} exceeded wall-clock timeout of ${budgetMs}ms`,
      );
      rejectOnce(err);
      activeRes?.destroy(err);
      req.destroy(err);
    }, budgetMs);
    req.setTimeout(budgetMs, () => {
      req.destroy(
        new Error(
          `Request to ${path} on port ${port} timed out after ${budgetMs}ms`,
        ),
      );
    });
    req.on("error", (err) => rejectOnce(err));
    req.end();
  });
}

function attachLogs(child: ChildProcess): () => string {
  const chunks: string[] = [];
  const capture = (stream: NodeJS.ReadableStream | null) => {
    if (!stream) return;
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      if (chunks.length < 200) chunks.push(chunk);
    });
  };
  capture(child.stdout);
  capture(child.stderr);
  return () => chunks.join("").slice(-4000);
}

async function waitForReady(
  port: number,
  tls: boolean,
  child: ChildProcess,
  getLogs: () => string,
  readyTimeoutMs = READY_TIMEOUT_MS,
): Promise<Awaited<ReturnType<typeof get>>> {
  const deadline = Date.now() + readyTimeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Server exited ${child.exitCode} (signal ${child.signalCode ?? "none"}):\n${getLogs()}`,
      );
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const res = await get(
        port,
        "/",
        tls,
        Math.min(REQUEST_TIMEOUT_MS, remaining),
      );
      if (Date.now() > deadline) {
        throw new Error(
          `Server on port ${port} responded after readiness deadline of ${readyTimeoutMs}ms`,
        );
      }
      return res;
    } catch {
      const sleepMs = Math.min(100, Math.max(0, deadline - Date.now()));
      if (sleepMs > 0) await new Promise((done) => setTimeout(done, sleepMs));
    }
  }
  throw new Error(
    `Server on port ${port} did not become ready within ${readyTimeoutMs}ms:\n${getLogs()}`,
  );
}

function buildNginxSmokeConfig(
  tmp: string,
  port: number,
  server: string,
  uid = process.getuid?.(),
): string {
  // R2-01: in root CI containers, nginx-light drops workers to www-data unless user root is set.
  const userDirective = uid === 0 ? "user root; " : "";
  return `${userDirective}pid ${tmp}/nginx.${port}.pid; error_log ${tmp}/error.${port}.log; events {} http { ${server} }`;
}

async function exercise(
  port: number,
  tls: boolean,
  child: ChildProcess,
  getLogs: () => string,
  expected404: string,
) {
  const result = await waitForReady(port, tls, child, getLogs);
  expect(result.status).toBe(200);
  expect([200, 301, 308]).toContain((await get(port, "/platform", tls)).status);
  expect((await get(port, "/platform/", tls)).status).toBe(200);
  expect((await get(port, "/icons/icon-32.png", tls)).status).toBe(200);
  const missing = await get(port, "/no-such-route-12345", tls);
  expect(missing.status).toBe(404);
  expect(missing.body).toBe(expected404);
}

async function stop(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((done) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      done();
    };
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const termTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        finish();
        return;
      }
      killTimer = setTimeout(finish, 2_000);
      killTimer.unref?.();
    }, STOP_TIMEOUT_MS);
    child.once("close", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
    }
  });
}

async function startWithPortRetry<T>(
  launch: (port: number) => Promise<{
    child: ChildProcess;
    getLogs: () => string;
    run: () => Promise<T>;
  }>,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_START_ATTEMPTS; attempt++) {
    const port = await freePort();
    let child: ChildProcess | undefined;
    try {
      const started = await launch(port);
      child = started.child;
      return await started.run();
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isBindRace =
        /address already in use|EADDRINUSE|bind\(|Server exited/i.test(msg);
      if (!isBindRace || attempt === MAX_START_ATTEMPTS) throw err;
    } finally {
      await stop(child);
    }
  }
  throw lastError;
}

describe("deployment samples", () => {
  it.runIf(caddyGate.kind === "run")(
    "serves the built site and 404 document with Caddy",
    async () => {
      const tmp = mkdtempSync(join(tmpdir(), "caddy-smoke-"));
      try {
        // Validate the committed deploy/Caddyfile unmodified (including tls block).
        const prodValidate = spawnSync(
          "caddy",
          ["validate", "--config", join(root, "deploy/Caddyfile")],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              XDG_CONFIG_HOME: tmp,
              XDG_DATA_HOME: tmp,
            },
          },
        );
        expect(prodValidate.status, prodValidate.stderr).toBe(0);

        const dist = join(tmp, "dist");
        cpSync(join(root, ".build/dist"), dist, { recursive: true });
        const expected404 = readFileSync(join(dist, "404.html"), "utf8");
        await startWithPortRetry(async (port) => {
          const config =
            "{\n  admin off\n}\n" +
            readFileSync(join(root, "deploy/Caddyfile"), "utf8")
              .replace(
                "artagon.com, www.artagon.com {",
                `http://127.0.0.1:${port} {`,
              )
              .replace(/  tls \{[\s\S]*?\n  \}\n/, "")
              .replace("/var/www/artagon-web/dist", dist);
          const configPath = join(tmp, `Caddyfile.${port}`);
          writeFileSync(configPath, config);
          const caddyEnv = {
            ...process.env,
            XDG_CONFIG_HOME: tmp,
            XDG_DATA_HOME: tmp,
          };
          const validate = spawnSync(
            "caddy",
            ["validate", "--config", configPath],
            { encoding: "utf8", env: caddyEnv },
          );
          expect(validate.status, validate.stderr).toBe(0);
          const child = spawn("caddy", ["run", "--config", configPath], {
            stdio: ["ignore", "pipe", "pipe"],
            env: caddyEnv,
          });
          const getLogs = attachLogs(child);
          return {
            child,
            getLogs,
            run: () => exercise(port, false, child, getLogs, expected404),
          };
        });
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("bounds slow-drip readiness streams to the wall-clock deadline and stops child processes (ASTRA-04)", async () => {
    const timers: Array<ReturnType<typeof setInterval>> = [];
    const server = createHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("x");
      const pulse = setInterval(() => {
        if (!res.destroyed) res.write("x");
      }, 40);
      timers.push(pulse);
      res.on("close", () => clearInterval(pulse));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("No loopback port");

    let spawnedChild: ChildProcess | undefined;
    const start = Date.now();
    try {
      await expect(
        startWithPortRetry(async () => {
          const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
            stdio: ["ignore", "pipe", "pipe"],
          });
          spawnedChild = child;
          const getLogs = attachLogs(child);
          return {
            child,
            getLogs,
            run: () => waitForReady(addr.port, false, child, getLogs, 350),
          };
        }),
      ).rejects.toThrow(/did not become ready within 350ms/);

      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(2_500);
      expect(
        spawnedChild?.exitCode !== null || spawnedChild?.signalCode !== null,
      ).toBe(true);
    } finally {
      for (const t of timers) clearInterval(t);
      server.closeAllConnections?.();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  it("emits user root in nginx smoke config only when running as uid 0 (R2-01)", () => {
    expect(buildNginxSmokeConfig("/tmp/smoke", 8443, "server {}", 0)).toMatch(
      /^user root;\s+pid \/tmp\/smoke\/nginx\.8443\.pid;/,
    );
    expect(
      buildNginxSmokeConfig("/tmp/smoke", 8443, "server {}", 1000),
    ).not.toContain("user root");
  });

  it.runIf(nginxGate.kind === "run")(
    "serves the built site and 404 document with nginx",
    async () => {
      const tmp = mkdtempSync(join(tmpdir(), "nginx-smoke-"));
      try {
        if (process.getuid?.() === 0) chmodSync(tmp, 0o755);
        const dist = join(tmp, "dist");
        cpSync(join(root, ".build/dist"), dist, { recursive: true });
        const expected404 = readFileSync(join(dist, "404.html"), "utf8");
        const cert = join(tmp, "cert.pem");
        const key = join(tmp, "key.pem");
        const certResult = spawnSync(
          "openssl",
          [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            key,
            "-out",
            cert,
            "-subj",
            "/CN=localhost",
            "-days",
            "1",
          ],
          { encoding: "utf8" },
        );
        expect(certResult.status, certResult.stderr).toBe(0);
        const original = readFileSync(join(root, "deploy/nginx.conf"), "utf8");
        await startWithPortRetry(async (port) => {
          const server = original
            .slice(original.indexOf("server { listen 443"))
            .replace(
              "listen 443 ssl http2;",
              `listen 127.0.0.1:${port} ssl; ssl_certificate ${cert}; ssl_certificate_key ${key};`,
            )
            .replace("/var/www/artagon-web/dist", dist);
          const config = join(tmp, `nginx.${port}.conf`);
          writeFileSync(config, buildNginxSmokeConfig(tmp, port, server));
          const testCfg = spawnSync(
            "nginx",
            ["-t", "-c", config, "-p", `${tmp}/`],
            { encoding: "utf8" },
          );
          expect(testCfg.status, testCfg.stderr).toBe(0);
          const child = spawn(
            "nginx",
            ["-c", config, "-p", `${tmp}/`, "-g", "daemon off;"],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          const getLogs = attachLogs(child);
          return {
            child,
            getLogs,
            run: () => exercise(port, true, child, getLogs, expected404),
          };
        });
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
