const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const metadata = require("../package.json");
const lock = require("../package-lock.json");

const app = path.resolve(__dirname, "..");
const dist = path.join(app, "dist");
const usage = "npm --prefix .\\app run dist -- [--trial 正整数]";
// Versions and SHA-512 values used by electron-builder 26.0.12.
const nsisTools = [
  ["nsis-3.0.4.1", "VKMiizYdmNdJOWpRGz4trl4lD++BvYP2irAXpMilheUP0pc93iKlWAoP843Vlraj8YG19CVn0j+dCo/hURz9+Q=="],
  ["nsis-resources-3.4.1", "Dqd6g+2buwwvoG1Vyf6BHR1b+25QMmPcwZx40atOT57gH27rkjOei1L0JTldxZu4NFoEmW4kJgZ3DlSWVON3+Q=="],
];

function run(executable, args, action, options = {}) {
  const { error, status, signal } = spawnSync(executable, args, { cwd: app, stdio: "inherit", ...options });
  if (error || status !== 0) throw new Error(`${action}失败：${error?.message || signal || `退出码 ${status}`}`);
}

function requireBuildDependencies() {
  for (const dependency of ["electron", "electron-builder", "app-builder-bin", "7zip-bin"]) {
    const installed = path.join(app, "node_modules", dependency, "package.json");
    if (!fs.existsSync(installed) || require(installed).version !== lock.packages[`node_modules/${dependency}`]?.version) {
      throw new Error(`打包依赖 ${dependency} 未安装或与锁文件不一致。请先运行 npm --prefix .\\app ci。`);
    }
  }
  if (lock.packages["node_modules/electron-builder"].version !== "26.0.12") {
    throw new Error("electron-builder 版本已变更，请先更新 NSIS 固定版本、校验值与缓存布局，再验证打包。");
  }
  if (!fs.existsSync(path.join(app, "node_modules", "electron", "dist", "electron.exe"))) {
    throw new Error("缺少 Electron 运行时。请先运行 npm --prefix .\\app ci。");
  }
  const python = path.join(app, "..", "python", "python.exe");
  if (!fs.existsSync(python)) throw new Error("缺少嵌入式 Python，请在仓库根目录准备完整的 Windows x64 python\\ 运行时。");
  run(python, ["-I", "-c", "import sys, sysconfig; sys.exit(0 if sys.version_info >= (3, 10) and sysconfig.get_platform() == 'win-amd64' else 'Expected Windows x64 Python 3.10+')"],
    "检查嵌入式 Python", { timeout: 15000 });
}

function prepareNsis(stage, offlineArchives) {
  const cache = path.join(stage, "cache");
  const sevenZip = path.join(app, "node_modules", "7zip-bin", "win", "x64", "7za.exe");
  const local = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "electron-builder", "Cache");
  for (const [name, checksum] of nsisTools) {
    const fileName = `${name}.7z`;
    const saved = path.join(dist, ".nsis-archives", fileName);
    const archive = path.join(stage, fileName);
    const source = offlineArchives ? path.resolve(offlineArchives, fileName)
      : [saved, local && path.join(local, name, fileName)].find(file => file && fs.existsSync(file));
    if (source) {
      if (!fs.existsSync(source)) throw new Error(`离线 NSIS 目录缺少 ${source}。请提供两份原版归档。`);
      fs.copyFileSync(source, archive);
    } else {
      const url = `https://github.com/electron-userland/electron-builder-binaries/releases/download/${name}/${fileName}`;
      run("curl.exe", ["-q", "--fail", "--location", "--silent", "--show-error", "--proto", "=https",
        "--proto-redir", "=https", "--connect-timeout", "10", "--max-time", "60", "--output", archive, url],
      `下载 ${fileName}（如遇 403，可用 WCCA_NSIS_ARCHIVES 指定离线归档目录）`);
    }
    const actual = createHash("sha512").update(fs.readFileSync(archive)).digest("base64");
    if (actual !== checksum) throw new Error(`NSIS SHA-512 校验失败：${source || fileName}。请更换为官方归档后重试。`);

    // Seed app-builder's exact cache paths before it runs; do not use its Windows download/rename step.
    run(sevenZip, ["x", archive, `-o${path.join(cache, "nsis", name)}`, "-y", "-bso0"], `解压 ${fileName}`);
    if (!source) {
      fs.mkdirSync(path.dirname(saved), { recursive: true });
      fs.renameSync(archive, saved);
    }
    console.log(`NSIS 校验通过：${fileName}`);
  }
  return cache;
}

function build(args) {
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  if (args.length && (args.length !== 2 || args[0] !== "--trial" ||
      !/^[1-9]\d*$/.test(args[1]) || !Number.isSafeInteger(Number(args[1])))) {
    throw new Error(`无效参数。用法：${usage}`);
  }
  const label = metadata.version + (args.length ? `-Trial${args[1]}` : "");
  const destination = path.join(dist, label);
  if (fs.existsSync(destination)) throw new Error(`输出目录已存在，不覆盖现有安装包：${destination}`);
  if (process.platform !== "win32" || process.arch !== "x64" || Number(process.versions.node.split(".")[0]) < 20) {
    throw new Error("请使用 Windows x64 和 Node.js 20 或更高版本打包。");
  }
  requireBuildDependencies();
  fs.mkdirSync(dist, { recursive: true });
  const stage = fs.mkdtempSync(path.join(dist, ".wcca-build-"));
  try {
    const cache = prepareNsis(stage, process.env.WCCA_NSIS_ARCHIVES);
    const output = path.join(stage, "output");
    const name = metadata.build.win.artifactName.replace("${version}", label).replace("${ext}", "exe");
    run(process.execPath, [path.join(app, "node_modules", "electron-builder", "cli.js"),
      "--win", "nsis", "--x64", "--publish", "never",
      `--config.directories.output=${output}`, `--config.win.artifactName=${name}`], "构建 Windows 安装包", {
      env: { ...process.env, ELECTRON_BUILDER_CACHE: cache,
        ELECTRON_BUILDER_NSIS_DIR: path.join(cache, "nsis", nsisTools[0][0]),
        CSC_IDENTITY_AUTO_DISCOVERY: "false", CSC_LINK: "", WIN_CSC_LINK: "",
        USE_SYSTEM_7ZA: "false", npm_config_offline: "true" },
    });
    const installer = path.join(output, name);
    if (!fs.statSync(installer).size) throw new Error(`构建未生成有效安装包：${installer}`);
    const publish = path.join(stage, "publish");
    fs.mkdirSync(publish);
    fs.renameSync(installer, path.join(publish, name));
    fs.renameSync(publish, destination);
    console.log(`安装包：${path.join(destination, name)}`);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
}

if (require.main === module) {
  try {
    build(process.argv.slice(2));
  } catch (error) {
    console.error(`WCCA 打包失败：${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { prepareNsis };
