/**
 * Superadmin domain whitelist and blacklist editor.
 */
import {i18n} from "/framework/js/i18n.mjs";
import {util} from "/framework/js/util.mjs";
import {apimanager as apiman} from "/framework/js/apimanager.mjs";
import {monkshu_component} from "/framework/js/monkshu_component.mjs";

const COMPONENT_PATH = util.getModulePath(import.meta), API_DOMAINOPERATIONS = "domainoperations",
	ROWS_PER_PAGE = 25;

async function elementConnected(element) {
	const backendURL = element.getAttribute("backendurl");
	const result = await apiman.rest(`${backendURL}/${API_DOMAINOPERATIONS}`, "POST", {operation:"read"}, true);
	if (!result?.result) {
		_showError(domain_manager.getShadowRootByHost(element), await i18n.get("DomainConfigError"));
		return;
	}
	const memory = domain_manager.getMemory(element.id);
	memory.config = result.config;
	memory.pendingDomains = result.pendingDomains || [];
	memory.pages = {whitelist:1, blacklist:1};
	memory.pages = {whitelist:1, blacklist:1};
	await domain_manager.bindData(await _createData(result.config, result.pendingDomains),
		domain_manager.getHostElementID(element));
}

async function save(containedElement) {
	const host = domain_manager.getHostElement(containedElement),
		shadowRoot = domain_manager.getShadowRootByContainedElement(containedElement),
		config = _getConfig(host);

	shadowRoot.querySelector("span#error").textContent = "";
	shadowRoot.querySelector("span#status").textContent = "";
	const result = await apiman.rest(`${host.getAttribute("backendurl")}/${API_DOMAINOPERATIONS}`,
		"POST", {operation:"update", config}, true);
	if (!result?.result) {
		_showError(shadowRoot, await i18n.get("DomainConfigError"));
		return;
	}

	const memory = domain_manager.getMemory(host.id);
	memory.config = result.config;
	memory.pendingDomains = result.pendingDomains || [];
	memory.pages = {whitelist:1, blacklist:1};
	await domain_manager.bindData(await _createData(result.config, result.pendingDomains),
		domain_manager.getHostElementID(containedElement));
	domain_manager.getShadowRootByHost(host).querySelector("span#status").textContent =
		await i18n.get("DomainConfigUpdated");
}

async function approvePending(containedElement) {
	const host = domain_manager.getHostElement(containedElement), domain = containedElement.dataset.domain,
		config = _getConfig(host);
	config.whitelist = _addDomain(config.whitelist, domain);
	config.blacklist = config.blacklist.filter(item => item != domain);
	_setConfig(host, config);
	await save(containedElement);
}

async function rejectPending(containedElement) {
	const host = domain_manager.getHostElement(containedElement), domain = containedElement.dataset.domain,
		config = _getConfig(host);
	config.blacklist = _addDomain(config.blacklist, domain);
	config.whitelist = config.whitelist.filter(item => item != domain);
	_setConfig(host, config);
	await save(containedElement);
}

async function addDomain(containedElement, list) {
	const host = domain_manager.getHostElement(containedElement),
		shadowRoot = domain_manager.getShadowRootByContainedElement(containedElement),
		input = shadowRoot.querySelector(`input#new-${list}`),
		domain = _normalizeDomain(input.value);
	if (!domain) return;

	const config = _getConfig(host), otherList = list == "whitelist" ? "blacklist" : "whitelist";
	config[list] = _addDomain(config[list], domain);
	config[otherList] = config[otherList].filter(item => item != domain);
	_setConfig(host, config);
	await _render(host);
}

async function moveDomain(containedElement, sourceList) {
	const host = domain_manager.getHostElement(containedElement), domain = containedElement.dataset.domain,
		config = _getConfig(host), targetList = sourceList == "whitelist" ? "blacklist" : "whitelist";
	config[sourceList] = config[sourceList].filter(item => item != domain);
	config[targetList] = _addDomain(config[targetList], domain);
	_setConfig(host, config);
	await _render(host);
}

async function removeDomain(containedElement, list) {
	const host = domain_manager.getHostElement(containedElement), domain = containedElement.dataset.domain,
		config = _getConfig(host);
	config[list] = config[list].filter(item => item != domain);
	_setConfig(host, config);
	await _render(host);
}

async function changePage(containedElement, list, offset) {
	const host = domain_manager.getHostElement(containedElement), memory = domain_manager.getMemory(host.id),
		totalPages = Math.max(1, Math.ceil((memory.config?.[list]?.length || 0)/ROWS_PER_PAGE));
	memory.pages[list] = Math.min(totalPages, Math.max(1, memory.pages[list]+offset));
	await _render(host);
}

