/**
 * Returns the users for the given org. 
 * (C) 2015 TekMonks. All rights reserved.
 */
const userid = require(`${LOGINAPP_CONSTANTS.LIB_DIR}/userid.js`);
const login = require(`${LOGINAPP_CONSTANTS.API_DIR}/login.js`);

exports.doService = async (_, __, headers) => {
	const userOrg = login.getOrg(headers);
	const isSuperadmin = login.isSuperAdmin(headers);
	LOG.info(isSuperadmin ? "Got get all users request from superadmin." : "Got get users request for org: " + userOrg);

	const result = isSuperadmin ? await userid.getAllUsers() :
		await userid.getUsersForRootOrgExcludingRole(userOrg, LOGINAPP_CONSTANTS.ROLES.SUPERADMIN);

	if (result.result) LOG.info(isSuperadmin ? "Sending all users to superadmin." : `Sending user list for org: ${userOrg}`);
	else LOG.error(isSuperadmin ? "Unable to fetch all users, DB error." : `Unable to fetch users for org: ${userOrg}, DB error.`);

	return result;
}
