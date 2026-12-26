import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecureContext, TLSSocket, type ConnectionOptions } from "node:tls";
import { Client, type PoolConfig } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { enterprisePostgresConfig } from "./enterprise-database-config";
import { Database } from "./database";
import { createUserRepository } from "./factories";
import * as userSchema from "./user-schema";

const url = "postgresql://fixture-user:fixture-password@db.example.invalid:5432/synthetic";
const enterprise = { OFFICE_DEPLOYMENT_PROFILE: "enterprise", DATABASE_URL: url };
const effective = (config: PoolConfig) => {
  // pg's real Client constructor parses its final effective settings, without
  // contacting the endpoint. The public ssl field reflects that config.
  return new Client(config) as Client & { ssl: ConnectionOptions | false };
};

describe("enterprise PostgreSQL's effective driver TLS configuration", () => {
  it.each(["", "?sslmode=require", "?sslmode=verify-full"])("defaults to actual certificate and chosen host verification %s", suffix => {
    const options = enterprisePostgresConfig({ ...enterprise, DATABASE_URL: url + suffix });
    const client = effective(options);
    expect(options).not.toHaveProperty("connectionString");
    expect(client.host).toBe("db.example.invalid");
    expect(client.port).toBe(5432);
    expect(client.user).toBe("fixture-user");
    expect(client.database).toBe("synthetic");
    expect(client.ssl).toMatchObject({ rejectUnauthorized: true, minVersion: "TLSv1.2" });
    expect(typeof (client.ssl as ConnectionOptions).checkServerIdentity).toBe("function");
    const parameters = (client as unknown as { connectionParameters: unknown }).connectionParameters;
    expect(parameters).toMatchObject({
      connect_timeout: 5, query_timeout: 20000, statement_timeout: 15000, lock_timeout: 5000,
    });
  });
  it.each([
    "?sslmode=disable", "?sslmode=no-verify", "?sslmode=prefer", "?sslmode=verify-ca",
    "?sslmode=require&sslmode=no-verify", "?sslmode=require&sslrootcert=/not-a-certificate",
    "?sslmode=require&uselibpqcompat=true", "?ssl=true", "?host=127.0.0.1",
    "?options=-csearch_path%3Dunsafe", "?password=override", "?sslmode=unknown",
  ])("rejects URL overrides or ambiguous remote mode %s", suffix => {
    expect(() => enterprisePostgresConfig({ ...enterprise, DATABASE_URL: url + suffix }))
      .toThrow("Enterprise PostgreSQL requires verified TLS");
  });
  it.each([
    { DATABASE_SSL: "disable" }, { PGSSLMODE: "no-verify" },
    { DATABASE_SSL: "verify-full", PGSSLMODE: "disable" }, { DATABASE_SSL: "unknown" },
    { DATABASE_URL: url + "?sslmode=require", DATABASE_SSL: "false" },
  ])("rejects insecure or conflicting explicit settings", env => {
    expect(() => enterprisePostgresConfig({ ...enterprise, ...env })).toThrow("Enterprise PostgreSQL requires verified TLS");
  });
  it.each([
    "PGHOST", "PGHOSTADDR", "PGPASSWORD", "PGOPTIONS", "PGREPLICATION", "PGSSLROOTCERT",
    "PGSSLCERT", "PGSSLKEY", "PGSERVICE",
  ])("refuses ambient %s rather than falling back to driver defaults", name => {
    expect(() => enterprisePostgresConfig({ ...enterprise, [name]: "fixture-only" })).toThrow("ambiguous PG driver");
  });
  it.each(["1","0","true","false"])("refuses a forced optional native driver flag %s", NODE_PG_FORCE_NATIVE => {
    expect(() => enterprisePostgresConfig({ ...enterprise, NODE_PG_FORCE_NATIVE })).toThrow("forced native driver");
  });
  it("refuses global disabled verification and missing or incomplete connection URIs without exposing values", () => {
    expect(() => enterprisePostgresConfig({ ...enterprise, NODE_TLS_REJECT_UNAUTHORIZED: "0" })).toThrow("disabled global TLS");
    for (const raw of ["", "postgresql://private-password@host/db", "postgresql://user:private-password@host",
      "postgresql://user:private-password@/db", "postgresql://user:private-password@host/multi/part",
      "postgresql://user:private-password@host:0/db", "postgresql://user:private-password@bad%2fhost/db"]) {
      try { enterprisePostgresConfig({ ...enterprise, DATABASE_URL: raw }); throw new Error("accepted"); }
      catch (error) {
        expect((error as Error).message).toContain("complete durable DATABASE_URL");
        expect((error as Error).message).not.toContain("private-password");
      }
    }
  });
  it.each(["127.0.0.1", "127.42.0.9", "[::1]"])("permits explicitly disabled TLS only on literal loopback %s", host => {
    const options = enterprisePostgresConfig({
      ...enterprise, DATABASE_URL: `postgresql://fixture:fixture@${host}:5432/synthetic`, DATABASE_SSL: "disable",
    });
    expect(effective(options).ssl).toBe(false);
    expect(effective(enterprisePostgresConfig({
      ...enterprise, DATABASE_URL: `postgresql://fixture:fixture@${host}:5432/synthetic`,
    })).ssl).toMatchObject({ rejectUnauthorized: true });
  });
  it.each(["localhost", "127.example.invalid", "192.0.2.10", "[::ffff:127.0.0.1]"])("does not treat %s as an explicit loopback opt-out", host => {
    expect(() => enterprisePostgresConfig({
      ...enterprise, DATABASE_URL: `postgresql://fixture:fixture@${host}:5432/synthetic?sslmode=disable`,
    })).toThrow("requires verified TLS");
  });
  it("keeps legacy zero configuration and prevents a strict direct constructor override", async () => {
    expect(Database.fromEnv({})).toBeNull();
    expect(() => Database.fromEnv({ OFFICE_DEPLOYMENT_PROFILE: "enterprise" })).toThrow("complete durable DATABASE_URL");
    expect(() => new Database({ connectionString: url, ssl: false }, enterprise)).toThrow("documented TLS policy");
    const db = Database.fromEnv({ ...enterprise, DATABASE_URL: url + "?sslmode=verify-full" });
    expect(db).not.toBeNull();
    await db!.end();
  });
});