async function _createData(config, pendingDomains, pages={}) {
	const pending = (pendingDomains || []).map(domain => ({domain}));
	const whitelistDomains = config?.whitelist || [], blacklistDomains = config?.blacklist || [];
	const whitelistTotalPages = Math.max(1, Math.ceil(whitelistDomains.length/ROWS_PER_PAGE));
	const blacklistTotalPages = Math.max(1, Math.ceil(blacklistDomains.length/ROWS_PER_PAGE));
	const whitelistPage = Math.min(whitelistTotalPages, Math.max(1, pages.whitelist || 1)),
		blacklistPage = Math.min(blacklistTotalPages, Math.max(1, pages.blacklist || 1));
	return {
		DomainEditorTitle: await i18n.get("DomainEditorTitle"),
		DomainEditorSubtitle: await i18n.get("DomainEditorSubtitle"),
		PendingDomainsTitle: await i18n.get("PendingDomainsTitle"),
		PendingDomainsSubtitle: await i18n.get("PendingDomainsSubtitle"),
		PendingCount: await i18n.get("PendingCount") + ` (${pending.length})`,
		NoPendingDomains: await i18n.get("NoPendingDomains"),
		ApproveDomain: await i18n.get("ApproveDomain"),
		RejectDomain: await i18n.get("RejectDomain"),
		WhitelistTitle: await i18n.get("WhitelistTitle"),
		BlacklistTitle: await i18n.get("BlacklistTitle"),
		AddDomain: await i18n.get("AddDomain"),
		AddDomainPlaceholder: await i18n.get("AddDomainPlaceholder"),
		DomainColumn: await i18n.get("DomainColumn"),
		ActionsColumn: await i18n.get("ActionsColumn"),
		MoveToBlacklist: await i18n.get("MoveToBlacklist"),
		MoveToWhitelist: await i18n.get("MoveToWhitelist"),
		RemoveFromWhitelist: await i18n.get("RemoveFromWhitelist"),
		RemoveFromBlacklist: await i18n.get("RemoveFromBlacklist"),
		EmptyWhitelist: await i18n.get("EmptyWhitelist"),
		EmptyBlacklist: await i18n.get("EmptyBlacklist"),
		PreviousPage: await i18n.get("PreviousPage"),
		NextPage: await i18n.get("NextPage"),
		SaveDomains: await i18n.get("SaveDomains"),
		pendingDomains: pending,
		whitelistDomains: whitelistDomains.slice((whitelistPage-1)*ROWS_PER_PAGE, whitelistPage*ROWS_PER_PAGE)
			.map(domain => ({domain})),
		blacklistDomains: blacklistDomains.slice((blacklistPage-1)*ROWS_PER_PAGE, blacklistPage*ROWS_PER_PAGE)
			.map(domain => ({domain})),
		whitelistHasPrevious: whitelistPage > 1,
		whitelistHasNext: whitelistPage < whitelistTotalPages,
		blacklistHasPrevious: blacklistPage > 1,
		blacklistHasNext: blacklistPage < blacklistTotalPages,
		WhitelistPageStatus: `${whitelistPage} / ${whitelistTotalPages}`,
		BlacklistPageStatus: `${blacklistPage} / ${blacklistTotalPages}`
	};
}

const _getConfig = host => {
	const config = domain_manager.getMemory(host.id).config;
	return {whitelist:[...(config?.whitelist || [])], blacklist:[...(config?.blacklist || [])]};
};

const _setConfig = (host, config) => domain_manager.getMemory(host.id).config = config;

const _render = async host => {
	const memory = domain_manager.getMemory(host.id);
	await domain_manager.bindData(await _createData(memory.config, memory.pendingDomains, memory.pages), host.id);
};

const _normalizeDomain = domain => typeof domain == "string" ? domain.trim().toLowerCase() : "";
const _addDomain = (domains, domain) => [...new Set([...domains, _normalizeDomain(domain)])].filter(Boolean).sort();

const _showError = (shadowRoot, message) => {
	shadowRoot.querySelector("span#error").textContent = message;
};

export const domain_manager = {trueWebComponentMode:true, elementConnected, save, approvePending, rejectPending,
	addDomain, moveDomain, removeDomain, changePage};
monkshu_component.register("domain-manager", `${COMPONENT_PATH}/domain-manager.html`, domain_manager);
