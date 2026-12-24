// Test-only configuration. Never use the application URL or driver environment.
import { BlockList, isIPv6 } from "node:net";
import type { PoolConfig } from "pg";

// Match literal addresses, including IPv4-mapped IPv6. Do not treat DNS
// names beginning with a loopback-looking prefix as local.
const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

function configFor(raw: string): PoolConfig {
  const url = new URL(raw);
  const path = raw.slice(raw.indexOf("://") + 3).split(/[?#]/)[0];
  if (path.split("/").length !== 2) throw new Error();
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  const database = decodeURIComponent(url.pathname.slice(1));
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port);
  const local = host.toLowerCase() === "localhost" || loopback.check(host, isIPv6(host) ? "ipv6" : "ipv4");
  const tls = !local || url.search === "?sslmode=verify-full";
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      !user.trim() || !password.trim() || !database.trim() || database.includes("/") ||
      !host || !/^[\w.:-]+$/.test(host) || port < 1 || port > 65535 ||
      /[\s#]/.test(raw) || [user, password, database].some(x => x.includes("\0")) ||
      (url.search && url.search !== (tls ? "?sslmode=verify-full" : "?sslmode=disable"))) {
    throw new Error();
  }
  // Explicit fields prevent driver defaults (PGHOST, PGUSER, PGDATABASE, etc.)
  // and arbitrary URL options from changing the selected database or path.
  return {
    host, port, user, password, database, ssl: tls ? { rejectUnauthorized: true } : false,
    options: "-c search_path=pg_catalog,pg_temp",
    max: 1, application_name: "pixeloffice_repository_contract",
    connectionTimeoutMillis: 2500, query_timeout: 4000,
    statement_timeout: 3000, lock_timeout: 1500, idle_in_transaction_session_timeout: 5000,
  };
}

export function testPostgresConfig(raw: string): PoolConfig {
  try { return configFor(raw); }
  catch { throw new Error("Invalid test database URL"); }
}
