export const productStages = ["product-install", "product-activate", "product-readonly"];

export const productFailureReasons = new Set([
  "product-copy-failed", "vsix-install-failed", "extension-registration", "extension-activation",
  "product-prepare-failed", "product-frame-missing", "snapshot-not-rendered", "live-not-rendered",
  "remote-banner-missing", "remote-bootstrap-missing", "remote-bootstrap-mismatch",
  "network-observer-incomplete", "authorization-present", "token-exposure",
  "exposure-control-failed", "controller-proof-failed", "product-exercise-failed",
]);

const checks = [
  "productSnapshotRendered", "productLiveRendered", "productReadOnlyBannerVisible", "productRemoteReason",
  "productRemoteBootstrapReadOnly",
  "productWebSocketObserved", "httpAndWsObserverControlsPassed", "productAuthorizationAbsent",
  "liveControllerSeedAttributed", "browserAuthCaptureComplete", "browserAuthorizationAbsent",
  "exposureCanaryDetected", "tokenExposureCaptureComplete", "tokenAbsentFromDom", "tokenAbsentFromDirectGlobals",
  "tokenAbsentFromStorage", "tokenAbsentFromBridgeMessages", "tokenAbsentFromNetworkUrls",
];

export function sanitizeProductProof(proof) {
  return Object.fromEntries(checks.map(key => [key, proof?.[key] === true]));
}
const bannerReasons = new Set(["not-observed", "remote", "untrusted", "dev", "no-daemon",
  "no-credential", "credential-rejected", "unverified", "unknown", "other"]);
export function sanitizeBannerDiagnostics(value) {
  return {reason: bannerReasons.has(value?.reason) ? value.reason : "not-observed",
    visible: value?.visible === true, bootstrapObserved: value?.bootstrapObserved === true};
}
