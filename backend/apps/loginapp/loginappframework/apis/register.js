/**
 * Registers a new user. 
 * (C) 2020 TekMonks. All rights reserved.
 */
const mustache = require('mustache');
const utils = require(`${CONSTANTS.LIBDIR}/utils.js`);
const crypt = require(`${CONSTANTS.LIBDIR}/crypt.js`);
const totp = require(`${LOGINAPP_CONSTANTS.LIB_DIR}/totp.js`);
const mailer = require(`${LOGINAPP_CONSTANTS.LIB_DIR}/mailer.js`);
const userid = require(`${LOGINAPP_CONSTANTS.LIB_DIR}/userid.js`);
const ldapauth = require(`${LOGINAPP_CONSTANTS.LIB_DIR}/ldapauth.js`);
const domainManager = require(`${LOGINAPP_CONSTANTS.LIB_DIR}/domainManager.js`);
const queueExecutor = require(`${CONSTANTS.LIBDIR}/queueExecutor.js`);
const emailTemplate = require(`${LOGINAPP_CONSTANTS.CONF_DIR}/email.json`);

const DEFAULT_QUEUE_DELAY = 500, NEW_USER_LISTENERS_MEMORY_KEY = "__org_monkshu_loginapp_registeration_listeners", 
	REASONS = {ID_EXISTS: "exists", OTP_ERROR: "otp", INTERNAL_ERROR: "internal", PASSWORD_ERROR: "badpassword",
		SECURITY_ERROR: "securityerror", DOMAIN_ERROR: "domainerror", DOMAIN_PENDING: "domainpending",
		ID_DOESNT_EXIST: "iddoesntexist"};

exports.doService = async (jsonReq, servObject) => {
	if (!validateRequest(jsonReq)) {LOG.error("Validation failure."); return CONSTANTS.FALSE_RESULT;}
	else return exports.addUser(jsonReq, servObject);
}

