import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

const INSTALL_SCRIPT = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "install.mjs",
);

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

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawData = Buffer.isBuffer(entry.data)
      ? entry.data
      : Buffer.from(entry.data ?? "", "utf8");
    const compress = entry.compress === true;
    const method = compress ? 8 : 0;
    const body = compress ? NodeZlib.deflateRawSync(rawData) : rawData;
    const checksum = crc32(rawData);
    const versionMadeBy = entry.unixMode !== undefined ? (3 << 8) | 20 : 20;
    const externalAttrs = entry.unixMode !== undefined ? (entry.unixMode << 16) >>> 0 : 0;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(body.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(versionMadeBy, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(body.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt32LE(externalAttrs, 38);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBuf, body);
    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + body.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

async function writeZipFixture(dir, filename, entries, checksumOverride) {
  const zipPath = NodePath.join(dir, filename);
  const buf = buildZip(entries);
  await NodeFSP.writeFile(zipPath, buf);
  const sha = checksumOverride ?? NodeCrypto.createHash("sha256").update(buf).digest("hex");
  await NodeFSP.writeFile(`${zipPath}.sha256`, `${sha}  ${filename}\n`, "utf8");
  return { zipPath, sha };
}

function runInstaller(args, fakeHome) {
  const env = { ...process.env };
  if (fakeHome) {
    env.HOME = fakeHome;
    env.USERPROFILE = fakeHome;
    delete env.HOMEDRIVE;
    delete env.HOMEPATH;
  }
  return NodeChildProcess.spawnSync(process.execPath, [INSTALL_SCRIPT, ...args], {
    encoding: "utf8",
    env,
  });
}

async function exists(filePath) {
  try {
    await NodeFSP.lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

NodeTest.test("fresh install unpacks zip, writes marker, and prints setup steps", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-board-test-fresh-"));
  try {
    const fakeHome = NodePath.join(root, "home");
    const targetDir = NodePath.join(root, "install", "web");
    const { zipPath } = await writeZipFixture(root, "v1.zip", [
      { name: "./", data: "" },
      { name: "./index.html", data: "<!doctype html><title>v1</title>", compress: true },
      { name: "./assets/app-v1.js", data: "console.log('v1');", compress: true },
      { name: "./assets/style-v1.css", data: "body { color: black; }" },
    ]);

    const result = runInstaller(["--zip", zipPath, "--dir", targetDir], fakeHome);
    NodeAssert.equal(result.status, 0, result.stderr);
    NodeAssert.equal(
      await NodeFSP.readFile(NodePath.join(targetDir, "index.html"), "utf8"),
      "<!doctype html><title>v1</title>",
    );
    NodeAssert.equal(
      await NodeFSP.readFile(NodePath.join(targetDir, "assets", "app-v1.js"), "utf8"),
      "console.log('v1');",
    );
    NodeAssert.equal(await exists(NodePath.join(targetDir, ".t3-board-install.json")), true);
    NodeAssert.match(result.stdout, /View > Use Custom Frontend/);
    NodeAssert.match(result.stdout, /Alt/);
    NodeAssert.match(result.stdout, /Trust and Use/);
    NodeAssert.match(result.stdout, /View > Restore Bundled Frontend/);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});

NodeTest.test("update replaces files and removes stale assets and empty dirs", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-board-test-update-"));
  try {
    const fakeHome = NodePath.join(root, "home");
    const targetDir = NodePath.join(root, "install", "web");
    const v1 = await writeZipFixture(root, "v1.zip", [
      { name: "index.html", data: "<h1>v1</h1>" },
      { name: "assets/old-chunk.js", data: "old" },
      { name: "legacy/nested/file.txt", data: "stale" },
    ]);
    const first = runInstaller(["--zip", v1.zipPath, "--dir", targetDir], fakeHome);
    NodeAssert.equal(first.status, 0, first.stderr);

    const v2 = await writeZipFixture(root, "v2.zip", [
      { name: "index.html", data: "<h1>v2</h1>", compress: true },
      { name: "assets/new-chunk.js", data: "new", compress: true },
    ]);
    const second = runInstaller(["--zip", v2.zipPath, "--dir", targetDir], fakeHome);
    NodeAssert.equal(second.status, 0, second.stderr);

    NodeAssert.equal(
      await NodeFSP.readFile(NodePath.join(targetDir, "index.html"), "utf8"),
      "<h1>v2</h1>",
    );
    NodeAssert.equal(
      await NodeFSP.readFile(NodePath.join(targetDir, "assets", "new-chunk.js"), "utf8"),
      "new",
    );
    NodeAssert.equal(await exists(NodePath.join(targetDir, "assets", "old-chunk.js")), false);
    NodeAssert.equal(await exists(NodePath.join(targetDir, "legacy")), false);
    NodeAssert.equal(await exists(NodePath.join(targetDir, ".t3-board-install.json")), true);

    const siblings = await NodeFSP.readdir(NodePath.dirname(targetDir));
    NodeAssert.deepEqual(siblings, ["web"]);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});

NodeTest.test("bad checksum fails and leaves the old version intact", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-board-test-sha-"));
  try {
    const fakeHome = NodePath.join(root, "home");
    const targetDir = NodePath.join(root, "install", "web");
    const v1 = await writeZipFixture(root, "v1.zip", [
      { name: "index.html", data: "<h1>good-v1</h1>" },
      { name: "assets/app.js", data: "good" },
    ]);
    NodeAssert.equal(runInstaller(["--zip", v1.zipPath, "--dir", targetDir], fakeHome).status, 0);

    const bad = await writeZipFixture(
      root,
      "bad.zip",
      [
        { name: "index.html", data: "<h1>bad-v2</h1>" },
        { name: "assets/evil.js", data: "bad" },
      ],
      "0".repeat(64),
    );
    const failed = runInstaller(["--zip", bad.zipPath, "--dir", targetDir], fakeHome);
    NodeAssert.notEqual(failed.status, 0);
    NodeAssert.match(failed.stderr, /SHA-256 mismatch/i);

    NodeAssert.equal(
      await NodeFSP.readFile(NodePath.join(targetDir, "index.html"), "utf8"),
      "<h1>good-v1</h1>",
    );
    NodeAssert.equal(
      await NodeFSP.readFile(NodePath.join(targetDir, "assets", "app.js"), "utf8"),
      "good",
    );
    NodeAssert.equal(await exists(NodePath.join(targetDir, "assets", "evil.js")), false);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});

NodeTest.test("foreign non-empty folder is refused without modification", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-board-test-foreign-"));
  try {
    const fakeHome = NodePath.join(root, "home");
    const foreignDir = NodePath.join(root, "existing");
    await NodeFSP.mkdir(foreignDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(foreignDir, "notes.txt"), "keep me", "utf8");

    const v1 = await writeZipFixture(root, "v1.zip", [{ name: "index.html", data: "<h1>v1</h1>" }]);
    const result = runInstaller(["--zip", v1.zipPath, "--dir", foreignDir], fakeHome);
    NodeAssert.notEqual(result.status, 0);
    NodeAssert.match(result.stderr, /not created by this installer/i);
    NodeAssert.equal(
      await NodeFSP.readFile(NodePath.join(foreignDir, "notes.txt"), "utf8"),
      "keep me",
    );
    NodeAssert.equal(await exists(NodePath.join(foreignDir, "index.html")), false);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});

NodeTest.test("path traversal and symlink entries are refused", async () => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-board-test-traversal-"));
  try {
    const fakeHome = NodePath.join(root, "home");
    const targetDir = NodePath.join(root, "install", "web");

    const dotDot = await writeZipFixture(root, "dotdot.zip", [
      { name: "index.html", data: "<h1>x</h1>" },
      { name: "../escaped.txt", data: "nope" },
    ]);
    const resDotDot = runInstaller(["--zip", dotDot.zipPath, "--dir", targetDir], fakeHome);
    NodeAssert.notEqual(resDotDot.status, 0);
    NodeAssert.match(resDotDot.stderr, /escapes target folder/i);
    NodeAssert.equal(await exists(NodePath.join(root, "install", "escaped.txt")), false);

    const nestedEscape = await writeZipFixture(root, "nested.zip", [
      { name: "index.html", data: "<h1>x</h1>" },
      { name: "assets/../../escaped2.txt", data: "nope" },
    ]);
    const resNested = runInstaller(["--zip", nestedEscape.zipPath, "--dir", targetDir], fakeHome);
    NodeAssert.notEqual(resNested.status, 0);
    NodeAssert.match(resNested.stderr, /escapes target folder/i);

    const absolute = await writeZipFixture(root, "abs.zip", [
      { name: "index.html", data: "<h1>x</h1>" },
      { name: "/etc/passwd", data: "nope" },
    ]);
    const resAbs = runInstaller(["--zip", absolute.zipPath, "--dir", targetDir], fakeHome);
    NodeAssert.notEqual(resAbs.status, 0);
    NodeAssert.match(resAbs.stderr, /absolute path/i);

    const symlink = await writeZipFixture(root, "symlink.zip", [
      { name: "index.html", data: "<h1>x</h1>" },
      { name: "assets/link", data: "/etc/passwd", unixMode: 0o120777 },
    ]);
    const resSymlink = runInstaller(["--zip", symlink.zipPath, "--dir", targetDir], fakeHome);
    NodeAssert.notEqual(resSymlink.status, 0);
    NodeAssert.match(resSymlink.stderr, /symlink/i);

    NodeAssert.equal(await exists(targetDir), false);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
});

NodeTest.test(
  "missing root index.html and ~/.t3 target are refused, version mismatch warns",
  async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-board-test-guards-"));
    try {
      const fakeHome = NodePath.join(root, "home");
      const runtimeDir = NodePath.join(fakeHome, ".t3", "userdata");
      await NodeFSP.mkdir(runtimeDir, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(runtimeDir, "server-runtime.json"),
        JSON.stringify({ serverVersion: "0.1.18" }),
        "utf8",
      );

      const noRootIndex = await writeZipFixture(root, "nested-index.zip", [
        { name: "dist/index.html", data: "<h1>nested</h1>" },
      ]);
      const resNoIndex = runInstaller(
        ["--zip", noRootIndex.zipPath, "--dir", NodePath.join(root, "out")],
        fakeHome,
      );
      NodeAssert.notEqual(resNoIndex.status, 0);
      NodeAssert.match(resNoIndex.stderr, /index\.html/i);

      const valid = await writeZipFixture(root, "valid.zip", [
        { name: "index.html", data: "<h1>ok</h1>" },
      ]);
      const resDotT3 = runInstaller(
        ["--zip", valid.zipPath, "--dir", NodePath.join(fakeHome, ".t3", "board")],
        fakeHome,
      );
      NodeAssert.notEqual(resDotT3.status, 0);
      NodeAssert.match(resDotT3.stderr, /~\/\.t3/);

      const resWarn = runInstaller(
        [
          "--zip",
          valid.zipPath,
          "--tag",
          "board-0.1.17-1",
          "--dir",
          NodePath.join(root, "warn-out"),
        ],
        fakeHome,
      );
      NodeAssert.equal(resWarn.status, 0, resWarn.stderr);
      NodeAssert.match(resWarn.stderr, /Warning:.*0\.1\.17.*0\.1\.18/);

      const emptyPath = NodePath.join(root, "empty-bin");
      await NodeFSP.mkdir(emptyPath, { recursive: true });
      const envNoGh = {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        PATH: emptyPath,
        Path: emptyPath,
      };
      delete envNoGh.HOMEDRIVE;
      delete envNoGh.HOMEPATH;
      const resNoGh = NodeChildProcess.spawnSync(
        process.execPath,
        [INSTALL_SCRIPT, "--repo", "owner/repo", "--dir", NodePath.join(root, "no-gh")],
        { encoding: "utf8", env: envNoGh },
      );
      NodeAssert.notEqual(resNoGh.status, 0);
      NodeAssert.match(resNoGh.stderr, /GitHub CLI \("gh"\) was not found/);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);

NodeTest.test(
  "runs when started through a linked folder, as macOS temporary folders are",
  async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-board-link-"));
    try {
      const link = NodePath.join(root, "linked");
      await NodeFSP.symlink(NodePath.dirname(INSTALL_SCRIPT), link, "junction");
      const res = NodeChildProcess.spawnSync(
        process.execPath,
        [
          NodePath.join(link, "install.mjs"),
          "--zip",
          NodePath.join(root, "missing.zip"),
          "--dir",
          NodePath.join(root, "out"),
        ],
        { encoding: "utf8" },
      );
      // A script that did not start would exit 0 and say nothing.
      NodeAssert.notEqual(res.status, 0);
      NodeAssert.match(res.stderr, /Error:/);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  },
);
