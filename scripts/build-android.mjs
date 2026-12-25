#!/usr/bin/env node
/** Build the native Android remote app (debug APK) with the project Gradle wrapper. */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const androidDir = path.join(root, "android");
if (!existsSync(path.join(androidDir, "gradlew.bat")) && !existsSync(path.join(androidDir, "gradlew"))) {
  throw new Error("Android Gradle wrapper is missing in android/.");
}
if (!existsSync(path.join(androidDir, "local.properties")) && !process.env.ANDROID_HOME && !process.env.ANDROID_SDK_ROOT) {
  throw new Error("Android SDK not found. Set ANDROID_HOME or create android/local.properties with sdk.dir=<Android SDK path>.");
}

const windows = process.platform === "win32";
const wrapper = path.join(androidDir, windows ? "gradlew.bat" : "gradlew");
const args = ["assembleDebug", "--no-daemon", ...process.argv.slice(2)];
const result = spawnSync(windows ? "cmd.exe" : wrapper, windows ? ["/c", wrapper, ...args] : args, {
  cwd: androidDir,
  stdio: "inherit",
  env: process.env,
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

const apk = path.join(androidDir, "app", "build", "outputs", "apk", "debug", "app-debug.apk");
if (!existsSync(apk)) throw new Error("Gradle finished but app-debug.apk was not produced.");
const outDir = path.join(root, "dist-release");
mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, "sheyna-android-debug.apk");
copyFileSync(apk, out);
console.log(`Built ${path.relative(root, out)}`);