exports.addUser = async (jsonReq, servObject, byAdmin=false) => {	
	LOG.debug("Got register request for ID: " + jsonReq.id);

	if (!(await exports.shouldAllowDomain(jsonReq, "id"))) {	// domain is not allowed
		LOG.error(`Unable to register: ${jsonReq.name}, ID: ${jsonReq.id}, domain is not allowed.`);
		return {...CONSTANTS.FALSE_RESULT, reason: REASONS.DOMAIN_ERROR};
	}
	const ldapUser = ((!byAdmin) && ldapauth.isEnabled()) ? await ldapauth.authenticate(jsonReq.id, jsonReq.pwph) : undefined;
	if (ldapUser === null) {
		LOG.error(`Unable to register: ${jsonReq.name}, ID: ${jsonReq.id}, the LDAP directory rejected the sign in.`);
		return {...CONSTANTS.FALSE_RESULT, reason: REASONS.PASSWORD_ERROR};
	}
	if (ldapUser?.name) jsonReq.name = ldapUser.name;	// the directory's copy is the true one
	if (ldapUser?.org) jsonReq.org = ldapUser.org;
	// dma is to disable mutifactor authentication
	if ((!byAdmin) && (jsonReq.dma !== true) && (!totp.verifyTOTP(jsonReq.totpSecret, jsonReq.totpCode))) {	// verify TOTP for non admin registrations
		LOG.error(`Unable to register: ${jsonReq.name}, ID: ${jsonReq.id}, wrong totp code`);
		return {...CONSTANTS.FALSE_RESULT, reason: REASONS.OTP_ERROR};
	}

	await exports.updateOrgAndDomain(jsonReq);

	if (!await exports.checkOrgAndDomainMatch(jsonReq)) {	// security check for org and domain match
		LOG.error(`Unable to register: ${jsonReq.name}, ID: ${jsonReq.id}, security error, org and domain mismatch.`);
		return {...CONSTANTS.FALSE_RESULT, reason: REASONS.SECURITY_ERROR};
	}

	const rootDomain = exports.getRootDomain(jsonReq), domainStatus = domainManager.getStatus(rootDomain),
		rootOrg = await userid.getRootOrgForDomain(rootDomain),
		existingUsersForThisUsersRootOrg = rootOrg?await userid.getUsersForRootOrg(rootOrg):false,
		isFirstUser = !(await userid.hasUsers());

	if (domainStatus == "blacklisted") {
		LOG.error(`Unable to register: ${jsonReq.name}, ID: ${jsonReq.id}, domain is blacklisted.`);
		return {...CONSTANTS.FALSE_RESULT, reason: REASONS.DOMAIN_ERROR};
	}

	if ((!isFirstUser) && (!byAdmin) && rootOrg && domainStatus == "pending") {
		LOG.info(`Registration suspended for pending domain ${rootDomain}, ID: ${jsonReq.id}.`);
		return {...CONSTANTS.FALSE_RESULT, reason: REASONS.DOMAIN_PENDING};
	}

	let role, approved, pendingSuperAdmin = false;
	if (isFirstUser) {
		try {
			await domainManager.whitelistDomain(rootDomain);
		} catch (err) {
			LOG.error(`Unable to whitelist the first superadmin domain ${rootDomain}: ${err}`);
			return {...CONSTANTS.FALSE_RESULT, reason: REASONS.INTERNAL_ERROR};
		}
		role = LOGINAPP_CONSTANTS.ROLES.SUPERADMIN;
		approved = 1;
	} else if (byAdmin) {
		if (jsonReq.role != LOGINAPP_CONSTANTS.ROLES.ADMIN && jsonReq.role != LOGINAPP_CONSTANTS.ROLES.USER)
			return {...CONSTANTS.FALSE_RESULT, reason: REASONS.SECURITY_ERROR};
		role = jsonReq.role;
		approved = jsonReq.approved;
	} else if (existingUsersForThisUsersRootOrg) {
		role = ldapUser?.role || LOGINAPP_CONSTANTS.ROLES.USER;
		approved = ldapauth.isEnabled() ? 1 :
			(LOGINAPP_CONSTANTS.CONF.new_users_need_approval_from_admin ? 0 : 1);
	} else {
		role = ldapUser?.role || LOGINAPP_CONSTANTS.ROLES.ADMIN;
		approved = domainStatus == "whitelisted" ? 1 : 0;
		pendingSuperAdmin = domainStatus == "pending";
	}

	const verifyEmail = byAdmin ? jsonReq.verifyEmail :
		(LOGINAPP_CONSTANTS.CONF.verify_email_on_registeration && (!ldapauth.isEnabled()) ? 1 : 0);

	const result = await userid.register(jsonReq.id, jsonReq.name, jsonReq.org, jsonReq.pwph, jsonReq.totpSecret || LOGINAPP_CONSTANTS.TOTP_BYPASS_FLAG, role, 
		approved, verifyEmail, jsonReq.domain);
	if ((!result) || ((!result.result) && result.reason != userid.ID_EXISTS)) LOG.error(`Unable to register: ${jsonReq.name}, ID: ${jsonReq.id} DB error.`);
	else if (!result.result) LOG.error(`Unable to register: ${jsonReq.name}, ID: ${jsonReq.id} exists already.`);

	result.tokenflag = result.result && result.approved == 1 ? true:false;
	if (result.result) if (!_informNewUserListners(result)) {	// inform listeners and watch for a veto
		LOG.error(`Listener veto for id ${jsonReq.id}, for org ${jsonReq.org}. Dropping the ID.`);
		try {userid.deleteUser(jsonReq.id)} catch(_) {};	// try to drop the account
		return {...CONSTANTS.FALSE_RESULT, reason: REASONS.INTERNAL_ERROR};
	}

	if (result.result && verifyEmail) {	// send verification email
		let mailVerificationResult = false; try{mailVerificationResult = await _emailAccountVerification(result.id, 
			result.name, result.org, jsonReq.lang, jsonReq.bgc);} catch (err) {LOG.error(`Unable to register: ${jsonReq.name}, ID: ${result.id} verification email error ${err}.`);}
		if (!mailVerificationResult) {
			try {userid.deleteUser(result.id)} catch(err) {LOG.err(`Unable to delete user on verification email failure, id is ${jsonReq.id}. Manual DB cleanup is required.`)};	// try to drop the account
			return {...CONSTANTS.FALSE_RESULT, reason: REASONS.INTERNAL_ERROR};
		}
	}

	if (result.result) {
		LOG.info(`User registered: ${result.name}, ID: ${result.id}, approval status is: ${result.approved==1?true:false}`); 
		if (result.approved && (!byAdmin)) queueExecutor.add(userid.updateLoginStats, [result.id, Date.now(), 
			utils.getClientIP(servObject.req)], true, LOGINAPP_CONSTANTS.CONF.login_update_delay||DEFAULT_QUEUE_DELAY);
		if (!result.approved) queueExecutor.add(_emailAdminNewRegistration, [result.id, result.name, result.org, jsonReq.lang, jsonReq.bgc], 
			true, DEFAULT_QUEUE_DELAY);
	}
	
	return {...result, needs_verification: verifyEmail, 
		reason:result.result?undefined:(result.reason==userid.ID_EXISTS?REASONS.ID_EXISTS:REASONS.INTERNAL_ERROR),
		approved: result.approved==1?true:false, pending_superadmin: pendingSuperAdmin};
}

exports.updateOrgAndDomain = async jsonReq => {
	const rootDomain = exports.getRootDomain(jsonReq), rootOrg = await userid.getRootOrgForDomain(rootDomain);
	
	LOG.info(`Set domain for ${jsonReq.id} to ${rootDomain}.`); 
	jsonReq.domain = rootDomain;
	
	if (!rootOrg) return;	// can't update to any other org, since domain is allowed this is probably first registration
	
	const suborgsForOrg = _arrayToLowercase(await userid.getSubOrgs(rootOrg));
	if (!suborgsForOrg.includes(jsonReq.org.toLowerCase())) {	// if the incoming org is not recognized set it to root org
		LOG.info(`Adjusted org for ${jsonReq.id} from ${jsonReq.org} to ${rootOrg}.`); 
		jsonReq.org = rootOrg;
	}
}

