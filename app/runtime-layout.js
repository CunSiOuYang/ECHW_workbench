const fs = require("node:fs");
const path = require("node:path");

function resolveRuntime({ installationRoot, appData, packaged, executable, dataOverride,
  registrationOverride }) {
  return {
    installationRoot: path.resolve(installationRoot),
    dataRoot: path.resolve(dataOverride || (packaged
      ? path.join(appData, "WCCA-Agent", "data") : path.join(installationRoot, "data"))),
    registrationRoot: path.resolve(registrationOverride || path.join(appData, "WCCA-Agent")),
    executable: path.resolve(executable),
  };
}

function registerRuntime(layout) {
  fs.mkdirSync(layout.registrationRoot, { recursive: true });
  const file = path.join(layout.registrationRoot, "runtime.json");
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({
    schema_version: 1,
    protocol_version: 2,
    installation_root: layout.installationRoot,
    data_root: layout.dataRoot,
    executable_path: layout.executable,
  }), "utf8");
  fs.renameSync(temporary, file);
}

function seedComponentLibrary(layout) {
  fs.mkdirSync(layout.dataRoot, { recursive: true });
  const source = path.join(layout.installationRoot, "data", "components_db.json");
  const target = path.join(layout.dataRoot, "components_db.json");
  if (source === target || !fs.existsSync(source)) return;
  try {
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const protocolSource = path.join(layout.installationRoot, "data", "copilot_inbox", "README.md");
  const protocolTarget = path.join(layout.dataRoot, "copilot_inbox", "README.md");
  if (fs.existsSync(protocolSource)) {
    fs.mkdirSync(path.dirname(protocolTarget), { recursive: true });
    try {
      fs.copyFileSync(protocolSource, protocolTarget, fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

function appendRuntimeLog(layout, message, maximumBytes = 256 * 1024) {
  const directory = path.join(layout.dataRoot, "logs");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "lifecycle.log");
  const previous = path.join(directory, "lifecycle.previous.log");
  const line = `${new Date().toISOString()} ${String(message).slice(-4096)}\n`;
  if (fs.existsSync(file) && fs.statSync(file).size + Buffer.byteLength(line) > maximumBytes) {
    fs.rmSync(previous, { force: true });
    fs.renameSync(file, previous);
  }
  fs.appendFileSync(file, line, "utf8");
}

module.exports = { resolveRuntime, registerRuntime, seedComponentLibrary, appendRuntimeLog };