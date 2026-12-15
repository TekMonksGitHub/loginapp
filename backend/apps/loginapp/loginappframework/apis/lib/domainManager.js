/**
 * Domain whitelist and blacklist management.
 * (C) 2026 TekMonks. All rights reserved.
 */
const fs = require("fs");
const path = require("path");

const CONFIG_PATH = path.resolve(`${LOGINAPP_CONSTANTS.CONF_DIR}/idblackwhitelists.json`);
const DB_PATH = path.resolve(`${LOGINAPP_CONSTANTS.DB_DIR}/loginapp.db`);
const DB_CREATION_SQLS = require(`${LOGINAPP_CONSTANTS.DB_DIR}/loginapp_dbschema.json`);
const db = require(`${CONSTANTS.LIBDIR}/db.js`).getDBDriver("sqlite", DB_PATH, DB_CREATION_SQLS);

const MEMORY_KEY = "__org_monkshu_loginapp_domain_config";

exports.initSync = _ => {
	const config = _readConfigSync();
	CLUSTER_MEMORY.set(MEMORY_KEY, config);
	return config;
};

exports.getConfig = _ => _cloneConfig(CLUSTER_MEMORY.get(MEMORY_KEY) || exports.initSync());

exports.getStatus = domain => {
	const normalizedDomain = _normalizeDomain(domain);
	const config = exports.getConfig();
	if (config.whitelist.includes(normalizedDomain)) return "whitelisted";
	if (config.blacklist.includes(normalizedDomain)) return "blacklisted";
	return "pending";
};

exports.isWhitelisted = domain => exports.getStatus(domain) == "whitelisted";
exports.isBlacklisted = domain => exports.getStatus(domain) == "blacklisted";
exports.isAllowedDomain = domain => !exports.isBlacklisted(domain);
exports.isAllowedID = id => {
	const normalizedID = _normalizeDomain(id);
	const domain = normalizedID.includes("@") ? normalizedID.substring(normalizedID.indexOf("@")+1) : normalizedID;
	const config = exports.getConfig();
	return !config.blacklist.includes(normalizedID) && !config.blacklist.includes(domain);
};

exports.getPendingDomains = async _ => {
	const rows = await db.getQuery("SELECT DISTINCT domain FROM users WHERE domain <> 'undefined' COLLATE NOCASE", []);
	if (!Array.isArray(rows)) throw new Error("Unable to read pending domains from the database.");

	const pendingDomains = [];
	for (const row of rows) {
		const domain = _normalizeDomain(row.domain);
		if (domain && exports.getStatus(domain) == "pending") pendingDomains.push(domain);
	}
	return pendingDomains.sort();
};

exports.updateConfig = async configInput => {
	const oldConfig = exports.getConfig(), newConfig = _validateAndNormalizeConfig(configInput);
	const changedDomains = _findChangedDomains(oldConfig, newConfig);
	const tempConfigPath = `${CONFIG_PATH}.tmp`;

	await fs.promises.writeFile(tempConfigPath, `${JSON.stringify(newConfig, null, 4)}\n`);
	await fs.promises.rename(tempConfigPath, CONFIG_PATH);

	try {
		if (changedDomains.length) {
			const commands = changedDomains.map(domain => ({
				cmd: "UPDATE users SET approved=? WHERE domain=? COLLATE NOCASE",
				params: [newConfig.whitelist.includes(domain) ? 1 : 0, domain]
			}));
			if (!(await db.runTransaction(commands))) throw new Error("Unable to update approval for changed domains.");
		}
	} catch (err) {
		await fs.promises.writeFile(CONFIG_PATH, `${JSON.stringify(oldConfig, null, 4)}\n`);
		throw err;
	}

	await CLUSTER_MEMORY.set(MEMORY_KEY, newConfig, true);
	return newConfig;
};

exports.whitelistDomain = async domain => {
	const normalizedDomain = _normalizeDomain(domain);
	if (!normalizedDomain || normalizedDomain == "undefined") return exports.getConfig();

	const config = exports.getConfig();
	if (config.whitelist.includes(normalizedDomain)) return config;

	return await exports.updateConfig({
		blacklist: config.blacklist.filter(item => item != normalizedDomain),
		whitelist: [...config.whitelist, normalizedDomain]
	});
};

const _readConfigSync = _ => _validateAndNormalizeConfig(
	JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8")));

const _validateAndNormalizeConfig = config => {
	if (!config || typeof config != "object" || Array.isArray(config)) throw new Error("Domain config must be an object.");
	if (!Array.isArray(config.blacklist) || !Array.isArray(config.whitelist))
		throw new Error("Domain config must contain blacklist and whitelist arrays.");

	const normalizeList = list => {
		const normalized = [];
		for (const domain of list) {
			if (typeof domain != "string") throw new Error("Domain config entries must be strings.");
			const normalizedDomain = _normalizeDomain(domain);
			if (normalizedDomain && !normalized.includes(normalizedDomain)) normalized.push(normalizedDomain);
		}
		return normalized.sort();
	};

	const blacklist = normalizeList(config.blacklist), whitelist = normalizeList(config.whitelist);
	const overlap = blacklist.filter(domain => whitelist.includes(domain));
	if (overlap.length) throw new Error(`Domains cannot be both blacklisted and whitelisted: ${overlap.join(", ")}`);

	return {blacklist, whitelist};
};

const _findChangedDomains = (oldConfig, newConfig) => {
	const allDomains = new Set([...oldConfig.blacklist, ...oldConfig.whitelist,
		...newConfig.blacklist, ...newConfig.whitelist]);
	const changedDomains = [];
	for (const domain of allDomains) if (!domain.includes("@"))
		if (_getStatusFromConfig(oldConfig, domain) != _getStatusFromConfig(newConfig, domain))
			changedDomains.push(domain);
	return changedDomains.sort();
};

const _getStatusFromConfig = (config, domain) => {
	if (config.whitelist.includes(domain)) return "whitelisted";
	if (config.blacklist.includes(domain)) return "blacklisted";
	return "pending";
};

const _normalizeDomain = domain => typeof domain == "string" ? domain.trim().toLowerCase() : "";
const _cloneConfig = config => ({blacklist: [...config.blacklist], whitelist: [...config.whitelist]});
