export const productStages = ["product-install", "product-activate", "product-readonly"];

export const productFailureReasons = new Set([
  "product-copy-failed", "vsix-install-failed", "extension-registration", "extension-activation",
  "product-prepare-failed", "product-frame-missing", "snapshot-not-rendered", "live-not-rendered",
  "remote-banner-missing", "network-observer-incomplete", "authorization-present", "token-exposure",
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