exports.getRootDomain = function(jsonReq, idProperty="id") {
	const domain = jsonReq[idProperty].indexOf("@") != -1 ? 
		jsonReq[idProperty].substring(jsonReq[idProperty].indexOf("@")+1).toLowerCase() : "undefined"
	return domain;
}

exports.shouldAllowDomain = async function(jsonReq, idProperty) {
	return await userid.shouldAllowID(jsonReq[idProperty]);
}

exports.checkOrgAndDomainMatch = async function (jsonReq, idProperty, mustHaveDomains) {
	const rootDomain = exports.getRootDomain(jsonReq, idProperty).toLowerCase(), 
		rootOrg = await userid.getRootOrg(jsonReq.org), 
		domainsForOrg = _arrayToLowercase(await userid.getDomainsForOrg(rootOrg||jsonReq.org));
	// if this organization currently has no domains registered then return true unless caller insists we must have domains
	if ((!domainsForOrg) || (!domainsForOrg.length)) if (mustHaveDomains) return false; else return true;

	if (domainsForOrg.includes(rootDomain)) return true;	// matches
}

exports.addNewUserListener = (modulePath, functionName) => {
	const newuserListeners = CLUSTER_MEMORY.get(NEW_USER_LISTENERS_MEMORY_KEY, []);
	newuserListeners.push({modulePath, functionName});
	CLUSTER_MEMORY.set(NEW_USER_LISTENERS_MEMORY_KEY, newuserListeners);
}

exports.REASONS = REASONS;

async function _emailAccountVerification(id, name, org, lang, bgc) {
	const cryptID = crypt.encrypt(id), cryptTime = crypt.encrypt(utils.getUnixEpoch().toString()), 
        action_url = LOGINAPP_CONSTANTS.CONF.base_url + Buffer.from(`${LOGINAPP_CONSTANTS.CONF.verify_url}?e=${encodeURIComponent(cryptID)}&t=${encodeURIComponent(cryptTime)}${bgc?`&bgc=${encodeURIComponent(bgc)}`:""}`).toString("base64"),
        button_code_pre = mustache.render(emailTemplate.button_code_pre, {action_url}), 
			button_code_post = mustache.render(emailTemplate.button_code_post, {action_url}),
        email_title = mustache.render(emailTemplate[`${lang||"en"}_verifyemail_title`], {name, org, action_url}),
        email_html = mustache.render(emailTemplate[`${lang||"en"}_verifyemail_html`], {name, org, button_code_pre,
			button_code_post}),
        email_text = mustache.render(emailTemplate[`${lang||"en"}_verifyemail_text`], {name, org, action_url});

	return await mailer.email(id, email_title, email_html, email_text);
}

async function _emailAdminNewRegistration(id, name, org, lang, bgc) {
	const admins = await userid.getAdminsFor(id); if (!admins) {LOG.error(`No admins found for user ${id}, skipping notifying new registration for the org.`); return;}
	for (const admin of admins) {	// email all admins that a new user has registered and needs approval
		const email = admin.id, adminname = admin.name, 
		action_url = LOGINAPP_CONSTANTS.CONF.base_url + Buffer.from(`${LOGINAPP_CONSTANTS.CONF.login_url}${bgc?`?bgc=${encodeURIComponent(bgc)}`:""}`).toString("base64"),
		button_code_pre = mustache.render(emailTemplate.button_code_pre, {action_url}), 
		button_code_post = mustache.render(emailTemplate.button_code_post, {action_url}),
		email_title = mustache.render(emailTemplate[`${lang||"en"}_newregistrationemail_title`], {adminname, org, name, id, action_url}),
		email_html = mustache.render(emailTemplate[`${lang||"en"}_newregistrationemail_html`], {adminname, org, name, id, button_code_pre,
			button_code_post}),
		email_text = mustache.render(emailTemplate[`${lang||"en"}_newregistrationemail_text`], {adminname, org, name, id, action_url});
		if (!(await mailer.email(email, email_title, email_html, email_text))) LOG.error(`Unable to notify the admin at ${email} for the new user registration of ID ${id}.`);
	}
}

const _arrayToLowercase = array => {
	if (!array) return array;
	const retArray = []; for (const element of array) retArray.push(element.toLowerCase()); return retArray;
}


const _informNewUserListners = async result => {
	const newuserListeners = CLUSTER_MEMORY.get(NEW_USER_LISTENERS_MEMORY_KEY, []);
	for (const listener of newuserListeners) {
		const listenerFunction = require(listener.modulePath)[listener.functionName];
		if (!(await listenerFunction(result))) return false; return true; 
	}
}

const validateRequest = jsonReq => jsonReq && jsonReq.pwph && jsonReq.id && jsonReq.name && jsonReq.org && jsonReq.lang && (jsonReq?.dma === true || (jsonReq.totpSecret && jsonReq.totpCode));