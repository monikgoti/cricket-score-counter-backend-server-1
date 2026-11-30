"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getAppConfig = void 0;
/**
 * GET /api/v1/app-config — public, no login.
 *
 * What the native apps check on launch to ask users to update. Every value
 * comes from environment variables, so a release only needs the variables
 * changed on the host (no code change):
 *
 *   APP_ANDROID_LATEST_VERSION  e.g. 1.1.38  newest version in Google Play
 *   APP_ANDROID_MIN_VERSION     e.g. 1.1.30  older installs must update
 *   APP_IOS_LATEST_VERSION      e.g. 1.0.4   newest version in the App Store
 *   APP_IOS_MIN_VERSION         e.g. 1.0.0   older installs must update
 *   APP_ANDROID_STORE_URL / APP_IOS_STORE_URL   optional store links
 *   APP_UPDATE_MESSAGE          optional text shown in the prompt
 *
 * Unset (or empty) versions turn the prompt off, so a deploy never asks
 * people to install a version the store doesn't have yet. Set "latest" only
 * once the new build is live in the store.
 */
const VERSION_RE = /^\d+(\.\d+){0,3}$/;
const version = (value) => {
    const v = (value !== null && value !== void 0 ? value : "").trim();
    return VERSION_RE.test(v) ? v : "";
};
const text = (value, max = 300) => (value !== null && value !== void 0 ? value : "").trim().slice(0, max);
const DEFAULT_STORE_URLS = {
    android: "https://play.google.com/store/apps/details?id=com.cricketscorecounter.mobile",
    ios: "https://apps.apple.com/us/app/cricket-score-counter/id6819157368",
};
const getAppConfig = (_req, res) => {
    const env = process.env;
    // Short cache: a changed variable reaches every open app within minutes.
    res.setHeader("Cache-Control", "public, max-age=300");
    res.status(200).json({
        android: {
            latestVersion: version(env.APP_ANDROID_LATEST_VERSION),
            minVersion: version(env.APP_ANDROID_MIN_VERSION),
            storeUrl: text(env.APP_ANDROID_STORE_URL, 500) || DEFAULT_STORE_URLS.android,
        },
        ios: {
            latestVersion: version(env.APP_IOS_LATEST_VERSION),
            minVersion: version(env.APP_IOS_MIN_VERSION),
            storeUrl: text(env.APP_IOS_STORE_URL, 500) || DEFAULT_STORE_URLS.ios,
        },
        message: text(env.APP_UPDATE_MESSAGE),
    });
};
exports.getAppConfig = getAppConfig;
//# sourceMappingURL=appConfigController.js.map