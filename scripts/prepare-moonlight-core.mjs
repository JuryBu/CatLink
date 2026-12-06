#!/usr/bin/env node
/**
 * Fetches pinned upstream moonlight-stream/moonlight-android (v12.2) minimal protocol + JNI core
 * into android/app/src/moonlight/ (gitignored) so CatLink keeps a clean, lightweight repo while
 * compiling arm64-v8a libmoonlight-core.so reproducibly from upstream source during CI/builds.
 *
 * Upstream component license: GPL-3.0-or-later (moonlight-stream/moonlight-android & moonlight-common-c).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const targetRoot = path.join(repoRoot, "android", "app", "src", "moonlight");
const markerPath = path.join(targetRoot, ".moonlight-ready.json");

const UPSTREAM_REPO = "https://github.com/moonlight-stream/moonlight-android.git";
const UPSTREAM_TAG = "v12.2";
const UPSTREAM_COMMIT = "b48494cb96bff23d8886c4775cc4f39a1075495d";
const EXPECTED_ABI = "arm64-v8a";
const PATCH_REV = 3;

function copyDirFiltered(srcDir, dstDir, skipNames = new Set()) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (skipNames.has(entry.name)) continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirFiltered(src, dst, skipNames);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

function main() {
  if (fs.existsSync(markerPath)) {
    try {
      const m = JSON.parse(fs.readFileSync(markerPath, "utf8"));
      if (
        m.tag === UPSTREAM_TAG &&
        m.commit === UPSTREAM_COMMIT &&
        m.abi === EXPECTED_ABI &&
        m.patch_rev === PATCH_REV &&
        fs.existsSync(path.join(targetRoot, "jni", "Android.mk")) &&
        fs.existsSync(path.join(targetRoot, "java", "com", "limelight", "nvstream", "NvConnection.java"))
      ) {
        console.log(`Moonlight native core already prepared (${UPSTREAM_TAG} / ${EXPECTED_ABI}).`);
        return;
      }
    } catch {
      // rebuild cleanly
    }
  }

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "catlink-moonlight-fetch-"));
  const cloneDir = path.join(tmpBase, "moonlight-android");
  try {
    console.log(`Cloning ${UPSTREAM_REPO} @ ${UPSTREAM_TAG} (shallow + moonlight-common-c submodule)...`);
    execFileSync(
      "git",
      [
        "clone",
        "--depth",
        "1",
        "--branch",
        UPSTREAM_TAG,
        "--recurse-submodules",
        "--shallow-submodules",
        UPSTREAM_REPO,
        cloneDir,
      ],
      { stdio: "inherit" }
    );

    const actualCommit = execFileSync("git", ["-C", cloneDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    if (actualCommit !== UPSTREAM_COMMIT) {
      throw new Error(
        `Upstream moonlight-android commit mismatch: expected ${UPSTREAM_COMMIT}, got ${actualCommit}`
      );
    }

    if (fs.existsSync(targetRoot)) {
      fs.rmSync(targetRoot, { recursive: true, force: true });
    }
    fs.mkdirSync(targetRoot, { recursive: true });

    // 1. Copy minimal nvstream Java protocol layer (excluding mdns/wol which CatLink does not need)
    const srcNvstream = path.join(
      cloneDir,
      "app",
      "src",
      "main",
      "java",
      "com",
      "limelight",
      "nvstream"
    );
    const dstNvstream = path.join(targetRoot, "java", "com", "limelight", "nvstream");
    copyDirFiltered(srcNvstream, dstNvstream, new Set(["mdns", "wol"]));

    // Patch OkHttp 5-only .fastFallback(false) in NvHTTP.java for OkHttp 4.12 compatibility
    const nvHttpPath = path.join(dstNvstream, "http", "NvHTTP.java");
    if (fs.existsSync(nvHttpPath)) {
      const orig = fs.readFileSync(nvHttpPath, "utf8");
      const patched = orig.replace(/^\s*\.fastFallback\(false\)\s*\r?\n/gm, "");
      if (patched !== orig) {
        fs.writeFileSync(nvHttpPath, patched, "utf8");
      }
    }

    // 2. Copy JNI native moonlight-core (excluding unused evdev_reader and non-arm64 prebuilt static libs)
    const srcJniCore = path.join(cloneDir, "app", "src", "main", "jni", "moonlight-core");
    const dstJni = path.join(targetRoot, "jni");
    const dstJniCore = path.join(dstJni, "moonlight-core");
    copyDirFiltered(
      srcJniCore,
      dstJniCore,
      new Set([".git", "armeabi-v7a", "x86", "x86_64", "tests", "docs"])
    );

    // 3. Write clean top-level Android.mk & Application.mk pinned to arm64-v8a + 16KB pages
    fs.writeFileSync(
      path.join(dstJni, "Android.mk"),
      "include $(call all-subdir-makefiles)\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(dstJni, "Application.mk"),
      [
        "APP_PLATFORM := android-26",
        "APP_ABI := arm64-v8a",
        "APP_SUPPORT_FLEXIBLE_PAGE_SIZES := true",
        "",
      ].join("\n"),
      "utf8"
    );

    // 4. Write provenance marker
    fs.writeFileSync(
      markerPath,
      JSON.stringify(
        {
          upstream: UPSTREAM_REPO,
          tag: UPSTREAM_TAG,
          commit: UPSTREAM_COMMIT,
          abi: EXPECTED_ABI,
          patch_rev: PATCH_REV,
          license: "GPL-3.0-or-later",
          prepared_at: new Date().toISOString(),
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
    console.log(`Prepared Moonlight native core (${UPSTREAM_TAG} / ${EXPECTED_ABI}) -> ${targetRoot}`);
  } finally {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

main();
