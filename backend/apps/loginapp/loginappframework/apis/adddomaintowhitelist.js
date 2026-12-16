/**
 * Adds a domain to the whitelist.
 * (C) 2026 TekMonks. All rights reserved.
 */
const path = require("path");
const memfs = require(`${CONSTANTS.LIBDIR}/memfs.js`);
const ID_BLACK_WHITE_LISTS = require(`${LOGINAPP_CONSTANTS.CONF_DIR}/idblackwhitelists.json`);
const ID_BLACK_WHITE_LISTS_CONFIG_PATH = path.resolve(`${LOGINAPP_CONSTANTS.CONF_DIR}/idblackwhitelists.json`);

exports.doService = async jsonReq => {
	if (!_validateRequest(jsonReq)) {
		LOG.error("Invalid domain whitelist request.");
		return {...CONSTANTS.FALSE_RESULT, reason: "invaliddomain"};
	}

	const domain = _normalizeDomain(jsonReq.domain);
	try {
		const updatedConfig = {
			blacklist: ID_BLACK_WHITE_LISTS.blacklist.filter(item => item != domain),
			whitelist: [...new Set([...ID_BLACK_WHITE_LISTS.whitelist, domain])].sort()
		};

		await memfs.writeFile(ID_BLACK_WHITE_LISTS_CONFIG_PATH, `${JSON.stringify(updatedConfig, null, 4)}\n`);
		Object.assign(ID_BLACK_WHITE_LISTS, updatedConfig);  // update in-memory config
		return {...CONSTANTS.TRUE_RESULT, domain};
	} catch (err) {
		LOG.error(`Unable to add domain to whitelist: ${err}`);
		return {...CONSTANTS.FALSE_RESULT};
	}
};

const _normalizeDomain = domain => domain.trim().toLowerCase();
const _validateRequest = jsonReq => jsonReq && jsonReq.domain && typeof jsonReq.domain == "string" && jsonReq.domain.trim().length > 0;
