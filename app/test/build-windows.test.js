const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { prepareNsis } = require("../scripts/build-windows.cjs");

function isolatedBuild(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-build-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const archiveFolder = fs.mkdirSync(path.join(root, "archives"), { recursive: true });
  const stage = fs.mkdirSync(path.join(root, "stage"), { recursive: true });
  return { archiveFolder, stage };
}

test("an explicitly selected offline NSIS directory does not fall back to machine caches", t => {
  const { archiveFolder, stage } = isolatedBuild(t);
  assert.throws(() => prepareNsis(stage, archiveFolder), /离线 NSIS 目录缺少/);
  assert.deepEqual(fs.readdirSync(stage), []);
});

test("a modified offline NSIS archive is rejected before extraction", t => {
  const { archiveFolder, stage } = isolatedBuild(t);
  fs.writeFileSync(path.join(archiveFolder, "nsis-3.0.4.1.7z"), "modified fixture");
  assert.throws(() => prepareNsis(stage, archiveFolder), /SHA-512 校验失败/);
  assert.equal(fs.existsSync(path.join(stage, "cache")), false);
});
