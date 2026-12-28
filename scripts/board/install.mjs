#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

const ARCHIVE_NAME = "board-web.zip";
const CHECKSUM_NAME = "board-web.zip.sha256";
const TAG_PREFIX = "board-";
const MARKER_FILENAME = ".t3-board-install.json";
const MARKER_MANAGED_BY = "t3code-board-installer";
const MAX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 20_000;

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC32_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function usageText() {
  return [
    "Usage:",
    "  node scripts/board/install.mjs --repo <owner/name> [--tag <board-...>] [--dir <path>]",
    "  node scripts/board/install.mjs --zip <local.zip> [--sha256 <file>] [--tag <board-...>] [--dir <path>]",
    "",
    "Options:",
    "  --repo <owner/name>  GitHub repository containing board-* releases (downloaded via gh)",
    "  --tag <tag>          Release tag to install (default: newest release starting with board-)",
    "  --dir <path>         Target directory (default: ~/.t3-board/web)",
    "  --zip <path>         Install from a local zip archive (expects <zip>.sha256 or --sha256)",
    "  --sha256 <path>      Checksum file path for --zip (default: <zip>.sha256)",
    "  -h, --help           Show this help message",
  ].join("\n");
}

function expandHome(inputPath, homeDir) {
  if (inputPath === "~") return homeDir;
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return NodePath.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

function normalizeForComparison(filePath) {
  const resolved = NodePath.resolve(filePath);
  return NodePath.sep === "\\" ? resolved.toLowerCase() : resolved;
}

function isSameOrInside(candidatePath, baseDir) {
  const candidate = normalizeForComparison(candidatePath);
  const base = normalizeForComparison(baseDir);
  if (candidate === base) return true;
  const prefix = base.endsWith(NodePath.sep) ? base : `${base}${NodePath.sep}`;
  return candidate.startsWith(prefix);
}

async function resolveThroughExistingAncestor(targetPath) {
  const resolved = NodePath.resolve(targetPath);
  const tail = [];
  let current = resolved;
  while (true) {
    try {
      const real = await NodeFSP.realpath(current);
      return tail.length === 0 ? real : NodePath.join(real, ...tail.reverse());
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const parent = NodePath.dirname(current);
      if (parent === current) return resolved;
      tail.push(NodePath.basename(current));
      current = parent;
    }
  }
}

async function assertSafeTargetDir(targetDir, homeDir) {
  const resolvedTarget = NodePath.resolve(targetDir);
  const parentDir = NodePath.dirname(resolvedTarget);
  if (parentDir === resolvedTarget) {
    throw new Error(`Refusing to install into filesystem root: ${resolvedTarget}`);
  }

  const dotT3 = NodePath.resolve(homeDir, ".t3");
  const realDotT3 = await resolveThroughExistingAncestor(dotT3);
  const realTarget = await resolveThroughExistingAncestor(resolvedTarget);

  if (
    isSameOrInside(resolvedTarget, dotT3) ||
    isSameOrInside(realTarget, dotT3) ||
    isSameOrInside(realTarget, realDotT3)
  ) {
    throw new Error(
      `Refusing to install inside ~/.t3 (${resolvedTarget}). Choose a separate folder such as ~/.t3-board/web.`,
    );
  }

  let stat;
  try {
    stat = await NodeFSP.lstat(resolvedTarget);
  } catch (error) {
    if (error?.code === "ENOENT") return { existed: false, hadMarker: false };
    throw error;
  }

  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Target path exists and is not a real directory: ${resolvedTarget}`);
  }

  const entries = await NodeFSP.readdir(resolvedTarget);
  if (entries.length === 0) {
    return { existed: true, hadMarker: false };
  }

  const markerPath = NodePath.join(resolvedTarget, MARKER_FILENAME);
  let markerRaw;
  try {
    const markerStat = await NodeFSP.lstat(markerPath);
    if (!markerStat.isFile()) {
      throw new Error("Marker is not a file");
    }
    markerRaw = await NodeFSP.readFile(markerPath, "utf8");
  } catch {
    throw new Error(
      `Refusing to write into non-empty folder "${resolvedTarget}": it was not created by this installer (missing ${MARKER_FILENAME}). Choose an empty or new folder.`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(markerRaw);
  } catch {
    parsed = null;
  }
  if (!parsed || parsed.managedBy !== MARKER_MANAGED_BY) {
    throw new Error(
      `Refusing to write into non-empty folder "${resolvedTarget}": ${MARKER_FILENAME} is invalid or belongs to another tool.`,
    );
  }

  return { existed: true, hadMarker: true };
}

export function parseSha256Text(text) {
  const cleaned = text.replace(/^\uFEFF/, "");
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-fA-F]{64})(?:[ \t]+\*?(.+))?$/.exec(line);
    if (match) {
      return match[1].toLowerCase();
    }
    throw new Error(`Invalid sha256 checksum format: "${line}"`);
  }
  throw new Error("Checksum file is empty.");
}

async function verifySha256(archivePath, checksumPath) {
  let checksumText;
  try {
    checksumText = await NodeFSP.readFile(checksumPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error(
        `Missing checksum file "${checksumPath}". Provide ${CHECKSUM_NAME} next to the zip or pass --sha256 <path>.`,
        { cause: error },
      );
    }
    throw error;
  }

  const expected = parseSha256Text(checksumText);
  const archiveBuffer = await NodeFSP.readFile(archivePath);
  const actual = NodeCrypto.createHash("sha256").update(archiveBuffer).digest("hex");
  if (actual !== expected) {
    throw new Error(
      `SHA-256 mismatch for "${archivePath}": expected ${expected}, got ${actual}. Existing installation was not modified.`,
    );
  }
  return { sha256: actual, archiveBuffer };
}

function normalizeArchivePath(rawName, isDirectory) {
  if (rawName.includes("\0")) {
    throw new Error(`Refusing archive entry with null byte: "${rawName}"`);
  }

  let normalized = rawName.replaceAll("\\", "/");
  if (normalized.startsWith("/")) {
    throw new Error(`Refusing archive entry with absolute path: "${rawName}"`);
  }
  if (/^[A-Za-z]:/.test(normalized)) {
    throw new Error(`Refusing archive entry with drive path: "${rawName}"`);
  }

  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  while (isDirectory && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }

  if (normalized === "" || normalized === ".") {
    if (isDirectory) return null;
    throw new Error(`Refusing archive entry with empty filename: "${rawName}"`);
  }

  if (normalized.endsWith("/")) {
    throw new Error(`Refusing invalid file entry path: "${rawName}"`);
  }

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(`Refusing archive entry that escapes target folder: "${rawName}"`);
    }
  }

  if (normalized === MARKER_FILENAME) {
    throw new Error(
      `Refusing archive entry that conflicts with installer marker "${MARKER_FILENAME}"`,
    );
  }

  return normalized;
}

function findEocdOffset(buf) {
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  for (let offset = buf.length - 22; offset >= minOffset; offset--) {
    if (buf.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLength = buf.readUInt16LE(offset + 20);
      if (offset + 22 + commentLength === buf.length) {
        return offset;
      }
    }
  }
  throw new Error("Invalid zip archive: End of Central Directory record not found.");
}

export function readZipEntries(buf) {
  if (buf.length < 22) {
    throw new Error("Invalid zip archive: file is too small.");
  }

  const eocdOffset = findEocdOffset(buf);
  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdDisk = buf.readUInt16LE(eocdOffset + 6);
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || cdDisk !== 0) {
    throw new Error("Unsupported multi-disk zip archive.");
  }
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("Unsupported ZIP64 archive.");
  }
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new Error(`Zip archive has too many entries (${entryCount}).`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error("Invalid zip archive: Central Directory extends past end of file.");
  }

  const files = new Map();
  const directories = new Set();
  let totalBytes = 0;
  let pos = cdOffset;

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cdOffset + cdSize) {
      throw new Error("Invalid zip archive: truncated Central Directory header.");
    }
    if (buf.readUInt32LE(pos) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error("Invalid zip archive: bad Central Directory signature.");
    }

    const versionMadeBy = buf.readUInt16LE(pos + 4);
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const externalAttrs = buf.readUInt32LE(pos + 38);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const headerEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdOffset + cdSize) {
      throw new Error("Invalid zip archive: Central Directory entry out of bounds.");
    }

    const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos = headerEnd;

    if ((flags & 0x0001) !== 0) {
      throw new Error(`Refusing encrypted zip entry: "${rawName}"`);
    }

    const hostSystem = versionMadeBy >>> 8;
    const unixFileType = hostSystem === 3 ? (externalAttrs >>> 16) & 0o170000 : 0;
    if (unixFileType === 0o120000) {
      throw new Error(`Refusing symlink entry in archive: "${rawName}"`);
    }
    if (unixFileType !== 0 && unixFileType !== 0o100000 && unixFileType !== 0o040000) {
      throw new Error(`Refusing special file entry in archive: "${rawName}"`);
    }

    const isDirectory =
      rawName.endsWith("/") ||
      rawName.endsWith("\\") ||
      unixFileType === 0o040000 ||
      ((externalAttrs & 0x10) !== 0 && uncompressedSize === 0 && compressedSize === 0);

    const relPath = normalizeArchivePath(rawName, isDirectory);
    if (relPath === null) continue;

    if (isDirectory) {
      directories.add(relPath);
      continue;
    }

    if (localHeaderOffset + 30 > cdOffset) {
      throw new Error(`Invalid zip archive: local header out of bounds for "${rawName}"`);
    }
    if (buf.readUInt32LE(localHeaderOffset) !== LOCAL_HEADER_SIGNATURE) {
      throw new Error(`Invalid zip archive: bad local header signature for "${rawName}"`);
    }

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw new Error(`Invalid zip archive: compressed data out of bounds for "${rawName}"`);
    }

    const compressed = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = compressed;
    } else if (method === 8) {
      data = NodeZlib.inflateRawSync(compressed);
    } else {
      throw new Error(`Unsupported zip compression method (${method}) for "${rawName}"`);
    }

    if (data.length !== uncompressedSize) {
      throw new Error(`Corrupt zip entry "${rawName}": uncompressed size mismatch.`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`Corrupt zip entry "${rawName}": CRC-32 mismatch.`);
    }

    totalBytes += data.length;
    if (totalBytes > MAX_UNCOMPRESSED_BYTES) {
      throw new Error("Refusing zip archive: total uncompressed size exceeds 512 MiB limit.");
    }

    if (files.has(relPath)) {
      throw new Error(`Refusing archive with duplicate entry: "${relPath}"`);
    }
    files.set(relPath, data);
  }

  for (const filePath of files.keys()) {
    if (directories.has(filePath)) {
      throw new Error(`Archive contains conflicting file and directory "${filePath}"`);
    }
    const parts = filePath.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const ancestor = parts.slice(0, depth).join("/");
      if (files.has(ancestor)) {
        throw new Error(`Archive contains conflicting file and directory "${ancestor}"`);
      }
    }
  }

  if (!files.has("index.html")) {
    throw new Error('Archive must contain "index.html" at its root.');
  }

  return files;
}

async function unpackToStaging(archiveBuffer, stagingDir) {
  const files = readZipEntries(archiveBuffer);
  await NodeFSP.mkdir(stagingDir, { recursive: true });
  const realStagingDir = await NodeFSP.realpath(stagingDir);

  for (const [relPath, data] of files) {
    const destPath = NodePath.resolve(realStagingDir, ...relPath.split("/"));
    if (!destPath.startsWith(`${realStagingDir}${NodePath.sep}`)) {
      throw new Error(`Refusing path outside staging folder: "${relPath}"`);
    }
    await NodeFSP.mkdir(NodePath.dirname(destPath), { recursive: true });
    await NodeFSP.writeFile(destPath, data);
  }

  const stagedIndex = NodePath.join(realStagingDir, "index.html");
  const indexStat = await NodeFSP.lstat(stagedIndex);
  if (!indexStat.isFile()) {
    throw new Error('Unpacked archive does not have a regular "index.html" at its root.');
  }

  return { files: new Set(files.keys()), stagingDir: realStagingDir };
}

async function ensureParentDirs(targetRoot, relPath) {
  const parts = relPath.split("/");
  let current = targetRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    current = NodePath.join(current, parts[i]);
    try {
      const stat = await NodeFSP.lstat(current);
      if (!stat.isDirectory()) {
        await NodeFSP.unlink(current);
        await NodeFSP.mkdir(current);
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      await NodeFSP.mkdir(current);
    }
  }
}

async function moveFileIntoPlace(srcPath, destPath) {
  try {
    const existing = await NodeFSP.lstat(destPath);
    if (existing.isDirectory()) {
      await NodeFSP.rm(destPath, { recursive: true, force: true });
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  await NodeFSP.rename(srcPath, destPath);
}

async function removeStaleEntries(currentDir, keepFiles, relPrefix) {
  const entries = await NodeFSP.readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const fullPath = NodePath.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await removeStaleEntries(fullPath, keepFiles, rel);
      const remaining = await NodeFSP.readdir(fullPath);
      if (remaining.length === 0) {
        await NodeFSP.rmdir(fullPath);
      }
    } else if (!keepFiles.has(rel) && rel !== MARKER_FILENAME) {
      await NodeFSP.unlink(fullPath);
    }
  }
}

// DesktopCustomFrontend watches the folder path and reloads only when index.html's
// mtime:size changes (serving 503 if index.html vanishes), so swap assets first,
// replace index.html atomically last, then prune stale files.
async function swapStagedIntoTarget({ stagingDir, targetDir, files, hadMarker, metadata }) {
  await NodeFSP.mkdir(targetDir, { recursive: true });

  const markerPath = NodePath.join(targetDir, MARKER_FILENAME);
  if (!hadMarker) {
    const tempMarker = NodePath.join(stagingDir, MARKER_FILENAME);
    await NodeFSP.writeFile(
      tempMarker,
      `${JSON.stringify({ ...metadata, status: "installing" }, null, 2)}\n`,
      "utf8",
    );
    await NodeFSP.rename(tempMarker, markerPath);
  }

  for (const relPath of files) {
    if (relPath === "index.html") continue;
    await ensureParentDirs(targetDir, relPath);
    const src = NodePath.join(stagingDir, ...relPath.split("/"));
    const dest = NodePath.join(targetDir, ...relPath.split("/"));
    await moveFileIntoPlace(src, dest);
  }

  const targetIndex = NodePath.join(targetDir, "index.html");
  let previousMtimeMs = 0;
  try {
    const prevStat = await NodeFSP.stat(targetIndex);
    previousMtimeMs = prevStat.mtimeMs;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  const stagedIndex = NodePath.join(stagingDir, "index.html");
  const nextMtimeMs = Math.max(Date.now(), previousMtimeMs + 1000);
  const nextDate = new Date(nextMtimeMs);
  await NodeFSP.utimes(stagedIndex, nextDate, nextDate);
  await moveFileIntoPlace(stagedIndex, targetIndex);

  const finalTempMarker = NodePath.join(stagingDir, MARKER_FILENAME);
  await NodeFSP.writeFile(finalTempMarker, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
  await NodeFSP.rename(finalTempMarker, markerPath);

  await removeStaleEntries(targetDir, files, "");
}

function runGh(args) {
  return NodeChildProcess.spawnSync("gh", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function assertGhReady() {
  const versionCheck = runGh(["--version"]);
  if (versionCheck.error?.code === "ENOENT") {
    throw new Error(
      'GitHub CLI ("gh") was not found on PATH. Install it from https://cli.github.com/ and run "gh auth login".',
    );
  }
  if (versionCheck.error) {
    throw new Error(`Failed to run "gh": ${versionCheck.error.message}`);
  }
  if (versionCheck.status !== 0) {
    throw new Error(`"gh --version" failed: ${(versionCheck.stderr || "").trim()}`);
  }

  const authCheck = runGh(["auth", "status"]);
  if (authCheck.status !== 0) {
    const detail = (authCheck.stderr || authCheck.stdout || "").trim();
    throw new Error(
      `GitHub CLI ("gh") is not signed in. Run "gh auth login" and try again.${detail ? `\n${detail}` : ""}`,
    );
  }
}

function resolveLatestBoardTag(repo) {
  const list = runGh([
    "release",
    "list",
    "--repo",
    repo,
    "--limit",
    "100",
    "--json",
    "tagName,isDraft,isPrerelease,publishedAt,createdAt",
  ]);
  if (list.status !== 0) {
    const detail = (list.stderr || list.stdout || "").trim();
    throw new Error(`Failed to list releases for "${repo}": ${detail}`);
  }

  let releases;
  try {
    releases = JSON.parse(list.stdout);
  } catch {
    throw new Error(`Could not parse "gh release list" output for "${repo}".`);
  }

  const matching = releases
    .map((release, index) => ({ release, index }))
    .filter(
      ({ release }) =>
        release &&
        !release.isDraft &&
        typeof release.tagName === "string" &&
        release.tagName.startsWith(TAG_PREFIX),
    );

  if (matching.length === 0) {
    throw new Error(
      `No release with tag starting with "${TAG_PREFIX}" was found in "${repo}". Publish one (for example "${TAG_PREFIX}0.1.17-1") or pass --tag.`,
    );
  }

  matching.sort((a, b) => {
    const timeA = Date.parse(a.release.publishedAt || a.release.createdAt || "") || 0;
    const timeB = Date.parse(b.release.publishedAt || b.release.createdAt || "") || 0;
    if (timeB !== timeA) return timeB - timeA;
    return a.index - b.index;
  });

  return matching[0].release.tagName;
}

function downloadReleaseAssets(repo, tag, downloadDir) {
  const download = runGh([
    "release",
    "download",
    tag,
    "--repo",
    repo,
    "--dir",
    downloadDir,
    "--pattern",
    ARCHIVE_NAME,
    "--pattern",
    CHECKSUM_NAME,
  ]);
  if (download.status !== 0) {
    const detail = (download.stderr || download.stdout || "").trim();
    throw new Error(`Failed to download ${ARCHIVE_NAME} from ${repo}@${tag}: ${detail}`);
  }
}

export function extractT3VersionFromTag(tag) {
  if (typeof tag !== "string") return null;
  const numbered = /^board-v?(.+)-(\d+)$/.exec(tag.trim());
  if (numbered) return numbered[1];
  const bare = /^board-v?(\d+\.\d+\..+)$/.exec(tag.trim());
  return bare ? bare[1] : null;
}

async function warnIfServerVersionDiffers(tag, homeDir) {
  const tagVersion = extractT3VersionFromTag(tag);
  if (!tagVersion) return;

  const runtimePath = NodePath.join(homeDir, ".t3", "userdata", "server-runtime.json");
  let raw;
  try {
    raw = await NodeFSP.readFile(runtimePath, "utf8");
  } catch {
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }

  const serverVersion =
    typeof parsed?.serverVersion === "string" ? parsed.serverVersion.trim() : "";
  if (!serverVersion || serverVersion === tagVersion) return;

  console.warn(
    `Warning: release tag "${tag}" targets T3 Code ${tagVersion}, but ${runtimePath} reports serverVersion ${serverVersion}.`,
  );
  console.warn(
    `Rebase and rebuild the fork for ${serverVersion} if the desktop app shows compatibility issues (see docs/BOARD.md).`,
  );
}

function parseCliArgs(argv) {
  const { values, positionals } = NodeUtil.parseArgs({
    args: argv,
    options: {
      repo: { type: "string" },
      tag: { type: "string" },
      dir: { type: "string" },
      zip: { type: "string" },
      sha256: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
    strict: true,
  });

  if (positionals.length > 0) {
    throw new Error(`Unexpected positional arguments: ${positionals.join(" ")}`);
  }

  return values;
}

export async function runInstall(argv) {
  const args = parseCliArgs(argv);
  if (args.help) {
    console.log(usageText());
    return;
  }

  if (args.repo && args.zip) {
    throw new Error("Specify either --repo or --zip, not both.");
  }
  if (!args.repo && !args.zip) {
    throw new Error(
      `Missing required --repo <owner/name> (or --zip <local.zip>).\n\n${usageText()}`,
    );
  }
  if (args.repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(args.repo)) {
    throw new Error(`Invalid --repo "${args.repo}". Expected "owner/name".`);
  }
  if (args.tag && !/^[A-Za-z0-9._+-]+$/.test(args.tag)) {
    throw new Error(`Invalid --tag "${args.tag}".`);
  }

  const homeDir = NodeOS.homedir();
  const rawDir = args.dir
    ? expandHome(args.dir, homeDir)
    : NodePath.join(homeDir, ".t3-board", "web");
  const targetDir = NodePath.resolve(rawDir);

  const { hadMarker } = await assertSafeTargetDir(targetDir, homeDir);

  let downloadDir = null;
  let stagingDir = null;

  try {
    let archivePath;
    let checksumPath;
    let resolvedTag = args.tag ?? null;

    if (args.zip) {
      archivePath = NodePath.resolve(expandHome(args.zip, homeDir));
      checksumPath = args.sha256
        ? NodePath.resolve(expandHome(args.sha256, homeDir))
        : `${archivePath}.sha256`;
    } else {
      assertGhReady();
      resolvedTag = args.tag ?? resolveLatestBoardTag(args.repo);
      downloadDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-board-download-"));
      downloadReleaseAssets(args.repo, resolvedTag, downloadDir);
      archivePath = NodePath.join(downloadDir, ARCHIVE_NAME);
      checksumPath = NodePath.join(downloadDir, CHECKSUM_NAME);
    }

    const { sha256, archiveBuffer } = await verifySha256(archivePath, checksumPath);

    const parentDir = NodePath.dirname(targetDir);
    await NodeFSP.mkdir(parentDir, { recursive: true });
    stagingDir = NodePath.join(
      parentDir,
      `.t3-board-stage-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`,
    );

    const { files, stagingDir: realStagingDir } = await unpackToStaging(archiveBuffer, stagingDir);
    stagingDir = realStagingDir;

    await swapStagedIntoTarget({
      stagingDir,
      targetDir,
      files,
      hadMarker,
      metadata: {
        managedBy: MARKER_MANAGED_BY,
        version: 1,
        repo: args.repo ?? null,
        tag: resolvedTag,
        sha256,
        installedAt: new Date().toISOString(),
      },
    });

    if (resolvedTag) {
      await warnIfServerVersionDiffers(resolvedTag, homeDir);
    }

    const finalDir = await NodeFSP.realpath(targetDir);
    console.log(`Installed board frontend${resolvedTag ? ` (${resolvedTag})` : ""} to:`);
    console.log(`  ${finalDir}`);
    console.log("");
    if (hadMarker) {
      console.log(
        "If T3 Code is already using this folder, it will reload automatically when it detects the updated index.html.",
      );
      console.log("");
    }
    console.log("One-time setup in T3 Code:");
    console.log(
      "  1. Open View > Use Custom Frontend… (press Alt to show the menu on Windows and Linux).",
    );
    console.log("  2. Paste the folder path above and choose Trust and Use.");
    console.log("");
    console.log("To switch back to the bundled frontend anytime:");
    console.log("  View > Restore Bundled Frontend");
  } finally {
    if (stagingDir) {
      await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
    if (downloadDir) {
      await NodeFSP.rm(downloadDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

const isMain =
  process.argv[1] !== undefined &&
  // Node gives this module its real path, so a folder reached through a link must be resolved too.
  (await NodeFSP.realpath(process.argv[1]).catch(() => null)) ===
    (await NodeFSP.realpath(NodeURL.fileURLToPath(import.meta.url)));

if (isMain) {
  runInstall(process.argv.slice(2)).catch((error) => {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
