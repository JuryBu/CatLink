import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(root, "ui", "dist");
const dstDir = path.join(root, "android", "app", "src", "main", "assets", "web");

if (!fs.existsSync(srcDir)) {
  console.error(`ERROR: ui/dist not found at ${srcDir}. Run "pnpm build" first.`);
  process.exit(1);
}

function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const srcPath = path.join(from, entry.name);
    const dstPath = path.join(to, entry.name);
    if (entry.isDirectory()) {
      copyTree(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function purgeDir(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      purgeDir(full);
      fs.rmdirSync(full);
    } else {
      fs.unlinkSync(full);
    }
  }
}

purgeDir(dstDir);
fs.rmSync(dstDir, { recursive: true, force: true });
copyTree(srcDir, dstDir);
console.log("Synced ui/dist -> android/app/src/main/assets/web");
