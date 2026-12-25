import yaml from 'js-yaml';
import { clashFix } from '../../../utils/format-utils.js';
import { normalizeUnifiedTemplateModel } from '../template-model.js';

function mapGroupType(type) {
    const normalized = String(type || '').trim().toLowerCase();
    if (normalized === 'url-test' || normalized === 'fallback' || normalized === 'load-balance' || normalized === 'select') {
        return normalized;
    }
    return 'select';
}

function filterAutoSelectMembers(group) {
    const type = mapGroupType(group.type);
    const members = Array.isArray(group.members) ? group.members.filter(Boolean) : [];
    if (!['url-test', 'fallback', 'load-balance'].includes(type)) {
        return members;
    }
    return members.filter(member => !['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS'].includes(String(member).toUpperCase()));
}

const CLAUDE_STRICT_GROUP_NAME = '🛡️ Claude 防直连';
const CLAUDE_UNSUPPORTED_REGION_REGEX = /(香港|澳门|中国|大陆|\bHK\b|\bHKG\b|Hong\s*Kong|\bMO\b|Macau|\bCN\b)/i;
const CLAUDE_RULE_MATCH_REGEX = /(?:^|,)(?:anthropic|claude\.(?:ai|com|gg)|claudeusercontent\.com|160\.79\.104\.0\/2[13]|153\.61\.208\.0\/20|2607:6bc0::)/i;
const CLAUDE_PREFERRED_REGION_ORDER = ['美国', '新加坡', '日本', '台湾', '韩国', '英国', '德国'];

const NON_GLOBAL_ROUTING_GROUP_REGEX = /(直连|拦截|广告|净化|漏网|手[动選]切换|Claude|防直连|DIRECT|REJECT|FINAL)/i;
const PRIMARY_ENTRY_GROUP_REGEX = /(节点选择|自动选择|故障转移|负载均衡|Proxy|Select|Auto|Fallback)/i;
const SOURCE_GROUP_PREFIX_REGEX = /^(?:🏠|📦)\s*/u;

function groupContainsDirect(group, groupMap, visited = new Set()) {
    if (!group || !group.name || visited.has(group.name)) return false;
    visited.add(group.name);
    const members = Array.isArray(group.proxies) ? group.proxies : [];
    for (const member of members) {
        const upper = String(member || '').trim().toUpperCase();
        if (upper === 'DIRECT') return true;
        if (groupMap.has(member) && groupContainsDirect(groupMap.get(member), groupMap, visited)) {
            return true;
        }
    }
    return false;
}

