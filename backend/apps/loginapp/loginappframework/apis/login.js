/**
 * Logs a user in. 
 * (C) 2015 TekMonks. All rights reserved.
 */
const utils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const totp = require(`${LOGINAPP_CONSTANTS.LIB_DIR}/totp.js`);
const userid = require(`${LOGINAPP_CONSTANTS.LIB_DIR}/userid.js`);
const register = require(`${LOGINAPP_CONSTANTS.API_DIR}/register.js`);
const domainManager = require(`${LOGINAPP_CONSTANTS.LIB_DIR}/domainManager.js`);
const jwttokenmanager = APIREGISTRY.getExtension("JWTTokenManager");
const queueExecutor = require(`${CONSTANTS.LIBDIR}/queueExecutor.js`);
const { OAuth2Client } = require('google-auth-library');


const DEFAULT_QUEUE_DELAY = 500, LOGIN_LISTENERS_MEMORY_KEY = "__org_monkshu_loginapp_login_listeners", 
	LOGINS_MEMORY_KEY = "__org_monkshu_loginapp_logins", REASONS = { BAD_PASSWORD: "badpw", BAD_ID: "badid", 
		BAD_OTP: "badotp", BAD_APPROVAL: "notapproved", OK: "allok", UNKNOWN: "unknown", DOMAIN_ERROR: "domainerror" };

exports.init = _ => {
	jwttokenmanager.addListener((event, object) => {
		if (event == "token_generated") try {
			const token = ("Bearer "+object.token).toLowerCase(); 
			const logins = CLUSTER_MEMORY.get(LOGINS_MEMORY_KEY) || {};
			logins[token] = {id: object.response.id, org: object.response.org, name: object.response.name, role: object.response.role}; 
			CLUSTER_MEMORY.set(LOGINS_MEMORY_KEY, logins);
		} catch (err) {LOG.error(`Could not init home for the user with ID ${object.response.id}, name ${object.response.name}, error was: ${err}`);}

		if (event == "token_expired") {
			const logins = CLUSTER_MEMORY.get(LOGINS_MEMORY_KEY) || {};
			const token = ("Bearer "+object.token).toLowerCase();
			delete logins[token]; CLUSTER_MEMORY.set(LOGINS_MEMORY_KEY, logins);
		}
	});
}

exports.addLoginListener = (modulePath, functionName) => {
	const loginlisteners = CLUSTER_MEMORY.get(LOGIN_LISTENERS_MEMORY_KEY, []);
	loginlisteners.push({modulePath, functionName});
	CLUSTER_MEMORY.set(LOGIN_LISTENERS_MEMORY_KEY, loginlisteners);
}

exports.doService = async (jsonReq, servObject) => {
	if (jsonReq.id_token) {const result = await verifyGoogleToken(jsonReq); return result;}	// indicates Google SSO
	if (!validateRequest(jsonReq)) {LOG.error("Validation failure."); return CONSTANTS.FALSE_RESULT;}
	
	LOG.debug(`Got login request for ID ${jsonReq.id}`);

	if (!(await register.shouldAllowDomain(jsonReq, "id"))) {	// domain is not allowed, don't check anything else
		LOG.error(`Unable to login: ${jsonReq.name}, ID: ${jsonReq.id}, domain is not allowed.`);
		return {...CONSTANTS.FALSE_RESULT, reason: REASONS.DOMAIN_ERROR};
	}

	const result = await userid.checkPWPH(jsonReq.id, jsonReq.pwph); 

	result.tokenflag = false; 	// default assume login failed no JWT token will be generated
	if (result.result && result.approved) {	// perform second factor
		//dma flag is to disable mutifactor authentication
		if (jsonReq?.dma === true || result.totpsec === LOGINAPP_CONSTANTS.TOTP_BYPASS_FLAG) { 
			result.result = true; result.tokenflag = true; result.reason = REASONS.OK;
			LOG.info(`User ${result.id} logged in with MFA bypassed.`);
		} else {
			result.result = totp.verifyTOTP(result.totpsec, jsonReq.otp); 
			if (!result.result) {LOG.error(`Bad OTP given for: ${result.id}.`); result.reason = REASONS.BAD_OTP;}
			else {result.tokenflag = true; result.reason = REASONS.OK;}	// ID is OK, password is OK, OTP is OK, and user is approved
		}
	} else if (result.result && (!result.approved)) {
		LOG.info(`User not approved, ${result.id}.`); result.reason = REASONS.BAD_APPROVAL;
	} else {
		result.reason = result.reason == userid.NO_ID ? REASONS.BAD_ID : result.reason == userid.BAD_PASSWORD ? REASONS.BAD_PASSWORD : REASONS.UNKNOWN;
		LOG.error(`${result.reason == REASONS.BAD_ID?"Bad id":result.reason == REASONS.BAD_PASSWORD?"Bad password":"Unknown reason for login failure"} for login request for ID: ${jsonReq.id}.`);
	}

	const keysBeforeListeners = Object.keys(result);	// anything a listener adds below is meant for the UI, so it is returned
	if (result.tokenflag && (!(await _informLoginListeners(result)))) {	// inform login listeners and give them a chance to veto the login
		result.tokenflag = false; result.result = false;
		if (result.reason == REASONS.OK || (!result.reason)) result.reason = REASONS.UNKNOWN;	// if the listener didn't add a reason for veto, then make the reason unknown
	}

	if (result.tokenflag) {	// tokenflag means generate JWT, meaning login succeeded
		LOG.info(`User logged in: ${result.id}${LOGINAPP_CONSTANTS.CONF.verify_email_on_registeration?`, email verification status is ${result.verified}.`:"."}`); 
		const remoteIP = utils.getClientIP(servObject.req);	// api end closes the socket so when the queue task runs remote IP is lost.
		queueExecutor.add(async _=>{	// update login stats don't care much if it fails
			try { await userid.updateLoginStats(jsonReq.id, Date.now(), remoteIP); }
			catch(err) {LOG.error(`Error updating login stats for ID ${jsonReq.id}. Error is ${err}.`);}
		}, undefined, true, LOGINAPP_CONSTANTS.CONF.login_update_delay||DEFAULT_QUEUE_DELAY);
	} else LOG.error(`Bad login or not approved for ID: ${jsonReq.id}.`);

	if (!result.tokenflag) return {result: false, reason: result.reason};

	const listenerAdditions = Object.fromEntries(Object.entries(result).filter(([key]) => !keysBeforeListeners.includes(key)));
	return {result: true, tokenflag: true, id: result.id, name: result.name, org: result.org,
		domain: result.domain, role: result.role, totpsec: result.totpsec, 
		verified: result.verified==1?true:false, ...listenerAdditions};
}

