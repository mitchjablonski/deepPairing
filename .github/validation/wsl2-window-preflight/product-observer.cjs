const http = require("node:http");
const fs = require("node:fs");
const nonce = process.env.DP_STAGE2_CONTROL;
const log = process.env.DP_STAGE2_OBSERVATIONS;
if (!/^[0-9a-f]{48}$/.test(nonce || "") || log !== "/root/dp767-activation/run/requests.jsonl") throw new Error("stage2-observer-config");
// Refuse non-loopback listeners, including accidental wildcard binds.
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function(...args) {
  const host = typeof args[0] === "object" ? args[0].host : args[1];
  if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost") throw new Error("stage2-loopback-only");
  return listen.apply(this, args);
};
const original = http.Server.prototype.emit;
http.Server.prototype.emit = function(event, request, ...rest) {
  if (event === "request" || event === "upgrade") {
    if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress)) throw new Error("stage2-loopback-only");
    const rawPath = String(request.url || "").split("?")[0];
    const route = rawPath === "/ws" ? "socket" : rawPath === "/api/files" ? "files" :
      /^\/api\/internal\/sessions\/stage2_wsl\/artifacts$/.test(rawPath) ? "controller-artifacts" :
      /^\/api\/internal\/sessions\/stage2_wsl\/register$/.test(rawPath) ? "controller-register" :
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
