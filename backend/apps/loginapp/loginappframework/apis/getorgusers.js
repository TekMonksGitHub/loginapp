/**
 * Returns the users for the given org. 
 * (C) 2015 TekMonks. All rights reserved.
 */
const userid = require(`${LOGINAPP_CONSTANTS.LIB_DIR}/userid.js`);
const login = require(`${LOGINAPP_CONSTANTS.API_DIR}/login.js`);

exports.doService = async (jsonReq, _, headers) => {
	if (!validateRequest(jsonReq)) {LOG.error("Validation failure."); return CONSTANTS.FALSE_RESULT;}
    
	const isSuperadmin = login.isSuperAdmin(headers);
	LOG.info(isSuperadmin ? "Got get all users request from superadmin." : "Got get users request for org: " + jsonReq.org);

	const result = isSuperadmin ? await userid.getAllUsers() :
		await userid.getUsersForRootOrgExcludingRole(jsonReq.org, LOGINAPP_CONSTANTS.ROLES.SUPERADMIN);

	if (result.result) LOG.info(isSuperadmin ? "Sending all users to superadmin." : `Sending user list for org: ${jsonReq.org}`);
	else LOG.error(isSuperadmin ? "Unable to fetch all users, DB error." : `Unable to fetch users for org: ${jsonReq.org}, DB error.`);

	return result;
}

const validateRequest = jsonReq => (jsonReq && jsonReq.org);