function buildClaudeStrictGroup(renderedProxyGroups, renderedProxies) {
    const groupMap = new Map((renderedProxyGroups || []).map(g => [g.name, g]));

    // 1. 优先挑选绝不包含 DIRECT（含递归子组）且非港/澳/大陆的地区分组（按 美国 -> 新加坡 -> 日本 -> 台湾... 排序）
    const safeRegionGroups = (renderedProxyGroups || [])
        .filter(g => {
            const name = String(g?.name || '').trim();
            if (!name || g.hidden) return false;
            if (name === 'GLOBAL' || name === CLAUDE_STRICT_GROUP_NAME) return false;
            if (NON_GLOBAL_ROUTING_GROUP_REGEX.test(name)) return false;
            if (PRIMARY_ENTRY_GROUP_REGEX.test(name) || SOURCE_GROUP_PREFIX_REGEX.test(name)) return false;
            if (CLAUDE_UNSUPPORTED_REGION_REGEX.test(name)) return false;
            if (groupContainsDirect(g, groupMap)) return false;
            return Array.isArray(g.proxies) && g.proxies.length > 0;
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

    // 2. 挑选非港/澳/大陆的具体单节点作为直选备选（同样绝不含 DIRECT）
    const allNodes = (renderedProxies || []).map(p => p?.name).filter(Boolean);
    const preferredNodes = allNodes.filter(name => !CLAUDE_UNSUPPORTED_REGION_REGEX.test(name));
    const fallbackNodes = preferredNodes.length > 0 ? preferredNodes : allNodes;

    // 3. 末尾固定追加 REJECT（绝不放 DIRECT；当没有任何可用节点时唯一出口即为 REJECT 阻断出网）
    const members = Array.from(new Set([
        ...safeRegionGroups,
        ...fallbackNodes,
        'REJECT'
    ]));

    return {
        name: CLAUDE_STRICT_GROUP_NAME,
        type: 'select',
        proxies: members
    };
}

function buildClaudeStrictRules(targetGroup = CLAUDE_STRICT_GROUP_NAME, { includeGeosite = false } = {}) {
    return [
        `DOMAIN-SUFFIX,claude.ai,${targetGroup}`,
        `DOMAIN-SUFFIX,claude.com,${targetGroup}`,
        `DOMAIN-SUFFIX,claude.gg,${targetGroup}`,
        `DOMAIN-SUFFIX,claudeusercontent.com,${targetGroup}`,
        `DOMAIN-SUFFIX,anthropic.com,${targetGroup}`,
        `DOMAIN-KEYWORD,anthropic,${targetGroup}`,
        ...(includeGeosite ? [`GEOSITE,anthropic,${targetGroup}`] : []),
        `IP-CIDR,160.79.104.0/21,${targetGroup},no-resolve`,
        `IP-CIDR,153.61.208.0/20,${targetGroup},no-resolve`,
        `IP-CIDR6,2607:6bc0::/32,${targetGroup},no-resolve`
    ];
}

function injectClaudeStrictRulesAtTop(existingRules) {
    const cleaned = (existingRules || []).filter(rule => !CLAUDE_RULE_MATCH_REGEX.test(String(rule || '')));
    const usesGeosite = cleaned.some(rule => String(rule || '').trim().toUpperCase().startsWith('GEOSITE,'));
    const claudeRules = buildClaudeStrictRules(CLAUDE_STRICT_GROUP_NAME, { includeGeosite: usesGeosite });

    // 仅保留最顶部的局域网 private/local 直连规则在前，其余所有规则之前立刻锁死 Claude 防直连规则
    let insertIdx = 0;
    while (
        insertIdx < cleaned.length &&
        /^(?:GEOSITE,private,|GEOIP,private,|DOMAIN-SUFFIX,(?:local|lan|localhost),)/i.test(String(cleaned[insertIdx] || '').trim())
    ) {
        insertIdx++;
    }

    return [
        ...cleaned.slice(0, insertIdx),
        ...claudeRules,
        ...cleaned.slice(insertIdx)
    ];
}

function buildGlobalProxyGroup(renderedProxyGroups, renderedProxies) {
    if (!Array.isArray(renderedProxyGroups) || renderedProxyGroups.length === 0) return null;
    if (renderedProxyGroups.some(g => String(g?.name || '').trim().toUpperCase() === 'GLOBAL')) {
        return null;
    }

    const autoEntryGroups = [];
    const selectEntryGroups = [];
    const regionOrMainGroups = [];
    const sourceGroups = [];

    renderedProxyGroups.forEach(group => {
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
        : (renderedProxies || []).map(p => p?.name).filter(Boolean);

    // 与规则模式保持一致：当存在国家/订阅源分组时，GLOBAL 仅收纳清晰的国家与订阅源分组（不在顶层平铺散乱单节点，
    // 在 Clash Verge 等客户端点击任一国家分组时会自动在下方联动展开该国家的节点列表）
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
    return {
        name: 'GLOBAL',
        type: 'select',
        proxies: members
    };
}

const ACL4SSR_ROOT_PROVIDER_FILES = new Set([
    'apple',
    'banad',
    'baneasylist',
    'baneasylistchina',
    'baneasyprivacy',
    'banprogramad',
    'chinacompanyip',
    'chinadomain',
    'chinaip',
    'chinaipv6',
    'chinamedia',
    'download',
    'localareanetwork',
    'mjj',
    'proxylite',
    'proxygfwlist',
    'proxymedia',
    'unban'
]);

const ACL4SSR_IPCIDR_PROVIDER_FILES = new Set([
    'amazonip',
    'chinacompanyip',
    'chinaip',
    'chinaipv6',
    'netflixip'
]);

// ACL4SSR root list files that should stay as text providers because their YAML provider is missing
// or does not preserve the effective raw .list rule coverage.
const ACL4SSR_ROOT_LIST_ONLY_FILES = new Set([
    'localareanetwork',
    'banad',
    'banprogramad',
    'chinamedia',
    'proxymedia',
    'chinadomain',
    'download',
    'unban'
]);

function toClashRuleProviderUrl(sourceUrl) {
    if (!/^https?:\/\//i.test(String(sourceUrl || ''))) return sourceUrl;

    try {
        const url = new URL(sourceUrl);
        if (!/raw\.githubusercontent\.com$/i.test(url.hostname)) return sourceUrl;
        const pathParts = url.pathname.split('/').filter(Boolean);
        const owner = pathParts[0] || '';
        const repo = pathParts[1] || '';
        if (owner.toLowerCase() !== 'acl4ssr' || repo.toLowerCase() !== 'acl4ssr') return sourceUrl;
        if (!/\/Clash\/.*\.(list|txt)$/i.test(url.pathname)) return sourceUrl;

        const fileName = url.pathname.split('/').pop()?.replace(/\.(list|txt)$/i, '') || '';
        if (/\/Clash\/[^/]+\.(list|txt)$/i.test(url.pathname) && ACL4SSR_ROOT_LIST_ONLY_FILES.has(fileName.toLowerCase())) {
            return sourceUrl;
        }

        if (/\/Clash\/Ruleset\//i.test(url.pathname)) {
            url.pathname = url.pathname
                .replace(/\/Clash\/Ruleset\//i, '/Clash/Providers/Ruleset/')
                .replace(/\.(list|txt)$/i, '.yaml');
        } else if (ACL4SSR_ROOT_PROVIDER_FILES.has(fileName.toLowerCase())) {
            url.pathname = url.pathname
                .replace(/\/Clash\//i, '/Clash/Providers/')
                .replace(/\.(list|txt)$/i, '.yaml');
        } else {
            url.pathname = url.pathname
                .replace(/\/Clash\//i, '/Clash/Providers/Ruleset/')
                .replace(/\.(list|txt)$/i, '.yaml');
        }

        return url.toString();
    } catch {
        return sourceUrl;
    }
}

function getRuleProviderBehavior(providerUrl) {
    try {
        const fileName = new URL(providerUrl).pathname.split('/').pop()?.replace(/\.(yaml|yml|list|txt|conf)$/i, '') || '';
        if (ACL4SSR_IPCIDR_PROVIDER_FILES.has(fileName.toLowerCase())) return 'ipcidr';
    } catch {
        // ignore invalid provider url shapes and keep default behavior
    }
    return 'classical';
}

function hasNoResolve(rule) {
    return Array.isArray(rule.extras) && rule.extras.some(extra => String(extra).trim().toLowerCase() === 'no-resolve');
}

function mapRule(rule, ruleProviderMap, ruleProviders = {}) {
    const type = String(rule.type || '').toUpperCase();
    if (!type) return null;
    if (type === 'MATCH' || type === 'FINAL') return `MATCH,${rule.policy}`;
    const noResolveSuffix = hasNoResolve(rule) ? ',no-resolve' : '';
    if (type === 'GEOIP') return `GEOIP,${rule.value || 'CN'},${rule.policy}${noResolveSuffix || ',no-resolve'}`;
    if (type === 'RULE-SET') {
        const providerName = ruleProviderMap.get(rule.value);
        const resolvedName = providerName || rule.value;
        const isIpCidrProvider = ruleProviders[resolvedName]?.behavior === 'ipcidr';
        const suffix = noResolveSuffix || (isIpCidrProvider ? ',no-resolve' : '');
        return `RULE-SET,${resolvedName},${rule.policy}${suffix}`;
    }
    if (type === 'IP-CIDR' || type === 'IP-CIDR6') {
        return `${type},${rule.value},${rule.policy}${noResolveSuffix || ',no-resolve'}`;
    }
    return `${type},${rule.value},${rule.policy}${noResolveSuffix}`;
}

export function renderClashFromTemplateModel(model) {
    const normalizedModel = normalizeUnifiedTemplateModel(model);

    const primaryProxyGroup =
        normalizedModel.groups.find(g => /节点选择|Proxy|Select/i.test(g.name))?.name ||
        normalizedModel.groups.find(g => mapGroupType(g.type) === 'select')?.name;

    const ruleProviders = {};
    const ruleProviderMap = new Map();
    let providerCounter = 0;

    normalizedModel.rules.forEach(rule => {
        const type = String(rule.type || '').toUpperCase();
        if (type !== 'RULE-SET' || !rule.value || !/^https?:\/\//i.test(rule.value)) return;

        const providerUrl = toClashRuleProviderUrl(rule.value);
        if (ruleProviderMap.has(providerUrl)) return;

        let nameHint = 'rs';
        try {
            const urlPath = new URL(providerUrl).pathname;
            const fileName = urlPath.split('/').pop()?.replace(/\.(yaml|yml|list|txt|conf)$/i, '') || '';
            if (fileName) {
                nameHint = fileName.replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
            }
        } catch {
            // ignore invalid provider url shapes and keep fallback name
        }

        const providerName = `${nameHint}_${providerCounter++}`;
        ruleProviderMap.set(providerUrl, providerName);
        const usesTextList = /\.(list|txt)$/i.test(providerUrl);
        ruleProviders[providerName] = {
            type: 'http',
            behavior: getRuleProviderBehavior(providerUrl),
            url: providerUrl,
            path: `./ruleset/${providerName}.${usesTextList ? 'list' : 'yaml'}`,
            interval: 86400,
            ...(primaryProxyGroup ? { proxy: primaryProxyGroup } : {}),
            ...(usesTextList ? { format: 'text' } : {})
        };
    });

    const domesticDns = [
        'https://dns.alidns.com/dns-query',
        'https://doh.pub/dns-query',
        '223.5.5.5',
        '119.29.29.29'
    ];
    const remoteDoH = primaryProxyGroup
        ? [
            `https://1.1.1.1/dns-query#${primaryProxyGroup}`,
            `https://8.8.8.8/dns-query#${primaryProxyGroup}`
        ]
        : [
            'https://dns.alidns.com/dns-query',
            'https://doh.pub/dns-query'
        ];

    const claudeRemoteDoH = [
        `https://1.1.1.1/dns-query#${CLAUDE_STRICT_GROUP_NAME}`,
        `https://8.8.8.8/dns-query#${CLAUDE_STRICT_GROUP_NAME}`
    ];

    const config = {
        'mixed-port': 7890,
        'allow-lan': true,
        'mode': 'rule',
        'log-level': 'info',
        'ipv6': true,
        'unified-delay': true,
        'tcp-concurrent': true,
        'find-process-mode': 'strict',
        'external-controller': ':9090',
        'geodata-mode': true,
        'geodata-loader': 'memconservative',
        'geo-auto-update': true,
        'geo-update-interval': 168,
        'geox-url': {
            'geoip': 'https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geoip.dat',
            'geosite': 'https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geosite.dat',
            'mmdb': 'https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/country.mmdb'
        },
        'sniffer': {
            'enable': true,
            'parse-pure-ip': true,
            'force-dns-mapping': true,
            'override-destination': false,
            'sniff': {
                'HTTP': {
                    'ports': [80, '8080-8880'],
                    'override-destination': true
                },
                'TLS': {
                    'ports': [443, 8443]
                },
                'QUIC': {
                    'ports': [443, 8443]
                }
            },
            'skip-domain': [
                'Mijia Cloud',
                '+.push.apple.com',
                '+.oray.com',
                '+.oray.net'
            ]
        },
        'hosts': {
            'stun.l.google.com': '0.0.0.0',
            'stun1.l.google.com': '0.0.0.0',
            'stun2.l.google.com': '0.0.0.0',
            'stun3.l.google.com': '0.0.0.0',
            'stun4.l.google.com': '0.0.0.0',
            'stun.cloudflare.com': '0.0.0.0',
            'global.stun.twilio.com': '0.0.0.0'
        },
        'dns': {
            'enable': true,
            'ipv6': false,
            'respect-rules': true,
            'default-nameserver': ['223.5.5.5', '119.29.29.29'],
            'proxy-server-nameserver': domesticDns,
            'direct-nameserver': domesticDns,
            'nameserver-policy': {
                'geosite:cn,private': domesticDns,
                '+.claude.ai': claudeRemoteDoH,
                '+.claude.com': claudeRemoteDoH,
                '+.claude.gg': claudeRemoteDoH,
                '+.claudeusercontent.com': claudeRemoteDoH,
                '+.anthropic.com': claudeRemoteDoH
            },
            'enhanced-mode': 'fake-ip',
            'fake-ip-range': '198.18.0.1/16',
            'fake-ip-filter': [
                '*.lan',
                '*.local',
                '*.localhost',
                '*.arpa',
                '+.msftconnecttest.com',
                '+.msftncsi.com',
                '*.msftncsi.com',
                'www.msftconnecttest.com',
                'localhost.ptlogin2.qq.com',
                'localhost.sec.qq.com',
                '+.market.xiaomi.com',
                '+.oray.com',
                '+.oray.net',
                '+.srv.nintendo.net',
                '+.stun.playstation.net',
                'xbox.*.microsoft.com',
                '+.xboxlive.com',
                '+.battlenet.com.cn',
                'time.windows.com',
                'time.*.com',
                'time.*.gov',
                'time.*.apple.com',
                'ntp.*.com'
            ],
            'nameserver': remoteDoH
        },
        'proxies': (() => {
            const validTargets = new Set([
                ...normalizedModel.proxies.map(p => p?.name).filter(Boolean),
                ...normalizedModel.groups.map(g => g?.name).filter(Boolean)
            ]);
            return normalizedModel.proxies.map(proxy => {
                if (proxy && proxy['dialer-proxy'] && !validTargets.has(proxy['dialer-proxy'])) {
                    const cloned = { ...proxy };
                    delete cloned['dialer-proxy'];
                    return cloned;
                }
                return proxy;
            });
        })(),
        'proxy-groups': (() => {
            const validTargets = new Set([
                ...normalizedModel.proxies.map(p => p?.name).filter(Boolean),
                ...normalizedModel.groups.map(g => g?.name).filter(Boolean)
            ]);
            const renderedProxies = normalizedModel.proxies.map(proxy => {
                if (proxy && proxy['dialer-proxy'] && !validTargets.has(proxy['dialer-proxy'])) {
                    const cloned = { ...proxy };
                    delete cloned['dialer-proxy'];
                    return cloned;
                }
                return proxy;
            });
            const renderedGroups = normalizedModel.groups
                .filter(group =>
                    (Array.isArray(group.members) && group.members.length > 0) ||
                    (Array.isArray(group.filters) && group.filters.length > 0)
                )
                .map(group => {
                    const mappedType = mapGroupType(group.type);
                    const isAutoGroup = ['url-test', 'fallback', 'load-balance'].includes(mappedType);
                    return {
                        name: group.name,
                        type: mappedType,
                        proxies: filterAutoSelectMembers(group),
                        filter: Array.isArray(group.filters) && group.filters.length > 0 ? group.filters.join('|') : undefined,
                        ...(isAutoGroup ? { lazy: true } : {}),
                        ...group.options
                    };
                });

            if (!renderedGroups.some(g => g.name === CLAUDE_STRICT_GROUP_NAME)) {
                const claudeGroup = buildClaudeStrictGroup(renderedGroups, renderedProxies);
                // 放在主选择组（第 0 项）之后，既显眼又不破坏默认首组顺序
                const insertPos = renderedGroups.length > 0 ? 1 : 0;
                renderedGroups.splice(insertPos, 0, claudeGroup);
            }

            const globalGroup = buildGlobalProxyGroup(renderedGroups, renderedProxies);
            if (globalGroup) {
                renderedGroups.push(globalGroup);
            }
            return renderedGroups;
        })(),
        'rule-providers': Object.keys(ruleProviders).length > 0 ? ruleProviders : undefined,
        'rules': injectClaudeStrictRulesAtTop(
            normalizedModel.rules.map(rule => {
                if (String(rule.type || '').toUpperCase() !== 'RULE-SET' || !rule.value) {
                    return mapRule(rule, ruleProviderMap, ruleProviders);
                }
                return mapRule({ ...rule, value: toClashRuleProviderUrl(rule.value) }, ruleProviderMap, ruleProviders);
            }).filter(Boolean)
        ),
        'profile': {
            'store-selected': true,
            'store-fake-ip': true,
            'subscription-url': normalizedModel.settings.managedConfigUrl || ''
        }
    };

    let yamlStr = yaml.dump(config, {
        indent: 2,
        lineWidth: -1,
        noRefs: true,
        quotingType: '"',
        forceQuotes: false
    });
    yamlStr = clashFix(yamlStr);
    return yamlStr;
}
