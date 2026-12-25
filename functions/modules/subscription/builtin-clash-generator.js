/**
 * 内置 Clash 配置生成器
 * 不依赖外部 subconverter，直接将节点 URL 转换为完整 Clash 配置
 * 支持 dialer-proxy、reality-opts 等特殊参数
 */

import { urlsToClashProxies } from '../../utils/url-to-clash.js';
import { getUniqueName } from './name-utils.js';
import { isMetaCore } from './user-agent-utils.js';
import {
    POLICY_GROUPS,
    RULE_SETS,
    getBuiltinRules,
    getRemoteProviderDefinitions,
    DEFAULT_SELECT_GROUP,
    DEFAULT_RELAY_GROUP,
    pruneProxyGroups
} from './builtin-rules-provider.js';
import yaml from 'js-yaml';

/**
 * 清理字符串中的控制字符（保留换行和制表符）
 * @param {string} str - 输入字符串
 * @returns {string} 清理后的字符串
 */
function cleanControlChars(str) {
    if (typeof str !== 'string') return str;
    // 移除控制字符，但保留换行(\n)、回车(\r)、制表符(\t)
    // eslint-disable-next-line no-control-regex
    return str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

/**
 * 递归清理对象中所有字符串的控制字符
 * @param {any} obj - 输入对象
 * @returns {any} 清理后的对象
 */
function deepCleanControlChars(obj) {
    if (obj === null || obj === undefined) return obj;

    if (typeof obj === 'string') {
        return cleanControlChars(obj);
    }

    if (Array.isArray(obj)) {
        return obj.map(item => deepCleanControlChars(item));
    }

    if (typeof obj === 'object') {
        const cleaned = {};
        for (const [key, value] of Object.entries(obj)) {
            cleaned[cleanControlChars(key)] = deepCleanControlChars(value);
        }
        return cleaned;
    }

    return obj;
}

/**
 * 处理重名节点，确保每个节点名称唯一
 * @param {Object[]} proxies - 代理对象数组
 */
function deduplicateNames(proxies) {
    const usedNames = new Map();
    proxies.forEach(proxy => {
        proxy.name = getUniqueName(proxy.name, usedNames);
    });
}

const CLAUDE_STRICT_GROUP_NAME = '🛡️ Claude 防直连';
const CLAUDE_UNSUPPORTED_REGION_REGEX = /(香港|澳门|中国|大陆|\bHK\b|\bHKG\b|Hong\s*Kong|\bMO\b|Macau|\bCN\b)/i;
const CLAUDE_RULE_MATCH_REGEX = /(?:^|,)(?:anthropic|claude\.(?:ai|com|gg)|claudeusercontent\.com|160\.79\.104\.0\/2[13]|153\.61\.208\.0\/20|2607:6bc0::)/i;
const CLAUDE_PREFERRED_REGION_ORDER = ['美国', '狮城', '新加坡', '日本', '台湾', '韩国', '英国', '德国'];

const NON_GLOBAL_ROUTING_GROUP_REGEX = /(直连|拦截|广告|净化|漏网|手[动選]切换|Claude|防直连|DIRECT|REJECT|FINAL)/i;
const PRIMARY_ENTRY_GROUP_REGEX = /(节点选择|自动选择|故障转移|负载均衡|总出口|Proxy|Select|Auto|Fallback)/i;
const SOURCE_GROUP_PREFIX_REGEX = /^(?:🏠|📦)\s*/u;

function buildBuiltinClaudeStrictGroup(proxyGroups, publicProxies) {
    const groupMap = new Map((proxyGroups || []).map(g => [g.name, g]));
    const hasDirect = (grp, visited = new Set()) => {
        if (!grp || !grp.name || visited.has(grp.name)) return false;
        visited.add(grp.name);
        for (const m of (grp.proxies || [])) {
            if (String(m || '').trim().toUpperCase() === 'DIRECT') return true;
            if (groupMap.has(m) && hasDirect(groupMap.get(m), visited)) return true;
        }
        return false;
    };

    const safeRegionGroups = (proxyGroups || [])
        .filter(g => {
            const name = String(g?.name || '').trim();
            if (!name || g.hidden) return false;
            if (NON_GLOBAL_ROUTING_GROUP_REGEX.test(name) || PRIMARY_ENTRY_GROUP_REGEX.test(name)) return false;
            if (!/节点|美国|新加坡|狮城|日本|台湾|韩国|英国|德国/.test(name)) return false;
            if (CLAUDE_UNSUPPORTED_REGION_REGEX.test(name)) return false;
            return !hasDirect(g);
        })
        .map(g => g.name)
        .sort((a, b) => {
            const idxA = CLAUDE_PREFERRED_REGION_ORDER.findIndex(r => a.includes(r));
            const idxB = CLAUDE_PREFERRED_REGION_ORDER.findIndex(r => b.includes(r));
            if (idxA !== -1 && idxB !== -1) return idxA - idxB;
            if (idxA !== -1) return -1;
            if (idxB !== -1) return 1;
            return 0;
        });

    const allNodes = (publicProxies || []).map(p => p?.name).filter(Boolean);
    const preferredNodes = allNodes.filter(n => !CLAUDE_UNSUPPORTED_REGION_REGEX.test(n));
    const fallbackNodes = preferredNodes.length > 0 ? preferredNodes : allNodes;

    return {
        name: CLAUDE_STRICT_GROUP_NAME,
        type: 'select',
        proxies: Array.from(new Set([...safeRegionGroups, ...fallbackNodes, 'REJECT']))
    };
}

function injectBuiltinClaudeStrictRules(existingRules) {
    const cleaned = (existingRules || []).filter(r => !CLAUDE_RULE_MATCH_REGEX.test(String(r || '')));
    const strictRules = [
        `DOMAIN-SUFFIX,claude.ai,${CLAUDE_STRICT_GROUP_NAME}`,
        `DOMAIN-SUFFIX,claude.com,${CLAUDE_STRICT_GROUP_NAME}`,
        `DOMAIN-SUFFIX,claude.gg,${CLAUDE_STRICT_GROUP_NAME}`,
        `DOMAIN-SUFFIX,claudeusercontent.com,${CLAUDE_STRICT_GROUP_NAME}`,
        `DOMAIN-SUFFIX,anthropic.com,${CLAUDE_STRICT_GROUP_NAME}`,
        `DOMAIN-KEYWORD,anthropic,${CLAUDE_STRICT_GROUP_NAME}`,
        `IP-CIDR,160.79.104.0/21,${CLAUDE_STRICT_GROUP_NAME},no-resolve`,
        `IP-CIDR,153.61.208.0/20,${CLAUDE_STRICT_GROUP_NAME},no-resolve`,
        `IP-CIDR6,2607:6bc0::/32,${CLAUDE_STRICT_GROUP_NAME},no-resolve`
    ];
    return [...strictRules, ...cleaned];
}

function buildBuiltinGlobalGroup(proxyGroups, publicProxies) {
    if (!Array.isArray(proxyGroups) || proxyGroups.length === 0) return null;
    if (proxyGroups.some(g => String(g?.name || '').trim().toUpperCase() === 'GLOBAL')) return null;

    const autoEntryGroups = [];
    const selectEntryGroups = [];
    const regionOrMainGroups = [];
    const sourceGroups = [];

    proxyGroups.forEach(group => {
        const name = String(group?.name || '').trim();
        if (!name || group.hidden) return;
        if (NON_GLOBAL_ROUTING_GROUP_REGEX.test(name)) return;

        const isAutoType = ['url-test', 'fallback', 'load-balance'].includes(String(group?.type || '').toLowerCase());
        if (PRIMARY_ENTRY_GROUP_REGEX.test(name)) {
            if (isAutoType || /(自动选择|故障转移|负载均衡|Auto|Fallback)/i.test(name)) {
                autoEntryGroups.push(name);
            } else {
                selectEntryGroups.push(name);
            }
        } else if (SOURCE_GROUP_PREFIX_REGEX.test(name)) {
            sourceGroups.push(name);
        } else {
            regionOrMainGroups.push(name);
        }
    });

    const hasStructuredSubGroups = regionOrMainGroups.length > 0 || sourceGroups.length > 0;
    const nodeNames = hasStructuredSubGroups
        ? []
        : (publicProxies || []).map(p => p?.name).filter(Boolean);

    const members = Array.from(new Set([
        ...autoEntryGroups,
        ...sourceGroups,
        ...regionOrMainGroups,
        ...(hasStructuredSubGroups ? [] : selectEntryGroups),
        ...nodeNames,
        'DIRECT',
        'REJECT'
    ]));
    if (members.length === 0) return null;
    return { name: 'GLOBAL', type: 'select', proxies: members };
}

/**
 * 移除仅供内部分组使用、不能输出到 Clash/Mihomo 配置的字段。
 * @param {Object[]} proxies
 * @returns {Object[]}
 */
function stripInternalProxyFields(proxies) {
    return proxies.map(proxy => {
        const { metadata, ...publicProxy } = proxy;
        return publicProxy;
    });
}

/**
 * 为 Mihomo/Meta 生成链式代理节点。
 * 当前 Meta 内核不再支持 relay 策略组语义，应通过 dialer-proxy 让落地节点经由入口节点拨号。
 * @param {Object[]} proxies 原始代理对象（保留内部 metadata）
 * @param {Object[]} publicProxies 输出用代理对象（不含内部字段）
 * @param {Object[]} proxyGroups 策略组定义
 * @returns {{proxies: Object[], proxyGroups: Object[]}}
 */
function applyMihomoRelayDialerProxy(proxies, publicProxies, proxyGroups) {
    const relayGroup = proxyGroups.find(group => group.name === '🔗 链式代理');
    if (!relayGroup) {
        return { proxies: publicProxies, proxyGroups };
    }

    const chainProxies = publicProxies.map(proxy => ({
        ...proxy,
        name: `🔗 链式代理 - ${proxy.name}`,
        'dialer-proxy': '入口节点'
    }));
    const chainNames = chainProxies.map(proxy => proxy.name);

    const nextProxyGroups = proxyGroups.map(group => {
        if (group.name === '🔗 链式代理') {
            return {
                ...group,
                // Meta/Mihomo 不再使用 relay group。保持上一版可用结构：
                // “链式代理”直接选择带 dialer-proxy 的落地副本；同时隐藏“落地节点”分组，避免多一层选择造成误解。
                type: 'select',
                proxies: chainNames
            };
        }
        if (group.name === '落地节点') {
            return null;
        }
        return group;
    }).filter(Boolean);

    return {
        proxies: [...publicProxies, ...chainProxies],
        proxyGroups: pruneProxyGroups(nextProxyGroups, [...proxies, ...chainProxies])
    };
}

/**
 * 生成内置 Clash 配置
 * @param {string} nodeList - 节点列表（换行分隔的 URL）
 * @param {Object} options - 配置选项
 * @returns {string} Clash YAML 配置
 */
export function generateBuiltinClashConfig(nodeList, options = {}) {
    const {
        fileName = 'MiSub',
        enableUdp = true,
        enableTfo = false,
        skipCertVerify = false,
        ruleLevel = 'std', // [New] 支持 base, std, full
        userAgent = '',
        hiddifyCompatible = false
    } = options;
    const enableMihomoSyntax = Boolean(options.isMeta) || isMetaCore(userAgent, options.searchParams);
    const isHiddifyClient = hiddifyCompatible || /hiddify/i.test(userAgent || '');

    // 解析节点 URL 列表（先清理控制字符）
    const cleanedNodeList = cleanControlChars(nodeList);
    const nodeUrls = cleanedNodeList
        .split('\n')
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('#'));

    // 转换为 Clash 代理对象
    let proxies = urlsToClashProxies(nodeUrls, options);

    // 清理控制字符
    proxies = deepCleanControlChars(proxies);

    // 强制跳过证书验证
    // (已在 urlsToClashProxies 中全局处理)
    
    // 处理重名节点
    deduplicateNames(proxies);

    if (proxies.length === 0) {
        return '# No valid proxies found\nproxies: []\n';
    }

    // 生成 YAML
    try {
        const levelKey = (ruleLevel || 'std').toUpperCase();
        const rawRules = isHiddifyClient
            ? ['MATCH,🚀 节点选择']
            : getBuiltinRules(levelKey, 'clash');

        // 生成策略组并执行引用修剪
        const policyGroupsFactory = POLICY_GROUPS[levelKey] || POLICY_GROUPS.STD;
        let proxyGroups = policyGroupsFactory(proxies, options);
        proxyGroups = pruneProxyGroups(proxyGroups, proxies);
        
        // 提取远程 Provider 定义。Hiddify 4.x 的 Clash 转 sing-box 解析对 rule-providers 兼容性较差，
        // 自动识别为 Hiddify 时降级为纯 MATCH 规则，避免导入时报 unable to determine config format。
        const ruleProviders = isHiddifyClient ? {} : getRemoteProviderDefinitions('clash', rawRules);

        // 转换规则行为最终字符串
        const clashRules = rawRules.map(r => {
            if (typeof r === 'string') return r;
            if (r.type === 'rule-provider') return `RULE-SET,${r.provider},${r.target}`;
            return null;
        }).filter(Boolean);

        let publicProxies = stripInternalProxyFields(proxies);
        if (levelKey === 'RELAY' && enableMihomoSyntax) {
            const relayConfig = applyMihomoRelayDialerProxy(proxies, publicProxies, proxyGroups);
            publicProxies = relayConfig.proxies;
            proxyGroups = relayConfig.proxyGroups;
        }

        if (!isHiddifyClient) {
            if (!proxyGroups.some(g => g.name === CLAUDE_STRICT_GROUP_NAME)) {
                const claudeGroup = buildBuiltinClaudeStrictGroup(proxyGroups, publicProxies);
                const insertPos = proxyGroups.length > 0 ? 1 : 0;
                proxyGroups = [
                    ...proxyGroups.slice(0, insertPos),
                    claudeGroup,
                    ...proxyGroups.slice(insertPos)
                ];
            }
            const globalGroup = buildBuiltinGlobalGroup(proxyGroups, publicProxies);
            if (globalGroup) {
                proxyGroups = [...proxyGroups, globalGroup];
            }
        }

        const finalClashRules = isHiddifyClient ? clashRules : injectBuiltinClaudeStrictRules(clashRules);

        // 基础配置
        const config = {
            'mixed-port': 7890,
            'allow-lan': true,
            'mode': 'rule',
            'log-level': 'info',
            'external-controller': ':9090',

            'dns': {
                'enable': true,
                'listen': '0.0.0.0:1053',
                'default-nameserver': ['223.5.5.5', '1.1.1.1'],
                'enhanced-mode': 'fake-ip',
                'fake-ip-range': '198.18.0.1/16',
                'fake-ip-filter': ['*.lan', '*.localhost'],
                'nameserver': [
                    'https://dns.alidns.com/dns-query',
                    'https://doh.pub/dns-query'
                ]
            },

            'proxies': publicProxies,
            'profile': {
                'store-selected': true,
                'subscription-url': options.managedConfigUrl || ''
            },

            'proxy-groups': proxyGroups,
            ...(Object.keys(ruleProviders).length ? { 'rule-providers': ruleProviders } : {}),
            'rules': finalClashRules
        };

        let yamlStr = yaml.dump(config, {
            indent: 2,
            lineWidth: -1,
            noRefs: true,
            quotingType: '"',
            forceQuotes: false
        });

        // 最终清理，确保输出没有控制字符
        return cleanControlChars(yamlStr);
    } catch (e) {
        console.error('[BuiltinClash] Generation failed:', e);
        // Fallback: 至少返回包含节点的有效 YAML 结构，而不是传回会导致 Clash 报错的 Base64
        const fallbackProxies = Array.isArray(proxies) ? stripInternalProxyFields(proxies) : [];
        const selectGroup = (ruleLevel || '').toUpperCase() === 'RELAY' ? DEFAULT_RELAY_GROUP : DEFAULT_SELECT_GROUP;
        const fallbackYaml = `proxies:\n${fallbackProxies.map(p => `  - ${JSON.stringify(p)}`).join('\n')}\n` +
                             `proxy-groups:\n  - name: ${selectGroup}\n    type: select\n    proxies: ${JSON.stringify(fallbackProxies.map(p => p.name))}\n` +
                             `rules:\n  - MATCH,${selectGroup}\n`;
        return fallbackYaml;
    }
}

/**
 * 仅生成代理列表（不包含完整配置）
 * @param {string} nodeList - 节点列表
 * @returns {string} 仅包含 proxies 部分的 YAML
 */
export function generateProxiesOnly(nodeList) {
    const cleanedNodeList = cleanControlChars(nodeList);
    const nodeUrls = cleanedNodeList
        .split('\n')
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('#'));

    let proxies = urlsToClashProxies(nodeUrls);

    // 清理控制字符
    proxies = deepCleanControlChars(proxies);

    // 处理重名节点
    deduplicateNames(proxies);

    try {
        const publicProxies = stripInternalProxyFields(proxies);
        let yamlStr = yaml.dump({ proxies: publicProxies }, {
            indent: 2,
            lineWidth: -1,
            noRefs: true
        });

        return cleanControlChars(yamlStr);
    } catch (e) {
        const fallbackProxies = Array.isArray(proxies) ? stripInternalProxyFields(proxies) : [];
        return `proxies:\n${fallbackProxies.map(p => `  - ${JSON.stringify(p)}`).join('\n')}\n`;
    }
}
