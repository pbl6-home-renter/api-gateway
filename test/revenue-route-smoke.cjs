const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const { RouteTableService } = require("../dist/routing/route-table.service");
const { ProxyMiddleware } = require("../dist/proxy/proxy.middleware");
const { GatewayService } = require("../dist/constants/gateway-service.enum");

async function main() {
  const backend = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        url: req.url,
        authorization: req.headers.authorization,
      }),
    );
  });
  await new Promise((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${backend.address().port}`;
  const config = {
    proxyTimeoutMs: 2000,
    getServiceUrl: (service) =>
      service === GatewayService.Tenancy ? baseUrl : undefined,
  };
  const routes = new RouteTableService(config);
  assert.equal(routes.resolve("/api/v1/statistics/revenue").baseUrl, baseUrl);
  assert.equal(routes.isPublic("GET", "/api/v1/statistics/revenue"), false);
  assert.equal(routes.resolve("/api/v1/statistics-extra/revenue"), undefined);
  assert.equal(
    routes.resolve("/internal/payments/invoice-collections"),
    undefined,
  );
  const proxy = new ProxyMiddleware(config);
  const app = express();
  app.use((req, res, next) => {
    req.gatewayRoute = routes.resolve(req.path);
    req.correlationId = "revenue-route-test";
    if (!req.gatewayRoute?.baseUrl) return res.status(404).end();
    return proxy.use(req, res, next);
  });
  const gateway = http.createServer(app);
  try {
    await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const path =
      "/api/v1/statistics/revenue?from=2026-06&to=2026-11&debtPage=2";
    const response = await fetch(
      `http://127.0.0.1:${gateway.address().port}${path}`,
      { headers: { Authorization: "Bearer route-test-token" } },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      url: path,
      authorization: "Bearer route-test-token",
    });
    console.log(
      "Revenue gateway passed: Tenancy routing, unchanged path/query/auth, protected route, internal endpoint not routed",
    );
  } finally {
    await Promise.all([
      new Promise((resolve) => gateway.close(resolve)),
      new Promise((resolve) => backend.close(resolve)),
    ]);
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