exports.getID = headers => {
	if (!headers["authorization"]) return null; const logins = CLUSTER_MEMORY.get(LOGINS_MEMORY_KEY) || {};
	return logins[headers["authorization"].toLowerCase()]?logins[headers["authorization"].toLowerCase()].id:null;
}

exports.getOrg = headers => {
	if (!headers["authorization"]) return null; const logins = CLUSTER_MEMORY.get(LOGINS_MEMORY_KEY) || {};
	return logins[headers["authorization"].toLowerCase()]?logins[headers["authorization"].toLowerCase()].org:null;
}

exports.getKey = headers => APIREGISTRY.getExtension("apikeychecker").getIncomingAPIKey(headers);

exports.getOrgKeys = async headersOrOrg => {
	const orgIn = typeof headersOrOrg == "string" ? headersOrOrg : exports.getOrg(headersOrOrg);
	return await userid.getKeysForOrg(orgIn);
}

exports.setOrgKeys = async (headersOrOrg, keys) => {
	const orgIn = typeof headersOrOrg == "string" ? headersOrOrg : exports.getOrg(headersOrOrg);
	return await userid.setKeysForOrg(keys, orgIn);
}

exports.getRole = headers => {
	if (!headers["authorization"]) return null;
	const logins = CLUSTER_MEMORY.get(LOGINS_MEMORY_KEY) || {};
	return logins[headers["authorization"].toLowerCase()]?logins[headers["authorization"].toLowerCase()].role:null;
}

exports.isAdmin = headers => {
	const role = (exports.getRole(headers))?.toLowerCase();
	return role == LOGINAPP_CONSTANTS.ROLES.ADMIN.toLowerCase() ||
		role == LOGINAPP_CONSTANTS.ROLES.SUPERADMIN.toLowerCase();
}

exports.isSuperAdmin = headers => (exports.getRole(headers))?.toLowerCase() == LOGINAPP_CONSTANTS.ROLES.SUPERADMIN.toLowerCase();

exports.isIDAdminForOrg = async (id, org) => {
	const adminsForOrg = await userid.getAdminsForOrgOrSuborg(org); 
	if (adminsForOrg && adminsForOrg.includes(id)) return true; else return false;
}

exports.REASONS = REASONS;

const _informLoginListeners = async result => {
	const loginlisteners = CLUSTER_MEMORY.get(LOGIN_LISTENERS_MEMORY_KEY, []);
	for (const listener of loginlisteners) {
		const listenerFunction = require(listener.modulePath)[listener.functionName];
        const listenerFunctionResult = await listenerFunction(result);
		if (!listenerFunctionResult) return false; 
	}
    return true;
}

