/**
 * Superadmin domain configuration operations.
 * (C) 2026 TekMonks. All rights reserved.
 */
const login = require(`${LOGINAPP_CONSTANTS.API_DIR}/login.js`);
const domainManager = require(`${LOGINAPP_CONSTANTS.LIB_DIR}/domainManager.js`);

exports.doService = async (jsonReq, _servObject, headers) => {
	if (!login.isSuperAdmin(headers)) {
		LOG.error("Domain configuration operation rejected for non-superadmin.");
		return {...CONSTANTS.FALSE_RESULT, reason: "securityerror"};
	}

	if (!jsonReq || !jsonReq.operation) {
		LOG.error("Domain configuration operation missing.");
		return {...CONSTANTS.FALSE_RESULT, reason: "invalidoperation"};
	}

	try {
		if (jsonReq.operation == "read") {
			const config = domainManager.getConfig();
			const pendingDomains = await domainManager.getPendingDomains();
			return {...CONSTANTS.TRUE_RESULT, config, pendingDomains};
		}

		if (jsonReq.operation == "update") {
			const config = await domainManager.updateConfig(jsonReq.config);
			const pendingDomains = await domainManager.getPendingDomains();
			return {...CONSTANTS.TRUE_RESULT, config, pendingDomains};
		}

		LOG.error(`Unknown domain configuration operation: ${jsonReq.operation}`);
		return {...CONSTANTS.FALSE_RESULT, reason: "invalidoperation"};
	} catch (err) {
		LOG.error(`Domain configuration operation failed: ${err}`);
		return {...CONSTANTS.FALSE_RESULT, reason: "internal"};
	}
};
