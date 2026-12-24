import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { createLocationRouter, type LocationRouterOptions } from "./location.routes";

/** Real loopback transport for route tests and live OfficeRoom integration. */
export async function serveLocation(options: LocationRouterOptions) {
  const app = express();
  app.set("trust proxy", options.trustProxy);
  app.use(express.json());
  app.use("/api/location", createLocationRouter(options));
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  function post(path: string, body: unknown, token?: string, headers?: Record<string, string>) {
    return new Promise<{ status: number; cache?: string; body: Record<string, unknown> }>((resolve, reject) => {
      const req = request({
        host: "127.0.0.1", port, method: "POST", path: "/api/location/" + path,
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: "Bearer " + token } : {}),
          ...headers,
        },
      }, res => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { data += chunk; });
        res.on("error", reject);
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode!, cache: res.headers["cache-control"], body: JSON.parse(data) });
          } catch (err) { reject(err); }
        });
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  }
  return {
    post,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}