async function verifyGoogleToken(jsonReq) {
	LOG.info("Incoming verify Google auth token request: " + jsonReq.id_token);

	const {OAuth2Client} = require('google-auth-library'), googleClientID = LOGINAPP_CONSTANTS.CONF.google_auth_client_id;
	const googleClient = new OAuth2Client(googleClientID);

	try {
		const ticket = await googleClient.verifyIdToken({idToken: jsonReq.id_token, audience: googleClientID});
		const payload = ticket.getPayload();
		LOG.info("Google token payload: " + JSON.stringify(payload, null, 2));

		const email = payload.email, domain = payload.hd || "unknown.com", org = domain.split(".")[0].toLowerCase();

		if (!domainManager.isAllowedID(email)) return {
			success: false,
			reason: REASONS.DOMAIN_ERROR,
			id: email
		};

		// Check if user already exists
		const userExists = await userid.existsID(email);
		if (userExists.result) {
			LOG.info(`Existing Google user logging in: ${email}`);

			let role = "user";
			let approved = false;
			role = userExists.role || "user";
			approved = userExists.approved === 1;

			if (!approved) return {
				success: false,
				reason: REASONS.BAD_APPROVAL,
				id: email,
				name: payload.name,
				org: org,
				domain: domain
			};

			const res = {...CONSTANTS.TRUE_RESULT, success:true, id: email, org, role, approved, existing: false,
				name: payload.name, domain, verified: payload.email_verified,tokenflag: true };
			if (res.tokenflag && (!(await _informLoginListeners(res)))) {	// inform login listeners and give them a chance to veto the login
				res.tokenflag = false; res.result = false; 
				if (res.reason == REASONS.OK || (!res.reason)) res.reason = REASONS.UNKNOWN;	// if the listener didn't add a reason for veto, then make the reason unknown
			}
			return res;
		}
		// New user registration
		if (!domainManager.isAllowedDomain(domain)) return {
			success: false,
			reason: REASONS.DOMAIN_ERROR,
			id: email
		};

		const rootOrg = await userid.getRootOrgForDomain(domain);
		const usersInOrg = rootOrg ? await userid.getUsersForRootOrg(rootOrg) : false;
		const domainStatus = domainManager.getStatus(domain);
		const isFirstUser = !(await userid.hasUsers());
		if ((!isFirstUser) && rootOrg && domainStatus == "pending") return {
			success: false,
			reason: "domainpending",
			id: email
		};

		let role, approved, pendingSuperAdmin = false;
		if (isFirstUser) {
			try {
				await domainManager.whitelistDomain(domain);
			} catch (err) {
				LOG.error(`Unable to whitelist the first Google superadmin domain ${domain}: ${err}`);
				return {
					success: false,
					reason: "internal",
					id: email
				};
			}
			role = LOGINAPP_CONSTANTS.ROLES.SUPERADMIN;
			approved = 1;
		} else if (usersInOrg) {
			role = LOGINAPP_CONSTANTS.ROLES.USER;
			approved = LOGINAPP_CONSTANTS.CONF.new_users_need_approval_from_admin ? 0 : 1;
		} else {
			role = LOGINAPP_CONSTANTS.ROLES.ADMIN;
			approved = domainStatus == "whitelisted" ? 1 : 0;
			pendingSuperAdmin = domainStatus == "pending";
		}

		// Required fields for registration
		const name = payload.name || email.split("@")[0];
		const pwph = "GOOG_SSO"; // Indicates registered using GoogleSSO
		const totpSecret = "GOOG_SSO"; // Indicates registered using GoogleSSO
		const verified = 1;

		const registrationResult = await userid.register(email, name, org, pwph, totpSecret, role, approved,
			verified, domain);
		
		if ((!registrationResult) || (!registrationResult.result)) {
			LOG.error(`Google registration failed for ${email}. Reason: ${registrationResult?.reason}`);
			return {...CONSTANTS.FALSE_RESULT, reason: registrationResult?.reason || "DB registration failed"};
		}

		LOG.info(`Google user registered: ${email}, org: ${org}, role: ${role}, approved: ${approved === 1}`);
		const res = {
			...CONSTANTS.TRUE_RESULT,
			success: true,
			id: email,
			org: org,
			role: role,
			approved: approved === 1,
			existing: false,
			name: payload.name,
			domain: domain,
			verified: payload.email_verified,
			tokenflag: approved === 1,
			pending_superadmin: pendingSuperAdmin
		}
		if (res.tokenflag && (!(await _informLoginListeners(res)))) {	// inform login listeners and give them a chance to veto the login
			res.tokenflag = false; res.result = false; 
			if (res.reason == REASONS.OK || (!res.reason)) res.reason = REASONS.UNKNOWN;	// if the listener didn't add a reason for veto, then make the reason unknown
		}
		return res;

	} catch (error) {return {...CONSTANTS.FALSE_RESULT, error: error.message || String(error), idToken: jsonReq.id_token};}
}

const validateRequest = jsonReq => jsonReq && jsonReq.pwph && jsonReq.id && (jsonReq?.dma === true || jsonReq.otp !== undefined);
