const http = require("node:http");
const fs = require("node:fs");
const nonce = process.env.DP_STAGE2_CONTROL;
const log = process.env.DP_STAGE2_OBSERVATIONS;
if (!nonce || !log) throw new Error("stage2-observer-config");
const original = http.Server.prototype.emit;
http.Server.prototype.emit = function(event, request, ...rest) {
  if (event === "request" || event === "upgrade") {
    const rawPath = String(request.url || "").split("?")[0];
    const route = rawPath === "/ws" ? "socket" : rawPath === "/api/files" ? "files" :
      /^\/api\/internal\/sessions\/[^/]+\/artifacts$/.test(rawPath) ? "controller-artifacts" :
      /^\/api\/internal\/sessions\/[^/]+\/register$/.test(rawPath) ? "controller-register" :
      rawPath.startsWith("/api/") ? "api-other" : "other";
    fs.appendFileSync(log, JSON.stringify({
      kind: event === "upgrade" ? "ws" : "http",
      method: request.method === "GET" ? "GET" : request.method === "POST" ? "POST" : "other",
      route, controller: request.headers["x-dp-stage2-control"] === nonce,
      authorizationPresent: Object.prototype.hasOwnProperty.call(request.headers, "authorization")
    }) + "\n", {mode: 0o600});
  }
  return original.call(this, event, request, ...rest);
};