describe("real pg client TLS handshake with a disposable local PostgreSQL-protocol stub", () => {
  let directory: string, ca: string, matching: ReturnType<typeof createSecureContext>, wrongHost: ReturnType<typeof createSecureContext>;
  const openssl = (...args: string[]) => {
    const result = spawnSync("openssl", args, { cwd: directory, encoding: "utf8", timeout: 10000 });
    if (result.status !== 0) throw Error("Could not generate synthetic TLS test certificates");
  };
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "pixeloffice-tls-"));
    ca = join(directory, "ca.pem");
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=PixelOffice test CA",
      "-addext", "basicConstraints=critical,CA:TRUE", "-keyout", "ca.key", "-out", "ca.pem");
    function cert(name: string, san: string) {
      openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=PixelOffice test endpoint",
        "-keyout", name + ".key", "-out", name + ".csr");
      writeFileSync(join(directory, name + ".ext"), "basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=" + san + "\n");
      openssl("x509", "-req", "-in", name + ".csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
        "-days", "1", "-extfile", name + ".ext", "-out", name + ".pem");
      return createSecureContext({ key: readFileSync(join(directory, name + ".key")), cert: readFileSync(join(directory, name + ".pem")) });
    }
    matching = cert("matching", "IP:127.0.0.1");
    wrongHost = cert("wrong", "IP:127.0.0.2");
  }, 20000);
  afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

  async function endpoint(context: ReturnType<typeof createSecureContext> | null) {
    const sockets = new Set<Socket>();
    let startupOnTls = 0;
    const server = createServer(socket => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.once("data", packet => {
        if (packet.length !== 8 || packet.readInt32BE(0) !== 8 || packet.readInt32BE(4) !== 80877103) {
          socket.destroy(); return;
        }
        if (!context) { socket.end("N"); return; }
        socket.write("S");
        const secure = new TLSSocket(socket, { isServer: true, secureContext: context });
        sockets.add(secure);
        secure.on("error", () => {});
        secure.once("data", startup => {
          if (startup.length < 8 || startup.readInt32BE(4) !== 196608) { secure.destroy(); return; }
          startupOnTls++;
          // AuthenticationOk and ReadyForQuery. No query, real DB, password
          // exchange, provider request or application user data is involved.
          secure.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]));
        });
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return {
      url: `postgresql://fixture:fixture@127.0.0.1:${(server.address() as AddressInfo).port}/synthetic?sslmode=verify-full`,
      count: () => startupOnTls,
      close: async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      },
    };
  }

  it("the actual pg client establishes encrypted startup only with the configured CA and exact IP certificate", async () => {
    const f = await endpoint(matching);
    const config = enterprisePostgresConfig({ ...enterprise, DATABASE_URL: f.url, DATABASE_SSL_CA_FILE: ca });
    const db = effective(config);
    try {
      expect((db.ssl as ConnectionOptions).ca).toBe(readFileSync(ca, "utf8"));
      await db.connect();
      expect(f.count()).toBe(1);
    } finally { await db.end(); await f.close(); }
  }, 10000);
  it.each(["wrong-host", "untrusted-ca", "server-refuses-tls"] as const)("refuses %s before plaintext or startup credentials", async variant => {
    const f = await endpoint(variant === "wrong-host" ? wrongHost : variant === "untrusted-ca" ? matching : null);
    const db = effective(enterprisePostgresConfig({
      ...enterprise, DATABASE_URL: f.url,
      ...(variant === "untrusted-ca" ? {} : { DATABASE_SSL_CA_FILE: ca }),
    }));
    try {
      await expect(db.connect()).rejects.toThrow();
      expect(f.count()).toBe(0);
    } finally { await db.end(); await f.close(); }
  }, 10000);
  it("refuses missing, malformed, private-key, and non-CA certificate paths without exposing path text", () => {
    const invalid = join(directory, "private-fixture-path");
    writeFileSync(invalid, "not a certificate");
    for (const path of [join(directory, "missing"), invalid, join(directory, "ca.key"), join(directory, "matching.pem")]) {
      try { enterprisePostgresConfig({ ...enterprise, DATABASE_SSL_CA_FILE: path }); throw Error("accepted"); }
      catch (error) {
        expect((error as Error).message).toContain("readable PEM CA certificate bundle");
        expect((error as Error).message).not.toContain(directory);
      }
    }
  });
  it("bounds an authenticated TLS connection whose health query never replies", async () => {
    const f = await endpoint(matching);
    try {
      // The stub admits only the encrypted startup packet and never answers
      // the subsequent SELECT 1. The actual pg query timeout must fail closed.
      await expect(createUserRepository({ ...enterprise, DATABASE_URL: f.url, DATABASE_SSL_CA_FILE: ca }))
        .rejects.toThrow("no temporary office was started");
      expect(f.count()).toBe(1);
    } finally { await f.close(); }
  }, 12000);
  it("keeps repeated runtime health failures silent while ordinary startup health retains its fixed diagnostic", async () => {
    const f = await endpoint(null);
    const db = Database.fromEnv({ ...enterprise, DATABASE_URL: f.url, DATABASE_SSL_CA_FILE: ca })!;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await db.health(false)).toBe(false);
      expect(await db.health(false)).toBe(false);
      expect(log).not.toHaveBeenCalled();
      expect(await db.health()).toBe(false);
      expect(log).toHaveBeenCalledOnce();
      expect(log.mock.calls[0][0]).toContain("postgres.health_failed");
      expect(log.mock.calls[0][0]).not.toContain(f.url);
    } finally { log.mockRestore(); await db.end(); await f.close(); }
  });
  it("refuses connection failure instead of returning a temporary enterprise profile", async () => {
    const f = await endpoint(null);
    try {
      await expect(createUserRepository({ ...enterprise, DATABASE_URL: f.url, DATABASE_SSL_CA_FILE: ca }))
        .rejects.toThrow("no temporary office was started");
    } finally { await f.close(); }
  });
});

describe("enterprise persistence selection failure handling", () => {
  it.each(["connection", "migration", "identity-schema"] as const)("cleans up a failed %s and does not fall back", async phase => {
    const db = {
      health: vi.fn(async () => phase !== "connection"),
      migrate: vi.fn(async () => { if (phase === "migration") throw Error("private database value"); }),
      end: vi.fn(async () => {}),
    } as unknown as Database;
    const factory = vi.spyOn(Database, "fromEnv").mockReturnValue(db);
    const schema = vi.spyOn(userSchema, "inspectUserSchema").mockRejectedValue(Error("private row"));
    try {
      await expect(createUserRepository(enterprise)).rejects.toThrow(/Enterprise/);
      expect(db.end).toHaveBeenCalledOnce();
    } finally { factory.mockRestore(); schema.mockRestore(); }
  });
});
